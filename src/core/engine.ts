import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import path from "node:path";
import {
  MAX_FILE_SIZE_MB,
  atomicWriteJson,
  canonicalizeWorkspaceDir,
  loadProjectConfig,
  resolveProjectStorageDir,
  sanitizeConfig,
  saveProjectConfig,
} from "./config.js";
import { buildDetailedDiff, compareFileTrees } from "./diff.js";
import { SnapshotEngineError, type SnapshotEngineErrorCode } from "./errors.js";
import { sanitizeTerminalText } from "./format.js";
import { withFileLock } from "./lock.js";
import { ObjectStore } from "./object-store.js";
import {
  computeTreeHash,
  readRegularFileSafe,
  scanWorkspace,
  type ScannedWorkspace,
} from "./scanner.js";
import type {
  CaptureOptions,
  CaptureResult,
  DiffCounts,
  FileEntry,
  ProjectConfig,
  RewindFileAction,
  RewindOptions,
  RewindResult,
  SnapshotDiffReport,
  SnapshotManifest,
  SnapshotSummary,
  StorageStats,
  TimelineStatus,
  TimerTravelConfig,
  TimerTravelConfigPatch,
} from "./types.js";

export { SnapshotEngineError, type SnapshotEngineErrorCode };

interface ProjectIndex {
  readonly version: 1;
  readonly workspaceDir: string;
  nextSeq: number;
  activeSnapshotId: string | null;
  /** Stored oldest-first for clean FIFO pruning */
  snapshots: SnapshotSummary[];
}

export interface SnapshotEngineOptions {
  readonly workspaceDir: string;
  readonly storageRoot?: string;
  readonly initialConfig?: TimerTravelConfigPatch;
}

export interface QuickTimelineCounts {
  readonly snapshotCount: number;
  readonly maxSnapshots: number;
  readonly activeSnapshotSeq: number | null;
}

export interface ListSnapshotsOptions {
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListSnapshotsResult {
  readonly snapshots: SnapshotSummary[];
  readonly total: number;
  readonly activeSnapshotId: string | null;
}

export interface MetadataStatus {
  readonly workspaceDir: string;
  readonly storageDir: string;
  readonly config: ProjectConfig;
  readonly snapshots: SnapshotSummary[];
  readonly activeSnapshotId: string | null;
}

const SNAPSHOT_ID_RE = /^[a-zA-Z0-9_-]+$/;
const MAX_LABEL_LENGTH = 200;
const FULL_GC_INTERVAL = 25;
const MAX_BLOB_READ_BYTES = (MAX_FILE_SIZE_MB + 1) * 1024 * 1024;
const MAX_PREFLIGHT_CACHE_BYTES = 64 * 1024 * 1024;

const EMPTY_DIFF: DiffCounts = {
  added: 0,
  modified: 0,
  deleted: 0,
  total: 0,
  sampleFiles: [],
};

function toNullProtoFileMap(
  raw: Record<string, FileEntry> | null | undefined,
): Record<string, FileEntry> {
  const map: Record<string, FileEntry> = Object.create(null) as Record<string, FileEntry>;
  if (!raw || typeof raw !== "object") return map;
  for (const key of Object.keys(raw)) {
    const entry = raw[key];
    if (entry && typeof entry === "object") {
      map[key] = entry;
    }
  }
  return map;
}

function sanitizeLabel(raw: string, fallback: string): string {
  const clean = sanitizeTerminalText(raw).replace(/\s+/g, " ").trim().slice(0, MAX_LABEL_LENGTH);
  return clean || fallback;
}

export class SnapshotEngine {
  readonly workspaceDir: string;
  readonly storageDir: string;
  private readonly indexPath: string;
  private readonly lockPath: string;
  private readonly snapshotsDir: string;
  private readonly objectStore: ObjectStore;
  private readonly initialConfig?: TimerTravelConfigPatch;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: SnapshotEngineOptions) {
    this.workspaceDir = canonicalizeWorkspaceDir(options.workspaceDir);
    this.storageDir = resolveProjectStorageDir(this.workspaceDir, options.storageRoot);
    this.indexPath = path.join(this.storageDir, "index.json");
    this.lockPath = path.join(this.storageDir, ".lock");
    this.snapshotsDir = path.join(this.storageDir, "snapshots");
    this.objectStore = new ObjectStore(this.storageDir);
    this.initialConfig = options.initialConfig;
  }

