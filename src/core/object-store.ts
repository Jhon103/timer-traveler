import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib, {
  brotliCompress,
  brotliDecompress,
  constants as zlibConstants,
  gunzip,
  gzip,
} from "node:zlib";
import { ensurePrivateDir } from "./config.js";
import type { BlobCodec, CompressionMode } from "./types.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const brotliCompressAsync = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);

type ZstdFn = (
  input: Buffer,
  options: Record<string, unknown>,
  cb: (err: Error | null, res: Buffer) => void,
) => void;

const zstdCompressRaw = (zlib as unknown as { zstdCompress?: ZstdFn }).zstdCompress;
const zstdDecompressRaw = (zlib as unknown as { zstdDecompress?: ZstdFn }).zstdDecompress;

export const SUPPORTS_ZSTD =
  typeof zstdCompressRaw === "function" && typeof zstdDecompressRaw === "function";

const SHA256_REGEX = /^[a-f0-9]{64}$/;
const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MB zip-bomb safety ceiling
const MIN_COMPRESS_BYTES = 128;

const ALREADY_COMPRESSED_EXTS = new Set<string>([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".avif",
  ".ico",
  ".mp4",
  ".mov",
  ".webm",
  ".mkv",
  ".mp3",
  ".ogg",
  ".flac",
  ".aac",
  ".zip",
  ".gz",
  ".tgz",
  ".br",
  ".zst",
  ".7z",
  ".rar",
  ".xz",
  ".bz2",
  ".pdf",
  ".woff",
  ".woff2",
  ".wasm",
  ".jar",
]);

const CODEC_ORDER: readonly BlobCodec[] = ["zst", "br", "gz", "raw"];

function assertValidHash(hash: string): void {
  if (!SHA256_REGEX.test(hash)) {
    throw new Error(`Hash de blob inválido bloqueado por seguridad: "${hash}"`);
  }
}

