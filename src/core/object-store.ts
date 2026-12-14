import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, open, readdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { MAX_FILE_SIZE_MB } from "./config.js";
import { SnapshotEngineError } from "./errors.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DEFAULT_MAX_BLOB_BYTES = (MAX_FILE_SIZE_MB + 1) * 1024 * 1024;
const STALE_TMP_AGE_MS = 5 * 60 * 1000;

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) return;
      await worker(items[current]!);
    }
  });
  await Promise.all(runners);
}

export class ObjectStore {
  readonly objectsDir: string;

  constructor(projectStorageDir: string) {
    this.objectsDir = path.join(projectStorageDir, "objects");
  }

  private validateHash(hash: string): string {
    if (typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
      throw new SnapshotEngineError("INVALID_PATH", `Hash de blob inválido: ${String(hash)}`);
    }
    return hash;
  }

  private blobPath(hash: string): string {
    const valid = this.validateHash(hash);
    const shard = valid.slice(0, 2);
    return path.join(this.objectsDir, shard, `${valid}.gz`);
  }

  hasBlob(hash: string): boolean {
    if (typeof hash !== "string" || !SHA256_HEX_RE.test(hash)) {
      return false;
    }
    return existsSync(this.blobPath(hash));
  }

  async hasBlobAsync(hash: string): Promise<boolean> {
    const target = this.blobPath(hash);
    try {
      await access(target);
      return true;
    } catch {
      return false;
    }
  }

  async putBlob(content: Buffer, precomputedHash?: string): Promise<string> {
    const actualHash = createHash("sha256").update(content).digest("hex");
    if (precomputedHash !== undefined) {
      this.validateHash(precomputedHash);
      if (precomputedHash !== actualHash) {
        throw new SnapshotEngineError(
          "CORRUPT_STORE",
          `Discrepancia de hash al guardar blob: esperado ${precomputedHash}, calculado ${actualHash}.`,
        );
      }
    }

    const target = this.blobPath(actualHash);
    if (await this.hasBlobAsync(actualHash)) {
      return actualHash;
    }

    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const compressed = await gzipAsync(content, { level: 6 });
    const tmpPath = `${target}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;

    try {
      const handle = await open(tmpPath, "wx", 0o600);
      try {
        await handle.writeFile(compressed);
        try {
          await handle.sync();
        } catch (syncErr) {
          const syncCode = (syncErr as NodeJS.ErrnoException)?.code;
          if (syncCode !== "EINVAL" && syncCode !== "ENOTSUP" && syncCode !== "EROFS") {
            throw syncErr;
          }
        }
      } finally {
        await handle.close();
      }
      await rename(tmpPath, target);
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      // Another writer may have placed the same content-addressed blob concurrently
      if (await this.hasBlobAsync(actualHash)) {
        return actualHash;
      }
      throw error;
    }
    return actualHash;
  }

  async getBlob(hash: string, maxOutputLength = DEFAULT_MAX_BLOB_BYTES): Promise<Buffer> {
    const target = this.blobPath(hash);
    let compressed: Buffer;
    try {
      compressed = await readFile(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        throw new SnapshotEngineError("NOT_FOUND", `Blob no encontrado: ${hash}`, { cause: err });
      }
      throw new SnapshotEngineError(
        "IO_ERROR",
        `Error al leer blob ${hash}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    let decompressed: Buffer;
    try {
      decompressed = await gunzipAsync(compressed, { maxOutputLength });
    } catch (err) {
      throw new SnapshotEngineError(
        "CORRUPT_STORE",
        `Error al descomprimir blob ${hash} (corrupto o excede límite de ${maxOutputLength} bytes): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    const actualHash = createHash("sha256").update(decompressed).digest("hex");
    if (actualHash !== hash) {
      throw new SnapshotEngineError(
        "CORRUPT_STORE",
        `Integridad comprometida para blob ${hash}: el contenido descomprimido tiene hash ${actualHash}.`,
      );
    }

    return decompressed;
  }

  async verifyBlob(hash: string, maxOutputLength = DEFAULT_MAX_BLOB_BYTES): Promise<number> {
    const buf = await this.getBlob(hash, maxOutputLength);
    return buf.length;
  }

  async deleteBlob(hash: string): Promise<boolean> {
    const target = this.blobPath(hash);
    let existed = false;
    try {
      await access(target);
      existed = true;
    } catch {
      return false;
    }
    await rm(target, { force: true });
    await rmdir(path.dirname(target)).catch(() => {});
    return existed;
  }

  async garbageCollect(referencedHashes: ReadonlySet<string>): Promise<number> {
    let shards;
    try {
      shards = await readdir(this.objectsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
      throw err;
    }

    const shardDirs = shards.filter((s) => s.isDirectory());
    let removed = 0;
    const now = Date.now();

    await runWithConcurrency(shardDirs, 16, async (shard) => {
      const shardDir = path.join(this.objectsDir, shard.name);
      let entries;
      try {
        entries = await readdir(shardDir, { withFileTypes: true });
      } catch {
        return;
      }

      let remaining = 0;
      for (const entry of entries) {
        if (!entry.isFile()) {
          remaining++;
          continue;
        }
        const entryPath = path.join(shardDir, entry.name);
        if (!entry.name.endsWith(".gz")) {
          if (entry.name.endsWith(".tmp")) {
            try {
              const info = await stat(entryPath);
              if (now - info.mtimeMs > STALE_TMP_AGE_MS) {
                await rm(entryPath, { force: true }).catch(() => {});
              } else {
                remaining++;
              }
            } catch {
              // Concurrently removed
            }
          } else {
            remaining++;
          }
          continue;
        }
        const hash = entry.name.slice(0, -3);
        if (!referencedHashes.has(hash)) {
          await rm(entryPath, { force: true }).catch(() => {});
          removed++;
        } else {
          remaining++;
        }
      }
      if (remaining === 0) {
        await rmdir(shardDir).catch(() => {});
      }
    });

    return removed;
  }

  async getDiskUsage(): Promise<{ readonly blobCount: number; readonly diskBytes: number }> {
    let shards;
    try {
      shards = await readdir(this.objectsDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { blobCount: 0, diskBytes: 0 };
      }
      throw err;
    }

    const shardDirs = shards.filter((s) => s.isDirectory());
    let blobCount = 0;
    let diskBytes = 0;

    await runWithConcurrency(shardDirs, 16, async (shard) => {
      const shardDir = path.join(this.objectsDir, shard.name);
      let entries;
      try {
        entries = await readdir(shardDir, { withFileTypes: true });
      } catch {
        return;
      }
      const gzFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".gz"));
      await runWithConcurrency(gzFiles, 16, async (entry) => {
        try {
          const info = await stat(path.join(shardDir, entry.name));
          blobCount++;
          diskBytes += info.size;
        } catch {
          // Ignore concurrently removed files
        }
      });
    });

    return { blobCount, diskBytes };
  }
}