  /** Serializes both in-process concurrent calls and cross-process access via an atomic disk lock. */
  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => next);
    await prev;
    try {
      return await withFileLock(this.lockPath, task);
    } finally {
      release();
    }
  }

  private manifestPath(snapshotId: string): string {
    if (typeof snapshotId !== "string" || !SNAPSHOT_ID_RE.test(snapshotId)) {
      throw new SnapshotEngineError("INVALID_PATH", `ID de snapshot inválido: ${String(snapshotId)}`);
    }
    return path.join(this.snapshotsDir, `${snapshotId}.json`);
  }

  private async loadIndex(): Promise<ProjectIndex> {
    let raw: string;
    try {
      raw = await readFile(this.indexPath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return {
          version: 1,
          workspaceDir: this.workspaceDir,
          nextSeq: 1,
          activeSnapshotId: null,
          snapshots: [],
        };
      }
      throw new SnapshotEngineError(
        "IO_ERROR",
        `No se pudo leer el índice de snapshots (${this.indexPath}): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new SnapshotEngineError(
        "CORRUPT_STORE",
        `El índice de snapshots está corrupto (${this.indexPath}): ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as ProjectIndex).snapshots)) {
      throw new SnapshotEngineError(
        "CORRUPT_STORE",
        `Estructura inválida en el índice de snapshots (${this.indexPath}).`,
      );
    }

    const idx = parsed as ProjectIndex;
    return {
      version: 1,
      workspaceDir: this.workspaceDir,
      nextSeq:
        typeof idx.nextSeq === "number" && Number.isFinite(idx.nextSeq)
          ? idx.nextSeq
          : idx.snapshots.length + 1,
      activeSnapshotId: typeof idx.activeSnapshotId === "string" ? idx.activeSnapshotId : null,
      snapshots: idx.snapshots,
    };
  }

  private async saveIndex(index: ProjectIndex): Promise<void> {
    await atomicWriteJson(this.indexPath, index, { pretty: true, mode: 0o600 });
  }

  private async loadManifest(snapshotId: string): Promise<SnapshotManifest | null> {
    const filePath = this.manifestPath(snapshotId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") return null;
      throw new SnapshotEngineError(
        "IO_ERROR",
        `No se pudo leer el manifiesto ${snapshotId}: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }

    try {
      const parsed = JSON.parse(raw) as SnapshotManifest;
      if (!parsed || typeof parsed !== "object" || !parsed.files || typeof parsed.files !== "object") {
        return null;
      }
      return {
        ...parsed,
        files: toNullProtoFileMap(parsed.files as Record<string, FileEntry>),
      };
    } catch {
      return null;
    }
  }

  private async saveManifest(manifest: SnapshotManifest): Promise<void> {
    await atomicWriteJson(this.manifestPath(manifest.id), manifest, {
      pretty: false,
      mode: 0o600,
    });
  }

  /**
   * Ensures every file entry has its blob persisted in ObjectStore.
   * Uses O_NOFOLLOW + bounded reads and verifies actual content hash so a concurrent
   * edit between scan and persist can never poison the content-addressed store.
   */
  private async persistMissingBlobs(
    files: Record<string, FileEntry>,
    maxBytes: number,
  ): Promise<{ readonly mutated: boolean; readonly totalBytes: number }> {
    const written = new Set<string>();
    let mutated = false;
    let totalBytes = 0;

    for (const relPath of Object.keys(files)) {
      const entry = Object.hasOwn(files, relPath) ? files[relPath] : undefined;
      if (!entry) continue;

      if (written.has(entry.hash) || (await this.objectStore.hasBlobAsync(entry.hash))) {
        written.add(entry.hash);
        totalBytes += entry.size;
        continue;
      }

      const absPath = this.safeResolveWorkspacePath(entry.path);
      try {
        await this.assertNoSymlinkEscape(absPath);
      } catch {
        delete files[relPath];
        mutated = true;
        continue;
      }
      const readRes = await readRegularFileSafe(absPath, maxBytes, true);
      if (readRes.kind !== "ok" || !readRes.content) {
        // File disappeared, became non-regular/symlink, or exceeded maxBytes since scan
        delete files[relPath];
        mutated = true;
        continue;
      }

      await this.objectStore.putBlob(readRes.content, readRes.hash);
      written.add(readRes.hash);

      if (readRes.hash !== entry.hash || readRes.size !== entry.size || readRes.mode !== entry.mode) {
        files[relPath] = {
          path: entry.path,
          hash: readRes.hash,
          size: readRes.size,
          mode: readRes.mode,
          mtimeMs: readRes.mtimeMs,
          mtimeNs: readRes.mtimeNs,
          ctimeNs: readRes.ctimeNs,
          ino: readRes.ino,
        };
        mutated = true;
        totalBytes += readRes.size;
      } else {
        totalBytes += entry.size;
      }
    }

    return { mutated, totalBytes };
  }

  private async runGarbageCollection(index: ProjectIndex): Promise<void> {
    const referenced = new Set<string>();
    const batchSize = 8;
    for (let i = 0; i < index.snapshots.length; i += batchSize) {
      const batch = index.snapshots.slice(i, i + batchSize);
      const manifests = await Promise.all(batch.map((s) => this.loadManifest(s.id).catch(() => null)));
      for (const manifest of manifests) {
        if (!manifest) {
          // Fail-safe: never delete blobs if any live snapshot manifest could not be loaded
          return;
        }
        for (const key of Object.keys(manifest.files)) {
          const file = manifest.files[key];
          if (file) referenced.add(file.hash);
        }
      }
    }
    await this.objectStore.garbageCollect(referenced);
  }

  /**
   * Computes retention evictions in memory ONLY (mutating `index.snapshots` and
   * `index.activeSnapshotId`), returning evicted IDs to be cleaned up AFTER
   * `saveIndex(index)` commits safely to disk.
   */
  private planRetentionEvictions(
    index: ProjectIndex,
    maxSnapshots: number,
    protectedIds?: ReadonlySet<string>,
  ): string[] {
    const evictedIds: string[] = [];
    while (index.snapshots.length > maxSnapshots) {
      let evictIdx = index.snapshots.findIndex(
        (s) => !(protectedIds && protectedIds.has(s.id)),
      );
      if (evictIdx === -1) {
        evictIdx = 0;
      }
      const [removed] = index.snapshots.splice(evictIdx, 1);
      if (!removed) break;
      evictedIds.push(removed.id);
      if (index.activeSnapshotId === removed.id) {
        index.activeSnapshotId = index.snapshots[0]?.id ?? null;
      }
    }
    return evictedIds;
  }

  /**
   * Deletes evicted manifests and reclaims only newly unreferenced blobs (falling
   * back to full mark-and-sweep GC periodically or if an evicted manifest was unreadable).
   * MUST be called AFTER `saveIndex(index)` has committed to disk.
   */
  private async cleanupEvictedSnapshots(
    evictedIds: readonly string[],
    index: ProjectIndex,
    forceFullGc = false,
  ): Promise<void> {
    if (evictedIds.length === 0) return;

    const candidateHashes = new Set<string>();
    let missingEvictedManifest = false;

    for (const id of evictedIds) {
      const manifest = await this.loadManifest(id).catch(() => null);
      if (!manifest) {
        missingEvictedManifest = true;
      } else {
        for (const key of Object.keys(manifest.files)) {
          const entry = manifest.files[key];
          if (entry) candidateHashes.add(entry.hash);
        }
      }
      await rm(this.manifestPath(id), { force: true }).catch(() => {});
    }

    if (forceFullGc || missingEvictedManifest || index.nextSeq % FULL_GC_INTERVAL === 0) {
      await this.runGarbageCollection(index);
      return;
    }

    if (candidateHashes.size === 0) return;

    // Check remaining manifests newest-first so unchanged blobs are eliminated immediately
    const batchSize = 8;
    for (let i = index.snapshots.length - 1; i >= 0 && candidateHashes.size > 0; i -= batchSize) {
      const start = Math.max(0, i - batchSize + 1);
      const batch = index.snapshots.slice(start, i + 1);
      const manifests = await Promise.all(batch.map((s) => this.loadManifest(s.id).catch(() => null)));
      for (const manifest of manifests) {
        if (!manifest) {
          // Fail-safe: abort blob deletion if any live snapshot manifest cannot be read
          return;
        }
        for (const key of Object.keys(manifest.files)) {
          const entry = manifest.files[key];
          if (entry) candidateHashes.delete(entry.hash);
        }
        if (candidateHashes.size === 0) break;
      }
    }

    for (const hash of candidateHashes) {
      await this.objectStore.deleteBlob(hash).catch(() => {});
    }
  }

  async getConfig(): Promise<TimerTravelConfig> {
    return loadProjectConfig(this.storageDir, this.initialConfig);
  }

  /** Fast metadata-only lookup (reads index.json + config.json without scanning workspace files). */
  async getQuickCounts(): Promise<QuickTimelineCounts> {
    const [config, index] = await Promise.all([
      loadProjectConfig(this.storageDir, this.initialConfig),
      this.loadIndex(),
    ]);
    const active =
      index.snapshots.find((s) => s.id === index.activeSnapshotId) ??
      index.snapshots[index.snapshots.length - 1] ??
      null;
    return {
      snapshotCount: index.snapshots.length,
      maxSnapshots: config.maxSnapshots,
      activeSnapshotSeq: active?.seq ?? null,
    };
  }

  /** Fast metadata-only snapshot reference resolver (#seq, exact ID, or unambiguous ID prefix). */
  async resolveSnapshotRef(ref: string): Promise<SnapshotSummary> {
    const trimmed = typeof ref === "string" ? ref.trim() : "";
    if (!trimmed) {
      throw new SnapshotEngineError("NOT_FOUND", "Referencia de snapshot vacía.");
    }

    const index = await this.loadIndex();

    // 1. Exact ID match
    const exact = index.snapshots.find((s) => s.id === trimmed);
    if (exact) return exact;

    // 2. Sequence number match (#12 or 12)
    const seqMatch = /^(#)?(\d+)$/.exec(trimmed);
    if (seqMatch) {
      const seqNum = Number.parseInt(seqMatch[2]!, 10);
      const bySeq = index.snapshots.find((s) => s.seq === seqNum);
      if (bySeq) return bySeq;
      if (seqMatch[1] === "#") {
        throw new SnapshotEngineError("NOT_FOUND", `Snapshot no encontrado: ${trimmed}`);
      }
    }

    // 3. Unambiguous ID prefix match
    const prefixMatches = index.snapshots.filter((s) => s.id.startsWith(trimmed));
    if (prefixMatches.length === 1) {
      return prefixMatches[0]!;
    }
    if (prefixMatches.length > 1) {
      const sample = prefixMatches
        .slice(0, 5)
        .map((s) => s.id)
        .join(", ");
      throw new SnapshotEngineError(
        "AMBIGUOUS_REF",
        `Referencia ambigua "${trimmed}": coincide con ${prefixMatches.length} snapshots (${sample}).`,
      );
    }

    throw new SnapshotEngineError("NOT_FOUND", `Snapshot no encontrado: ${trimmed}`);
  }

  /** Fast metadata-only paginated snapshot listing (newest-first, no workspace scan). */
  async listSnapshots(options?: ListSnapshotsOptions): Promise<ListSnapshotsResult> {
    const index = await this.loadIndex();
    const newestFirst = [...index.snapshots].reverse();
    const offset =
      typeof options?.offset === "number" && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const limit =
      typeof options?.limit === "number" && Number.isFinite(options.limit)
        ? Math.max(0, Math.floor(options.limit))
        : undefined;

    const snapshots =
      limit === undefined ? newestFirst.slice(offset) : newestFirst.slice(offset, offset + limit);

    return {
      snapshots,
      total: index.snapshots.length,
      activeSnapshotId: index.activeSnapshotId,
    };
  }

  /** Fast metadata-only project status (config + snapshot summaries, no workspace scan). */
  async getMetadataStatus(): Promise<MetadataStatus> {
    const [config, index] = await Promise.all([
      loadProjectConfig(this.storageDir, this.initialConfig),
      this.loadIndex(),
    ]);
    return {
      workspaceDir: this.workspaceDir,
      storageDir: this.storageDir,
      config,
      snapshots: [...index.snapshots].reverse(),
      activeSnapshotId: index.activeSnapshotId,
    };
  }

  async updateConfig(patch: TimerTravelConfigPatch): Promise<{
    readonly config: TimerTravelConfig;
    readonly evictedCount: number;
  }> {
    return this.withLock(async () => {
      const current = await loadProjectConfig(this.storageDir, this.initialConfig);
      const updated = sanitizeConfig(patch, current);
      await saveProjectConfig(this.storageDir, updated);

      const index = await this.loadIndex();
      const protectedIds = index.activeSnapshotId ? new Set([index.activeSnapshotId]) : undefined;
      const evictedIds = this.planRetentionEvictions(index, updated.maxSnapshots, protectedIds);
      if (evictedIds.length > 0) {
        await this.saveIndex(index);
        await this.cleanupEvictedSnapshots(evictedIds, index);
      }
      return { config: updated, evictedCount: evictedIds.length };
    });
  }

  async capture(options: CaptureOptions): Promise<CaptureResult> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      if (!options.force) {
        if (
          (options.trigger === "auto-tool" || options.trigger === "auto-prompt") &&
          !config.autoCapture
        ) {
          return { created: false, skippedReason: "disabled", snapshot: null, evictedCount: 0 };
        }
        if (options.trigger === "auto-prompt" && !config.captureBeforePrompt) {
          return { created: false, skippedReason: "disabled", snapshot: null, evictedCount: 0 };
        }
      }

      const index = await this.loadIndex();
      const latest = index.snapshots[index.snapshots.length - 1] ?? null;
      const activeSummary =
        (index.activeSnapshotId
          ? index.snapshots.find((s) => s.id === index.activeSnapshotId)
          : null) ?? latest;
      const activeManifest = activeSummary ? await this.loadManifest(activeSummary.id) : null;

      const persistedInScan = new Set<string>();
      const scanned = await scanWorkspace(this.workspaceDir, config, {
        statCache: activeManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlobAsync(hash),
        onFileContent: async (entry, content) => {
          if (persistedInScan.has(entry.hash)) return;
          if (!(await this.objectStore.hasBlobAsync(entry.hash))) {
            await this.objectStore.putBlob(content, entry.hash);
          }
          persistedInScan.add(entry.hash);
        },
      });

      if (!options.force && activeSummary && activeSummary.treeHash === scanned.treeHash) {
        return {
          created: false,
          skippedReason: "unchanged",
          snapshot: activeSummary,
          evictedCount: 0,
        };
      }

      // Verify any stat-cached entries are still backed by blobs (and re-hash safely if missing)
      const mutableFiles = toNullProtoFileMap(scanned.files as Record<string, FileEntry>);
      const maxBytes = Math.floor(config.maxFileSizeMB * 1024 * 1024);
      const persistRes = await this.persistMissingBlobs(mutableFiles, maxBytes);
      const finalTreeHash = persistRes.mutated ? computeTreeHash(mutableFiles) : scanned.treeHash;
      const finalFileCount = persistRes.mutated ? Object.keys(mutableFiles).length : scanned.fileCount;
      const finalTotalBytes = persistRes.mutated ? persistRes.totalBytes : scanned.totalBytes;

      if (!options.force && activeSummary && activeSummary.treeHash === finalTreeHash) {
        return {
          created: false,
          skippedReason: "unchanged",
          snapshot: activeSummary,
          evictedCount: 0,
        };
      }

      const diffFromPrevious = activeManifest
        ? compareFileTrees(activeManifest.files, mutableFiles)
        : {
            added: finalFileCount,
            modified: 0,
            deleted: 0,
            total: finalFileCount,
            sampleFiles: Object.keys(mutableFiles)
              .sort()
              .slice(0, 8)
              .map((p) => `+${p}`),
          };

      const seq = index.nextSeq++;
      const id = `snap_${String(seq).padStart(4, "0")}_${randomUUID().slice(0, 8)}`;
      const summary: SnapshotSummary = {
        id,
        seq,
        label: sanitizeLabel(options.label, `Snapshot #${seq}`),
        trigger: options.trigger,
        action: options.action,
        createdAt: Date.now(),
        treeHash: finalTreeHash,
        fileCount: finalFileCount,
        totalBytes: finalTotalBytes,
        ...(scanned.skippedLargeFiles > 0 ? { skippedLargeFiles: scanned.skippedLargeFiles } : {}),
        diffFromPrevious,
      };

      const manifest: SnapshotManifest = {
        ...summary,
        files: mutableFiles,
      };

      // Write-ahead commit order: manifest -> index -> delete evicted manifests & blobs
      await this.saveManifest(manifest);
      index.snapshots.push(summary);
      index.activeSnapshotId = id;

      const evictedIds = this.planRetentionEvictions(index, config.maxSnapshots, new Set([id]));
      await this.saveIndex(index);
      await this.cleanupEvictedSnapshots(evictedIds, index);

      return {
        created: true,
        snapshot: summary,
        evictedCount: evictedIds.length,
      };
    });
  }

  /** Read-only status computation (runs without holding the exclusive write lock). */
  async getStatus(): Promise<TimelineStatus> {
    const [config, index] = await Promise.all([
      loadProjectConfig(this.storageDir, this.initialConfig),
      this.loadIndex(),
    ]);

    const activeSummary =
      index.snapshots.find((s) => s.id === index.activeSnapshotId) ??
      index.snapshots[index.snapshots.length - 1] ??
      null;

    const activeManifest = activeSummary ? await this.loadManifest(activeSummary.id) : null;
    const [scanned, diskUsage] = await Promise.all([
      scanWorkspace(this.workspaceDir, config, {
        statCache: activeManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlobAsync(hash),
      }),
      this.objectStore.getDiskUsage(),
    ]);

    const liveChanges = activeManifest
      ? compareFileTrees(activeManifest.files, scanned.files)
      : EMPTY_DIFF;
    const liveDirty = activeSummary
      ? activeSummary.treeHash !== scanned.treeHash
      : scanned.fileCount > 0;

    const logicalBytes = index.snapshots.reduce((acc, s) => acc + s.totalBytes, 0);

    const stats: StorageStats = {
      snapshotCount: index.snapshots.length,
      maxSnapshots: config.maxSnapshots,
      blobCount: diskUsage.blobCount,
      diskBytes: diskUsage.diskBytes,
      logicalBytes,
      storageDir: this.storageDir,
    };

    return {
      workspaceDir: this.workspaceDir,
      config,
      stats,
      activeSnapshotId: activeSummary?.id ?? null,
      activeSnapshotSeq: activeSummary?.seq ?? null,
      liveDirty,
      liveTreeHash: scanned.treeHash,
      liveChanges,
      skippedLargeFiles: scanned.skippedLargeFiles,
      snapshots: [...index.snapshots].reverse(),
    };
  }

  private async restoreUnlocked(
    index: ProjectIndex,
    config: TimerTravelConfig,
    snapshotId: string,
    options?: RewindOptions,
    preScannedLive?: ScannedWorkspace,
  ): Promise<RewindResult> {
    const targetSummary = index.snapshots.find((s) => s.id === snapshotId);
    if (!targetSummary) {
      throw new SnapshotEngineError("NOT_FOUND", `Snapshot no encontrado: ${snapshotId}`);
    }
    const targetManifest = await this.loadManifest(snapshotId);
    if (!targetManifest) {
      throw new SnapshotEngineError(
        "CORRUPT_STORE",
        `El manifiesto del snapshot #${targetSummary.seq} no está disponible.`,
      );
    }

    const activeSummary =
      (index.activeSnapshotId
        ? index.snapshots.find((s) => s.id === index.activeSnapshotId)
        : null) ??
      index.snapshots[index.snapshots.length - 1] ??
      null;
    const activeManifest = activeSummary ? await this.loadManifest(activeSummary.id) : null;

    const live =
      preScannedLive ??
      (await scanWorkspace(this.workspaceDir, config, {
        statCache: activeManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlobAsync(hash),
      }));

    // Pre-flight path, symlink, and blob integrity checks BEFORE modifying any workspace file.
    // Cache verified buffers up to MAX_PREFLIGHT_CACHE_BYTES so step 3 avoids double gunzip + SHA-256.
    const verifiedHashes = new Set<string>();
    const preflightBlobCache = new Map<string, Buffer>();
    let cachedBytes = 0;
    for (const relPath of Object.keys(targetManifest.files)) {
      const targetEntry = targetManifest.files[relPath]!;
      const absPath = this.safeResolveWorkspacePath(relPath);
      await this.assertNoSymlinkEscape(absPath);

      const liveEntry = Object.hasOwn(live.files, relPath) ? live.files[relPath] : undefined;
      if (!liveEntry || liveEntry.hash !== targetEntry.hash) {
        if (!verifiedHashes.has(targetEntry.hash)) {
          try {
            const buf = await this.objectStore.getBlob(targetEntry.hash, MAX_BLOB_READ_BYTES);
            if (cachedBytes + buf.length <= MAX_PREFLIGHT_CACHE_BYTES) {
              preflightBlobCache.set(targetEntry.hash, buf);
              cachedBytes += buf.length;
            }
          } catch (err) {
            throw new SnapshotEngineError(
              "CORRUPT_STORE",
              `Restauración abortada: falta o está corrupto el blob de contenido para "${relPath}" en el snapshot #${targetSummary.seq}. Ningún archivo fue modificado.`,
              { cause: err },
            );
          }
          verifiedHashes.add(targetEntry.hash);
        }
      }
    }

    for (const relPath of Object.keys(live.files)) {
      if (Object.hasOwn(targetManifest.files, relPath)) continue;
      const absPath = this.safeResolveWorkspacePath(relPath);
      await this.assertNoSymlinkEscape(absPath);
    }

    // Optional automatic safety snapshot COMMITTED TO INDEX BEFORE mutating the workspace
    let safetySnapshot: SnapshotSummary | null = null;
    const alreadySavedInTimeline = index.snapshots.some((s) => s.treeHash === live.treeHash);

    if (
      config.saveBeforeRewind &&
      !options?.skipSafetySnapshot &&
      live.treeHash !== targetManifest.treeHash &&
      !alreadySavedInTimeline
    ) {
      const liveFilesCopy = toNullProtoFileMap(live.files as Record<string, FileEntry>);
      const maxBytes = Math.floor(config.maxFileSizeMB * 1024 * 1024);
      const persistRes = await this.persistMissingBlobs(liveFilesCopy, maxBytes);
      const safetyTreeHash = persistRes.mutated ? computeTreeHash(liveFilesCopy) : live.treeHash;
      const safetyFileCount = persistRes.mutated ? Object.keys(liveFilesCopy).length : live.fileCount;
      const safetyTotalBytes = persistRes.mutated ? persistRes.totalBytes : live.totalBytes;

      const diffFromPrevious = activeManifest
        ? compareFileTrees(activeManifest.files, liveFilesCopy)
        : EMPTY_DIFF;
      const seq = index.nextSeq++;
      const safetyId = `snap_${String(seq).padStart(4, "0")}_${randomUUID().slice(0, 8)}`;
      safetySnapshot = {
        id: safetyId,
        seq,
        label: `Respaldo automático antes de volver a #${targetSummary.seq}`,
        trigger: "auto-rewind-safety",
        action: "rewind",
        createdAt: Date.now(),
        treeHash: safetyTreeHash,
        fileCount: safetyFileCount,
        totalBytes: safetyTotalBytes,
        ...(live.skippedLargeFiles > 0 ? { skippedLargeFiles: live.skippedLargeFiles } : {}),
        diffFromPrevious,
      };
      await this.saveManifest({ ...safetySnapshot, files: liveFilesCopy });
      index.snapshots.push(safetySnapshot);
      // Persist safety snapshot into index.json immediately so any mid-restore crash stays recoverable
      await this.saveIndex(index);
    }

    const changedFiles: RewindFileAction[] = [];
    let restoredCount = 0;
    let createdCount = 0;
    let deletedCount = 0;
    let unchangedCount = 0;

    // 1. Delete non-ignored live files that do not exist in the target snapshot FIRST.
    //    This prevents case-insensitive FS data loss on case-only renames (macOS/Windows)
    //    and clears file<->directory collisions before writing target files.
    const dirsToPrune = new Set<string>();
    for (const relPath of Object.keys(live.files)) {
      if (Object.hasOwn(targetManifest.files, relPath)) continue;
      const absPath = this.safeResolveWorkspacePath(relPath);
      await this.assertNoSymlinkEscape(absPath);
      await rm(absPath, { force: true });
      deletedCount++;
      changedFiles.push({ path: relPath, action: "deleted" });
      dirsToPrune.add(path.dirname(absPath));
    }

    // 2. Remove empty directories left behind by deleted files BEFORE creating target files
    const sortedDirs = Array.from(dirsToPrune).sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      await this.pruneEmptyDirsUpward(dir);
    }

    // 3. Restore/create every file from the target snapshot via atomic sibling temp + rename
    for (const relPath of Object.keys(targetManifest.files)) {
      const targetEntry = targetManifest.files[relPath]!;
      const safeMode = targetEntry.mode & 0o777;
      const liveEntry = Object.hasOwn(live.files, relPath) ? live.files[relPath] : undefined;

      if (liveEntry && liveEntry.hash === targetEntry.hash) {
        if (process.platform !== "win32" && (liveEntry.mode & 0o777) !== safeMode) {
          const absPath = this.safeResolveWorkspacePath(relPath);
          await this.assertNoSymlinkEscape(absPath);
          await chmod(absPath, safeMode).catch(() => {});
          restoredCount++;
          changedFiles.push({ path: relPath, action: "restored" });
        } else {
          unchangedCount++;
        }
        continue;
      }

      const absPath = this.safeResolveWorkspacePath(relPath);
      await this.assertNoSymlinkEscape(absPath);

      // Handle empty directory colliding with a target file path
      await this.clearEmptyDirCollision(absPath);

      const content =
        preflightBlobCache.get(targetEntry.hash) ??
        (await this.objectStore.getBlob(targetEntry.hash, MAX_BLOB_READ_BYTES));
      const parentDir = path.dirname(absPath);
      await mkdir(parentDir, { recursive: true });
      await this.assertNoSymlinkEscape(parentDir);

      await this.writeWorkspaceFileAtomic(absPath, content, safeMode);

      if (liveEntry) {
        restoredCount++;
        changedFiles.push({ path: relPath, action: "restored" });
      } else {
        createdCount++;
        changedFiles.push({ path: relPath, action: "created" });
      }
    }

    index.activeSnapshotId = targetSummary.id;
    // Protect both the restored snapshot and the freshly created safety backup from immediate eviction
    const protectedIds = new Set<string>([targetSummary.id]);
    if (safetySnapshot) protectedIds.add(safetySnapshot.id);
    const evictedIds = this.planRetentionEvictions(index, config.maxSnapshots, protectedIds);
    await this.saveIndex(index);
    await this.cleanupEvictedSnapshots(evictedIds, index);

    changedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    return {
      targetSnapshot: targetSummary,
      safetySnapshot,
      restoredCount,
      createdCount,
      deletedCount,
      unchangedCount,
      changedFiles,
    };
  }

  async restore(snapshotId: string, options?: RewindOptions): Promise<RewindResult> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      const index = await this.loadIndex();
      return this.restoreUnlocked(index, config, snapshotId, options);
    });
  }

  async undo(): Promise<RewindResult> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      const index = await this.loadIndex();
      if (index.snapshots.length === 0) {
        throw new SnapshotEngineError(
          "NOT_FOUND",
          "Todavía no hay snapshots guardados para rebobinar.",
        );
      }

      // index.snapshots is oldest-first
      const activeIdx = index.activeSnapshotId
        ? index.snapshots.findIndex((s) => s.id === index.activeSnapshotId)
        : index.snapshots.length - 1;
      const effectiveActiveIdx = activeIdx >= 0 ? activeIdx : index.snapshots.length - 1;
      const activeSummary = index.snapshots[effectiveActiveIdx]!;
      const activeManifest = await this.loadManifest(activeSummary.id);

      const live = await scanWorkspace(this.workspaceDir, config, {
        statCache: activeManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlobAsync(hash),
      });

      // If live workspace has unsaved edits relative to the active snapshot, restore the active snapshot first
      if (activeSummary.treeHash !== live.treeHash) {
        return this.restoreUnlocked(index, config, activeSummary.id, undefined, live);
      }

      // Otherwise step back to the immediately older snapshot
      const previous = index.snapshots[effectiveActiveIdx - 1];
      if (!previous) {
        throw new SnapshotEngineError("NOT_FOUND", "Ya estás en el snapshot más antiguo disponible.");
      }
      return this.restoreUnlocked(index, config, previous.id, undefined, live);
    });
  }

  /** Read-only diff against live workspace (runs without holding the exclusive write lock). */
  async diffAgainstLive(snapshotId: string): Promise<SnapshotDiffReport> {
    const [config, index] = await Promise.all([
      loadProjectConfig(this.storageDir, this.initialConfig),
      this.loadIndex(),
    ]);
    const summary = index.snapshots.find((s) => s.id === snapshotId);
    if (!summary) {
      throw new SnapshotEngineError("NOT_FOUND", `Snapshot no encontrado: ${snapshotId}`);
    }
    const manifest = await this.loadManifest(snapshotId);
    if (!manifest) {
      throw new SnapshotEngineError("CORRUPT_STORE", `Manifiesto no encontrado para #${summary.seq}`);
    }

    const live = await scanWorkspace(this.workspaceDir, config, {
      statCache: manifest.files,
      canReuseCachedHash: (hash) => this.objectStore.hasBlobAsync(hash),
    });
    const maxBytes = Math.floor(config.maxFileSizeMB * 1024 * 1024);
    const counts = compareFileTrees(manifest.files, live.files, 20);
    const files = await buildDetailedDiff(
      manifest.files,
      live.files,
      async (entry: FileEntry) => {
        try {
          return await this.objectStore.getBlob(entry.hash, MAX_BLOB_READ_BYTES);
        } catch {
          return null;
        }
      },
      async (entry: FileEntry) => {
        try {
          const absPath = this.safeResolveWorkspacePath(entry.path);
          await this.assertNoSymlinkEscape(absPath);
          const res = await readRegularFileSafe(absPath, maxBytes, true);
          return res.kind === "ok" && res.content ? res.content : null;
        } catch {
          return null;
        }
      },
    );

    return {
      baseLabel: `#${summary.seq} ${summary.label}`,
      targetLabel: "Versión actual (Workspace en vivo)",
      counts,
      files,
    };
  }

  async deleteSnapshot(snapshotId: string): Promise<{ readonly deleted: boolean }> {
    return this.withLock(async () => {
      const index = await this.loadIndex();
      const pos = index.snapshots.findIndex((s) => s.id === snapshotId);
      if (pos === -1) return { deleted: false };

      index.snapshots.splice(pos, 1);
      if (index.activeSnapshotId === snapshotId) {
        index.activeSnapshotId = index.snapshots[index.snapshots.length - 1]?.id ?? null;
      }
      // Commit index BEFORE deleting manifest and blobs
      await this.saveIndex(index);
      await this.cleanupEvictedSnapshots([snapshotId], index, true);
      return { deleted: true };
    });
  }

  async clearAll(): Promise<{ readonly clearedCount: number }> {
    return this.withLock(async () => {
      const index = await this.loadIndex();
      const clearedCount = index.snapshots.length;
      index.snapshots = [];
      index.activeSnapshotId = null;

      // Commit empty index FIRST so crash leaves consistent state
      await this.saveIndex(index);

      // Sweep all manifests (including any crash-orphaned .json/.tmp files)
      try {
        const entries = await readdir(this.snapshotsDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          if (entry.name.endsWith(".json") || entry.name.endsWith(".tmp")) {
            await rm(path.join(this.snapshotsDir, entry.name), { force: true }).catch(() => {});
          }
        }
      } catch {
        // snapshotsDir may not exist yet
      }

      await this.objectStore.garbageCollect(new Set());
      return { clearedCount };
    });
  }

  private safeResolveWorkspacePath(relPosix: string): string {
    if (
      typeof relPosix !== "string" ||
      relPosix.length === 0 ||
      relPosix.includes("\0") ||
      relPosix.includes("\\") ||
      relPosix.startsWith("/")
    ) {
      throw new SnapshotEngineError(
        "INVALID_PATH",
        `Ruta fuera del workspace bloqueada por seguridad: ${String(relPosix)}`,
      );
    }

    const segments = relPosix.split("/");
    for (const seg of segments) {
      if (seg === "" || seg === "." || seg === "..") {
        throw new SnapshotEngineError(
          "INVALID_PATH",
          `Ruta fuera del workspace bloqueada por seguridad: ${relPosix}`,
        );
      }
    }

    const resolved = path.resolve(this.workspaceDir, ...segments);
    const relative = path.relative(this.workspaceDir, resolved);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    ) {
      throw new SnapshotEngineError(
        "INVALID_PATH",
        `Ruta fuera del workspace bloqueada por seguridad: ${relPosix}`,
      );
    }
    return resolved;
  }

  /** Rejects restoring into or deleting through a symlink inside the workspace. */
  private async assertNoSymlinkEscape(absPath: string): Promise<void> {
    const relative = path.relative(this.workspaceDir, absPath);
    const segments = relative.split(path.sep).filter(Boolean);
    let current = this.workspaceDir;
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const info = await lstat(current);
        if (info.isSymbolicLink()) {
          throw new SnapshotEngineError(
            "SYMLINK_ESCAPE",
            `Restauración bloqueada por seguridad: "${path.relative(this.workspaceDir, current)}" es un enlace simbólico.`,
          );
        }
        if (!info.isDirectory()) {
          return;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return;
        throw err;
      }
    }
  }

  private async clearEmptyDirCollision(absPath: string): Promise<void> {
    try {
      const info = await lstat(absPath);
      if (info.isDirectory()) {
        try {
          await rmdir(absPath);
        } catch (err) {
          throw new SnapshotEngineError(
            "IO_ERROR",
            `No se puede restaurar el archivo "${path.relative(this.workspaceDir, absPath)}" porque existe un directorio no vacío con el mismo nombre.`,
            { cause: err },
          );
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw err;
    }
  }

  /**
   * Atomically replaces a workspace file using a sibling temp file (O_CREAT|O_EXCL|O_NOFOLLOW)
   * and rename(). Prevents hardlink in-place overwrites, handles read-only target files,
   * and avoids half-written files on crash.
   */
  private async writeWorkspaceFileAtomic(
    absPath: string,
    content: Buffer,
    safeMode: number,
  ): Promise<void> {
    const dir = path.dirname(absPath);
    const base = path.basename(absPath);
    const tmpPath = path.join(
      dir,
      `.${base}.tt-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
    );

    const openFlags =
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);

    try {
      const handle = await open(tmpPath, openFlags, safeMode);
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      if (process.platform !== "win32") {
        await chmod(tmpPath, safeMode).catch(() => {});
      }

      // Final TOCTOU check before rename so symlink targets are rejected explicitly
      await this.assertNoSymlinkEscape(absPath);

      try {
        await rename(tmpPath, absPath);
      } catch (renameErr) {
        const code = (renameErr as NodeJS.ErrnoException)?.code;
        if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
          // Clear read-only attribute on destination and retry once
          await chmod(absPath, 0o600).catch(() => {});
          await rename(tmpPath, absPath);
        } else {
          throw renameErr;
        }
      }
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async pruneEmptyDirsUpward(startDir: string): Promise<void> {
    let current = path.resolve(startDir);
    while (current !== this.workspaceDir && current.startsWith(this.workspaceDir + path.sep)) {
      let info;
      try {
        info = await lstat(current);
      } catch {
        current = path.dirname(current);
        continue;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) break;
      try {
        const items = await readdir(current);
        if (items.length > 0) break;
        await rmdir(current);
      } catch {
        break;
      }
      current = path.dirname(current);
    }
  }
}