async function compressWithZstd(content: Buffer): Promise<Buffer> {
  if (!zstdCompressRaw) {
    throw new Error("Zstd no está disponible en esta versión de Node.js.");
  }
  return new Promise((resolve, reject) => {
    zstdCompressRaw(content, {}, (err, res) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

async function decompressWithZstd(content: Buffer): Promise<Buffer> {
  if (!zstdDecompressRaw) {
    throw new Error(
      "Este blob usa compresión Zstd (.zst) y requiere Node.js >= 22.15 para descomprimirse.",
    );
  }
  return new Promise((resolve, reject) => {
    zstdDecompressRaw(content, { maxOutputLength: MAX_DECOMPRESSED_BYTES }, (err, res) => {
      if (err) reject(err);
      else resolve(res);
    });
  });
}

function chooseCodec(mode: CompressionMode, contentSize: number, relPath?: string): BlobCodec {
  if (mode === "none" || contentSize < MIN_COMPRESS_BYTES) {
    return "raw";
  }
  if (mode === "auto") {
    if (relPath) {
      const ext = path.extname(relPath).toLowerCase();
      if (ALREADY_COMPRESSED_EXTS.has(ext)) {
        return "raw";
      }
    }
    return SUPPORTS_ZSTD ? "zst" : "br";
  }
  if (mode === "zstd") {
    return SUPPORTS_ZSTD ? "zst" : "br";
  }
  if (mode === "brotli") {
    return "br";
  }
  return "gz";
}

async function encodeBuffer(
  content: Buffer,
  codec: BlobCodec,
): Promise<{ readonly data: Buffer; readonly codec: BlobCodec }> {
  if (codec === "raw") {
    return { data: content, codec: "raw" };
  }

  let encoded: Buffer;
  if (codec === "zst") {
    encoded = await compressWithZstd(content);
  } else if (codec === "br") {
    encoded = await brotliCompressAsync(content, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
      },
    });
  } else {
    encoded = await gzipAsync(content, { level: 6 });
  }

  // If compression did not actually shrink the blob, store raw to save decompression CPU later
  if (encoded.length >= content.length) {
    return { data: content, codec: "raw" };
  }
  return { data: encoded, codec };
}

async function decodeBuffer(data: Buffer, codec: BlobCodec): Promise<Buffer> {
  if (codec === "raw") return data;
  if (codec === "zst") return decompressWithZstd(data);
  if (codec === "br") {
    return brotliDecompressAsync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  }
  return gunzipAsync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
}

function parseBlobFilename(filename: string): { readonly hash: string; readonly codec: BlobCodec } | null {
  const dot = filename.lastIndexOf(".");
  if (dot === -1) return null;
  const hash = filename.slice(0, dot);
  const ext = filename.slice(dot + 1) as BlobCodec;
  if (!SHA256_REGEX.test(hash)) return null;
  if (!(CODEC_ORDER as readonly string[]).includes(ext)) return null;
  return { hash, codec: ext };
}

export interface BlobVerificationResult {
  readonly ok: boolean;
  readonly reason?: "missing" | "corrupt" | "unsupported_codec";
  readonly codec?: BlobCodec;
}

export class ObjectStore {
  readonly objectsDir: string;

  constructor(projectStorageDir: string) {
    this.objectsDir = path.join(projectStorageDir, "objects");
  }

  private blobPathForCodec(hash: string, codec: BlobCodec): string {
    assertValidHash(hash);
    const shard = hash.slice(0, 2);
    return path.join(this.objectsDir, shard, `${hash}.${codec}`);
  }

  findBlob(hash: string): { readonly filePath: string; readonly codec: BlobCodec } | null {
    assertValidHash(hash);
    for (const codec of CODEC_ORDER) {
      const candidate = this.blobPathForCodec(hash, codec);
      if (existsSync(candidate)) {
        return { filePath: candidate, codec };
      }
    }
    return null;
  }

  hasBlob(hash: string): boolean {
    if (!SHA256_REGEX.test(hash)) return false;
    return this.findBlob(hash) !== null;
  }

  async putBlob(
    content: Buffer,
    precomputedHash?: string,
    options?: {
      readonly compression?: CompressionMode;
      readonly relPath?: string;
      readonly overwriteExisting?: boolean;
    },
  ): Promise<{ readonly hash: string; readonly codec: BlobCodec; readonly storedBytes: number }> {
    const hash = precomputedHash ?? createHash("sha256").update(content).digest("hex");
    assertValidHash(hash);

    const existing = this.findBlob(hash);
    if (existing && !options?.overwriteExisting) {
      const info = await stat(existing.filePath);
      return { hash, codec: existing.codec, storedBytes: info.size };
    }

    const desiredCodec = chooseCodec(options?.compression ?? "auto", content.length, options?.relPath);
    const { data, codec } = await encodeBuffer(content, desiredCodec);
    const target = this.blobPathForCodec(hash, codec);

    await ensurePrivateDir(path.dirname(target));
    const tmpPath = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    await writeFile(tmpPath, data, { mode: 0o600 });
    try {
      await rename(tmpPath, target);
      if (process.platform !== "win32") {
        await chmod(target, 0o600).catch(() => {});
      }
    } catch (error) {
      await rm(tmpPath, { force: true }).catch(() => {});
      if (!existsSync(target)) {
        throw error;
      }
    }

    // Remove old codec variants if we recompressed the blob
    if (existing && existing.filePath !== target) {
      await rm(existing.filePath, { force: true }).catch(() => {});
    }

    return { hash, codec, storedBytes: data.length };
  }

  /** Reads, decompresses, and cryptographically verifies the SHA-256 integrity of a blob. */
  async getBlob(hash: string): Promise<Buffer> {
    const found = this.findBlob(hash);
    if (!found) {
      throw new Error(`Blob no encontrado en el almacén: ${hash}`);
    }
    const raw = await readFile(found.filePath);
    const decoded = await decodeBuffer(raw, found.codec);
    const actualHash = createHash("sha256").update(decoded).digest("hex");
    if (actualHash !== hash) {
      throw new Error(
        `Integridad comprometida: el blob ${hash.slice(0, 12)} está corrupto (hash real ${actualHash.slice(0, 12)}).`,
      );
    }
    return decoded;
  }

  async verifyBlob(hash: string): Promise<BlobVerificationResult> {
    if (!SHA256_REGEX.test(hash)) {
      return { ok: false, reason: "corrupt" };
    }
    const found = this.findBlob(hash);
    if (!found) {
      return { ok: false, reason: "missing" };
    }
    try {
      await this.getBlob(hash);
      return { ok: true, codec: found.codec };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Zstd")) {
        return { ok: false, reason: "unsupported_codec", codec: found.codec };
      }
      return { ok: false, reason: "corrupt", codec: found.codec };
    }
  }

  async optimizeBlobs(
    mode: CompressionMode,
    referencedHashes: ReadonlySet<string>,
    hashHints?: ReadonlyMap<string, string>,
  ): Promise<{
    readonly blobsProcessed: number;
    readonly blobsRecompressed: number;
    readonly orphansRemoved: number;
    readonly bytesBefore: number;
    readonly bytesAfter: number;
  }> {
    const beforeUsage = await this.getDiskUsage();
    const orphansRemoved = await this.garbageCollect(referencedHashes);

    let blobsProcessed = 0;
    let blobsRecompressed = 0;

    for (const hash of referencedHashes) {
      const found = this.findBlob(hash);
      if (!found) continue;
      blobsProcessed++;

      const content = await this.getBlob(hash);
      const relHint = hashHints?.get(hash);
      const targetCodec = chooseCodec(mode, content.length, relHint);
      if (found.codec === targetCodec && found.codec !== "raw") {
        continue;
      }

      const oldSize = (await stat(found.filePath)).size;
      const encoded = await encodeBuffer(content, targetCodec);
      if (encoded.codec !== found.codec || encoded.data.length < oldSize) {
        await this.putBlob(content, hash, {
          compression: mode,
          relPath: relHint,
          overwriteExisting: true,
        });
        blobsRecompressed++;
      }
    }

    const afterUsage = await this.getDiskUsage();
    return {
      blobsProcessed,
      blobsRecompressed,
      orphansRemoved,
      bytesBefore: beforeUsage.diskBytes,
      bytesAfter: afterUsage.diskBytes,
    };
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
        const parsed = parseBlobFilename(entry.name);
        if (!parsed) {
          if (entry.name.endsWith(".tmp")) {
            await rm(path.join(shardDir, entry.name), { force: true }).catch(() => {});
          }
          continue;
        }
        if (!referencedHashes.has(parsed.hash)) {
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

  async listAllBlobHashes(): Promise<string[]> {
    if (!existsSync(this.objectsDir)) return [];
    const hashes = new Set<string>();
    const shards = await readdir(this.objectsDir, { withFileTypes: true });
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(this.objectsDir, shard.name);
      const entries = await readdir(shardDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const parsed = parseBlobFilename(entry.name);
        if (parsed) hashes.add(parsed.hash);
      }
    }
    return Array.from(hashes);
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
        if (!entry.isFile()) continue;
        if (!parseBlobFilename(entry.name)) continue;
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
