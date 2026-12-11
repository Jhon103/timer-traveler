import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export class ObjectStore {
  readonly objectsDir: string;

  constructor(projectStorageDir: string) {
    this.objectsDir = path.join(projectStorageDir, "objects");
  }

  private blobPath(hash: string): string {
    const shard = hash.slice(0, 2);
    return path.join(this.objectsDir, shard, `${hash}.gz`);
  }

  hasBlob(hash: string): boolean {
    return existsSync(this.blobPath(hash));
  }

  async putBlob(content: Buffer, precomputedHash?: string): Promise<string> {
    const hash = precomputedHash ?? createHash("sha256").update(content).digest("hex");
    const target = this.blobPath(hash);
    if (existsSync(target)) {
      return hash;
    }

    await mkdir(path.dirname(target), { recursive: true });
    const compressed = await gzipAsync(content, { level: 6 });
    const tmpPath = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    await writeFile(tmpPath, compressed);
    try {
      await rename(tmpPath, target);
    } catch (error) {
      // Another writer may have placed the same content-addressed blob concurrently
      await rm(tmpPath, { force: true }).catch(() => {});
      if (!existsSync(target)) {
        throw error;
      }
    }
    return hash;
  }

  async getBlob(hash: string): Promise<Buffer> {
    const target = this.blobPath(hash);
    const compressed = await readFile(target);
    return gunzipAsync(compressed);
  }

  async garbageCollect(referencedHashes: ReadonlySet<string>): Promise<number> {
    if (!existsSync(this.objectsDir)) return 0;

    let removed = 0;
    const shards = await readdir(this.objectsDir, { withFileTypes: true });
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(this.objectsDir, shard.name);
      const entries = await readdir(shardDir, { withFileTypes: true });
      let remaining = 0;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!entry.name.endsWith(".gz")) {
          // Clean up stale temp files
          if (entry.name.endsWith(".tmp")) {
            await rm(path.join(shardDir, entry.name), { force: true }).catch(() => {});
          }
          continue;
        }
        const hash = entry.name.slice(0, -3);
        if (!referencedHashes.has(hash)) {
          await rm(path.join(shardDir, entry.name), { force: true }).catch(() => {});
          removed++;
        } else {
          remaining++;
        }
      }
      if (remaining === 0) {
        await rm(shardDir, { recursive: true, force: true }).catch(() => {});
      }
    }
    return removed;
  }

  async getDiskUsage(): Promise<{ readonly blobCount: number; readonly diskBytes: number }> {
    if (!existsSync(this.objectsDir)) {
      return { blobCount: 0, diskBytes: 0 };
    }

    let blobCount = 0;
    let diskBytes = 0;
    const shards = await readdir(this.objectsDir, { withFileTypes: true });
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(this.objectsDir, shard.name);
      const entries = await readdir(shardDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".gz")) continue;
        try {
          const info = await stat(path.join(shardDir, entry.name));
          blobCount++;
          diskBytes += info.size;
        } catch {
          // Ignore concurrently removed files
        }
      }
    }
    return { blobCount, diskBytes };
  }
}
