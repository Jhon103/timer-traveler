import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  atomicWriteJson,
  canonicalizeWorkspaceDir,
  ensurePrivateDir,
  loadProjectConfig,
  resolveProjectStorageDir,
  sanitizeConfig,
  saveProjectConfig,
} from "./config.js";
import { buildDetailedDiff, compareFileTrees } from "./diff.js";
import { withFileLock } from "./lock.js";
import { ObjectStore } from "./object-store.js";
import { scanWorkspace } from "./scanner.js";
import type {
  CaptureOptions,
  CaptureResult,
  CompressionMode,
  DiffCounts,
  DoctorIssue,
  DoctorReport,
  FileEntry,
  OptimizeResult,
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

const EMPTY_DIFF: DiffCounts = {
  added: 0,
  modified: 0,
  deleted: 0,
  total: 0,
  sampleFiles: [],
};

const WINDOWS_RESERVED_SEGMENT = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

function normalizeRelPosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\/+/, "").replace(/\/+$/, "");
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
    return path.join(this.snapshotsDir, `${snapshotId}.json`);
  }

  private parseIndexRaw(raw: string): ProjectIndex | null {
    try {
      const parsed = JSON.parse(raw) as ProjectIndex;
      if (parsed && Array.isArray(parsed.snapshots)) {
        return {
          version: 1,
          workspaceDir: this.workspaceDir,
          nextSeq:
            typeof parsed.nextSeq === "number" && Number.isFinite(parsed.nextSeq)
              ? parsed.nextSeq
              : parsed.snapshots.length + 1,
          activeSnapshotId: parsed.activeSnapshotId ?? null,
          snapshots: parsed.snapshots,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  private async reconstructIndexFromManifests(): Promise<ProjectIndex | null> {
    if (!existsSync(this.snapshotsDir)) return null;
    try {
      const entries = await readdir(this.snapshotsDir, { withFileTypes: true });
      const recovered: SnapshotSummary[] = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
        try {
          const raw = await readFile(path.join(this.snapshotsDir, entry.name), "utf8");
          const manifest = JSON.parse(raw) as SnapshotManifest;
          if (manifest && typeof manifest.id === "string" && typeof manifest.seq === "number") {
            const { files: _files, ...summary } = manifest;
            recovered.push(summary);
          }
        } catch {
          // Skip corrupt individual manifest
        }
      }
      if (recovered.length === 0) return null;
      recovered.sort((a, b) => a.seq - b.seq);
      const maxSeq = recovered[recovered.length - 1]!.seq;
      return {
        version: 1,
        workspaceDir: this.workspaceDir,
        nextSeq: maxSeq + 1,
        activeSnapshotId: recovered[recovered.length - 1]!.id,
        snapshots: recovered,
      };
    } catch {
      return null;
    }
  }

  private async loadIndexWithMeta(): Promise<{
    readonly index: ProjectIndex;
    readonly recovered: boolean;
  }> {
    // 1. Primary index.json
    if (existsSync(this.indexPath)) {
      try {
        const raw = await readFile(this.indexPath, "utf8");
        const parsed = this.parseIndexRaw(raw);
        if (parsed) return { index: parsed, recovered: false };
      } catch {
        // Fall through to backup recovery
      }
    }

    // 2. Fallback to index.json.bak
    const backupPath = `${this.indexPath}.bak`;
    if (existsSync(backupPath)) {
      try {
        const raw = await readFile(backupPath, "utf8");
        const parsed = this.parseIndexRaw(raw);
        if (parsed) return { index: parsed, recovered: true };
      } catch {
        // Fall through to manifest reconstruction
      }
    }

    // 3. Fallback: reconstruct from snapshots/*.json if primary & backup are damaged
    const reconstructed = await this.reconstructIndexFromManifests();
    if (reconstructed) {
      return { index: reconstructed, recovered: true };
    }

    return {
      index: {
        version: 1,
        workspaceDir: this.workspaceDir,
        nextSeq: 1,
        activeSnapshotId: null,
        snapshots: [],
      },
      recovered: false,
    };
  }

  private async loadIndex(): Promise<ProjectIndex> {
    const { index, recovered } = await this.loadIndexWithMeta();
    if (recovered) {
      await this.saveIndex(index).catch(() => {});
    }
    return index;
  }

  private async saveIndex(index: ProjectIndex): Promise<void> {
    await atomicWriteJson(this.indexPath, index, { keepBackup: true });
  }

  private async loadManifest(snapshotId: string): Promise<SnapshotManifest | null> {
    try {
      const raw = await readFile(this.manifestPath(snapshotId), "utf8");
      return JSON.parse(raw) as SnapshotManifest;
    } catch {
      return null;
    }
  }

  private async saveManifest(manifest: SnapshotManifest): Promise<void> {
    await atomicWriteJson(this.manifestPath(manifest.id), manifest);
  }

  private async persistMissingBlobs(
    files: Readonly<Record<string, FileEntry>>,
    compression: CompressionMode,
  ): Promise<void> {
    const written = new Set<string>();
    for (const entry of Object.values(files)) {
      if (written.has(entry.hash) || this.objectStore.hasBlob(entry.hash)) {
        continue;
      }
      const absPath = this.safeResolveWorkspacePath(entry.path);
      const content = await readFile(absPath);
      await this.objectStore.putBlob(content, entry.hash, {
        compression,
        relPath: entry.path,
      });
      written.add(entry.hash);
    }
  }

  private async collectReferencedHashes(
    index: ProjectIndex,
  ): Promise<{ readonly hashes: Set<string>; readonly hints: Map<string, string> }> {
    const hashes = new Set<string>();
    const hints = new Map<string, string>();
    for (const summary of index.snapshots) {
      const manifest = await this.loadManifest(summary.id);
      if (!manifest) continue;
      for (const file of Object.values(manifest.files)) {
        hashes.add(file.hash);
        if (!hints.has(file.hash)) {
          hints.set(file.hash, file.path);
        }
      }
    }
    return { hashes, hints };
  }

  private async runGarbageCollection(index: ProjectIndex): Promise<number> {
    const { hashes } = await this.collectReferencedHashes(index);
    return this.objectStore.garbageCollect(hashes);
  }

  private isProtectedFromEviction(
    snapshot: SnapshotSummary,
    protectedIds?: ReadonlySet<string>,
  ): boolean {
    if (snapshot.pinned) return true;
    if (protectedIds && protectedIds.has(snapshot.id)) return true;
    return false;
  }

  private async enforceRetention(
    index: ProjectIndex,
    config: TimerTravelConfig,
    protectedIds?: ReadonlySet<string>,
  ): Promise<number> {
    let evicted = 0;

    // 1. Enforce maxSnapshots (evicting oldest non-pinned, non-protected snapshot first)
    while (index.snapshots.length > config.maxSnapshots) {
      const evictIdx = index.snapshots.findIndex(
        (s) => !this.isProtectedFromEviction(s, protectedIds),
      );
      if (evictIdx === -1) {
        // All remaining snapshots are pinned or explicitly protected; do not destroy them
        break;
      }
      const [removed] = index.snapshots.splice(evictIdx, 1);
      if (!removed) break;
      evicted++;
      if (index.activeSnapshotId === removed.id) {
        index.activeSnapshotId = index.snapshots[0]?.id ?? null;
      }
      await rm(this.manifestPath(removed.id), { force: true }).catch(() => {});
    }

    if (evicted > 0) {
      await this.runGarbageCollection(index);
    }

    // 2. Enforce optional maxDiskMB budget (when > 0)
    if (config.maxDiskMB > 0) {
      const budgetBytes = config.maxDiskMB * 1024 * 1024;
      while (index.snapshots.length > 1) {
        const usage = await this.objectStore.getDiskUsage();
        if (usage.diskBytes <= budgetBytes) break;

        const evictIdx = index.snapshots.findIndex(
          (s) => !this.isProtectedFromEviction(s, protectedIds),
        );
        if (evictIdx === -1) break;

        const [removed] = index.snapshots.splice(evictIdx, 1);
        if (!removed) break;
        evicted++;
        if (index.activeSnapshotId === removed.id) {
          index.activeSnapshotId = index.snapshots[0]?.id ?? null;
        }
        await rm(this.manifestPath(removed.id), { force: true }).catch(() => {});
        await this.runGarbageCollection(index);
      }
    }

    return evicted;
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
      const evictedCount = await this.enforceRetention(index, updated, protectedIds);
      if (evictedCount > 0) {
        await this.saveIndex(index);
      }
      return { config: updated, evictedCount };
    });
  }

  async pinSnapshot(
    snapshotId: string,
    pinned: boolean,
  ): Promise<{ readonly snapshot: SnapshotSummary }> {
    return this.withLock(async () => {
      const index = await this.loadIndex();
      const idx = index.snapshots.findIndex((s) => s.id === snapshotId);
      if (idx === -1) {
        throw new Error(`Snapshot no encontrado: ${snapshotId}`);
      }
      const updatedSummary: SnapshotSummary = {
        ...index.snapshots[idx]!,
        pinned,
      };
      index.snapshots[idx] = updatedSummary;

      const manifest = await this.loadManifest(snapshotId);
      if (manifest) {
        await this.saveManifest({ ...manifest, pinned });
      }
      await this.saveIndex(index);
      return { snapshot: updatedSummary };
    });
  }

  async capture(options: CaptureOptions): Promise<CaptureResult> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      if (
        !options.force &&
        (options.trigger === "auto-tool" || options.trigger === "auto-prompt") &&
        !config.autoCapture
      ) {
        return { created: false, skippedReason: "disabled", snapshot: null, evictedCount: 0 };
      }

      const index = await this.loadIndex();
      const latest = index.snapshots[index.snapshots.length - 1] ?? null;
      const latestManifest = latest ? await this.loadManifest(latest.id) : null;

      const scanned = await scanWorkspace(this.workspaceDir, config, {
        statCache: latestManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlob(hash),
      });

      if (!options.force && latest && latest.treeHash === scanned.treeHash) {
        return {
          created: false,
          skippedReason: "unchanged",
          snapshot: latest,
          evictedCount: 0,
        };
      }

      await this.persistMissingBlobs(scanned.files, config.compression);

      const diffFromPrevious = latestManifest
        ? compareFileTrees(latestManifest.files, scanned.files)
        : {
            added: scanned.fileCount,
            modified: 0,
            deleted: 0,
            total: scanned.fileCount,
            sampleFiles: Object.keys(scanned.files)
              .sort()
              .slice(0, 8)
              .map((p) => `+${p}`),
          };

      const seq = index.nextSeq++;
      const id = `snap_${String(seq).padStart(4, "0")}_${randomUUID().slice(0, 8)}`;
      const summary: SnapshotSummary = {
        id,
        seq,
        label: options.label.trim() || `Snapshot #${seq}`,
        trigger: options.trigger,
        action: options.action,
        createdAt: Date.now(),
        treeHash: scanned.treeHash,
        fileCount: scanned.fileCount,
        totalBytes: scanned.totalBytes,
        ...(options.pinned ? { pinned: true } : {}),
        ...(scanned.skippedLargeFiles > 0 ? { skippedLargeFiles: scanned.skippedLargeFiles } : {}),
        ...(scanned.skippedSensitiveFiles > 0
          ? { skippedSensitiveFiles: scanned.skippedSensitiveFiles }
          : {}),
        diffFromPrevious,
      };

      const manifest: SnapshotManifest = {
        ...summary,
        files: scanned.files,
      };

      await this.saveManifest(manifest);
      index.snapshots.push(summary);
      index.activeSnapshotId = id;

      const evictedCount = await this.enforceRetention(index, config, new Set([id]));
      await this.saveIndex(index);

      return {
        created: true,
        snapshot: summary,
        evictedCount,
      };
    });
  }

  async getStatus(): Promise<TimelineStatus> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      const index = await this.loadIndex();

      const activeSummary =
        index.snapshots.find((s) => s.id === index.activeSnapshotId) ??
        index.snapshots[index.snapshots.length - 1] ??
        null;

      const activeManifest = activeSummary ? await this.loadManifest(activeSummary.id) : null;
      const scanned = await scanWorkspace(this.workspaceDir, config, {
        statCache: activeManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlob(hash),
      });

      const liveChanges = activeManifest
        ? compareFileTrees(activeManifest.files, scanned.files)
        : EMPTY_DIFF;
      const liveDirty = activeSummary
        ? activeSummary.treeHash !== scanned.treeHash
        : scanned.fileCount > 0;

      const { blobCount, diskBytes } = await this.objectStore.getDiskUsage();
      const logicalBytes = index.snapshots.reduce((acc, s) => acc + s.totalBytes, 0);

      const stats: StorageStats = {
        snapshotCount: index.snapshots.length,
        maxSnapshots: config.maxSnapshots,
        blobCount,
        diskBytes,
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
        skippedSensitiveFiles: scanned.skippedSensitiveFiles,
        snapshots: [...index.snapshots].reverse(),
      };
    });
  }

  private async atomicWriteWorkspaceFile(
    absPath: string,
    content: Buffer,
    mode: number,
  ): Promise<void> {
    await mkdir(path.dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.tt-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await writeFile(tmpPath, content);
    if (process.platform !== "win32") {
      await chmod(tmpPath, mode).catch(() => {});
    }
    try {
      await rename(tmpPath, absPath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async restoreUnlocked(
    index: ProjectIndex,
    config: TimerTravelConfig,
    snapshotId: string,
    options?: RewindOptions,
  ): Promise<RewindResult> {
    const targetSummary = index.snapshots.find((s) => s.id === snapshotId);
    if (!targetSummary) {
      throw new Error(`Snapshot no encontrado: ${snapshotId}`);
    }
    const targetManifest = await this.loadManifest(snapshotId);
    if (!targetManifest) {
      throw new Error(`El manifiesto del snapshot #${targetSummary.seq} no está disponible.`);
    }

    const selectedFiles =
      options?.files && options.files.length > 0
        ? new Set(options.files.map(normalizeRelPosix).filter(Boolean))
        : null;
    const isPartial = selectedFiles !== null;

    const latest = index.snapshots[index.snapshots.length - 1] ?? null;
    const latestManifest = latest ? await this.loadManifest(latest.id) : null;

    const live = await scanWorkspace(this.workspaceDir, config, {
      statCache: latestManifest?.files,
      canReuseCachedHash: (hash) => this.objectStore.hasBlob(hash),
    });

    // Determine exact file sets to restore and delete (full or selective)
    const filesToCheckRestore = isPartial
      ? Object.entries(targetManifest.files).filter(([p]) => selectedFiles.has(p))
      : Object.entries(targetManifest.files);

    const filesToCheckDelete = isPartial
      ? Array.from(selectedFiles).filter((p) => !targetManifest.files[p] && Boolean(live.files[p]))
      : Object.keys(live.files).filter((p) => !targetManifest.files[p]);

    // Pre-flight cryptographic integrity & symlink safety check BEFORE modifying any workspace files
    const verifiedHashes = new Set<string>();
    for (const [relPath, targetEntry] of filesToCheckRestore) {
      const absPath = this.safeResolveWorkspacePath(relPath);
      await this.assertNoSymlinkEscape(absPath);

      const liveEntry = live.files[relPath];
      if (!liveEntry || liveEntry.hash !== targetEntry.hash) {
        if (!verifiedHashes.has(targetEntry.hash)) {
          const check = await this.objectStore.verifyBlob(targetEntry.hash);
          if (!check.ok) {
            throw new Error(
              `Restauración abortada: el blob de "${relPath}" en el snapshot #${targetSummary.seq} está ${check.reason === "corrupt" ? "corrupto" : "ausente"}. Ningún archivo fue modificado.`,
            );
          }
          verifiedHashes.add(targetEntry.hash);
        }
      }
    }

    for (const relPath of filesToCheckDelete) {
      const absPath = this.safeResolveWorkspacePath(relPath);
      await this.assertNoSymlinkEscape(absPath);
    }

    // Optional automatic safety snapshot before rewinding
    let safetySnapshot: SnapshotSummary | null = null;
    const alreadySavedInTimeline = index.snapshots.some((s) => s.treeHash === live.treeHash);

    if (
      config.saveBeforeRewind &&
      !options?.skipSafetySnapshot &&
      (isPartial || live.treeHash !== targetManifest.treeHash) &&
      !alreadySavedInTimeline
    ) {
      await this.persistMissingBlobs(live.files, config.compression);
      const diffFromPrevious = latestManifest
        ? compareFileTrees(latestManifest.files, live.files)
        : EMPTY_DIFF;
      const seq = index.nextSeq++;
      const safetyId = `snap_${String(seq).padStart(4, "0")}_${randomUUID().slice(0, 8)}`;
      safetySnapshot = {
        id: safetyId,
        seq,
        label: isPartial
          ? `Respaldo automático antes de restaurar ${selectedFiles.size} archivo(s) de #${targetSummary.seq}`
          : `Respaldo automático antes de volver a #${targetSummary.seq}`,
        trigger: "auto-rewind-safety",
        action: "rewind",
        createdAt: Date.now(),
        treeHash: live.treeHash,
        fileCount: live.fileCount,
        totalBytes: live.totalBytes,
        ...(live.skippedLargeFiles > 0 ? { skippedLargeFiles: live.skippedLargeFiles } : {}),
        ...(live.skippedSensitiveFiles > 0
          ? { skippedSensitiveFiles: live.skippedSensitiveFiles }
          : {}),
        diffFromPrevious,
      };
      await this.saveManifest({ ...safetySnapshot, files: live.files });
      index.snapshots.push(safetySnapshot);
    }

    const changedFiles: RewindFileAction[] = [];
    let restoredCount = 0;
    let createdCount = 0;
    let deletedCount = 0;
    let unchangedCount = 0;

    // 1. Atomically restore/create each file from the target snapshot
    for (const [relPath, targetEntry] of filesToCheckRestore) {
      const liveEntry = live.files[relPath];
      if (liveEntry && liveEntry.hash === targetEntry.hash) {
        if (process.platform !== "win32" && liveEntry.mode !== targetEntry.mode) {
          const absPath = this.safeResolveWorkspacePath(relPath);
          await chmod(absPath, targetEntry.mode).catch(() => {});
          restoredCount++;
          changedFiles.push({ path: relPath, action: "restored" });
        } else {
          unchangedCount++;
        }
        continue;
      }

      const absPath = this.safeResolveWorkspacePath(relPath);
      const content = await this.objectStore.getBlob(targetEntry.hash);
      await this.atomicWriteWorkspaceFile(absPath, content, targetEntry.mode);

      if (liveEntry) {
        restoredCount++;
        changedFiles.push({ path: relPath, action: "restored" });
      } else {
        createdCount++;
        changedFiles.push({ path: relPath, action: "created" });
      }
    }

    // 2. Delete non-ignored live files that did not exist in the target snapshot
    const dirsToPrune = new Set<string>();
    for (const relPath of filesToCheckDelete) {
      const absPath = this.safeResolveWorkspacePath(relPath);
      await rm(absPath, { force: true });
      deletedCount++;
      changedFiles.push({ path: relPath, action: "deleted" });
      dirsToPrune.add(path.dirname(absPath));
    }

    // 3. Remove empty directories created by deleted files (never touching workspace root)
    const sortedDirs = Array.from(dirsToPrune).sort((a, b) => b.length - a.length);
    for (const dir of sortedDirs) {
      await this.pruneEmptyDirsUpward(dir);
    }

    if (!isPartial) {
      index.activeSnapshotId = targetSummary.id;
    }

    // Protect restored snapshot, active snapshot, and freshly created safety backup from immediate eviction
    const protectedIds = new Set<string>([targetSummary.id]);
    if (index.activeSnapshotId) protectedIds.add(index.activeSnapshotId);
    if (safetySnapshot) protectedIds.add(safetySnapshot.id);
    await this.enforceRetention(index, config, protectedIds);
    await this.saveIndex(index);

    changedFiles.sort((a, b) => a.path.localeCompare(b.path));

    return {
      targetSnapshot: targetSummary,
      safetySnapshot,
      partial: isPartial,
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
        throw new Error("Todavía no hay snapshots guardados para rebobinar.");
      }

      const activeIdx = index.activeSnapshotId
        ? index.snapshots.findIndex((s) => s.id === index.activeSnapshotId)
        : index.snapshots.length - 1;
      const effectiveActiveIdx = activeIdx >= 0 ? activeIdx : index.snapshots.length - 1;
      const activeSummary = index.snapshots[effectiveActiveIdx]!;
      const activeManifest = await this.loadManifest(activeSummary.id);

      const live = await scanWorkspace(this.workspaceDir, config, {
        statCache: activeManifest?.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlob(hash),
      });

      if (activeSummary.treeHash !== live.treeHash) {
        return this.restoreUnlocked(index, config, activeSummary.id);
      }

      const previous = index.snapshots[effectiveActiveIdx - 1];
      if (!previous) {
        throw new Error("Ya estás en el snapshot más antiguo disponible.");
      }
      return this.restoreUnlocked(index, config, previous.id);
    });
  }

  async optimize(modeOverride?: CompressionMode): Promise<OptimizeResult> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      const mode = modeOverride ?? config.compression;
      const index = await this.loadIndex();
      const { hashes, hints } = await this.collectReferencedHashes(index);
      const res = await this.objectStore.optimizeBlobs(mode, hashes, hints);
      return {
        compression: mode,
        blobsProcessed: res.blobsProcessed,
        blobsRecompressed: res.blobsRecompressed,
        orphansRemoved: res.orphansRemoved,
        bytesBefore: res.bytesBefore,
        bytesAfter: res.bytesAfter,
        bytesSaved: Math.max(0, res.bytesBefore - res.bytesAfter),
      };
    });
  }

  async doctor(options?: { readonly repair?: boolean }): Promise<DoctorReport> {
    return this.withLock(async () => {
      const repair = options?.repair ?? false;
      const issues: DoctorIssue[] = [];
      let repairedItems = 0;

      const { index, recovered } = await this.loadIndexWithMeta();
      if (recovered) {
        issues.push({
          severity: "warning",
          code: "INDEX_RECOVERED",
          message: "El índice principal se recuperó desde respaldo o manifiestos.",
        });
        if (repair) {
          await this.saveIndex(index);
          repairedItems++;
        }
      }

      if (repair) {
        await ensurePrivateDir(this.storageDir);
      }

      const validSnapshots: SnapshotSummary[] = [];
      const referencedHashes = new Set<string>();
      const verifiedCache = new Map<string, boolean>();
      let missingBlobs = 0;
      let corruptBlobs = 0;
      let blobsVerified = 0;

      for (const summary of index.snapshots) {
        const manifest = await this.loadManifest(summary.id);
        if (!manifest) {
          issues.push({
            severity: "error",
            code: "MISSING_MANIFEST",
            message: `Manifiesto faltante o corrupto para snapshot #${summary.seq} (${summary.id}).`,
          });
          if (repair) {
            repairedItems++;
          } else {
            validSnapshots.push(summary);
          }
          continue;
        }

        let snapshotHealthy = true;
        for (const file of Object.values(manifest.files)) {
          referencedHashes.add(file.hash);
          if (verifiedCache.has(file.hash)) {
            if (!verifiedCache.get(file.hash)) snapshotHealthy = false;
            continue;
          }
          const check = await this.objectStore.verifyBlob(file.hash);
          blobsVerified++;
          verifiedCache.set(file.hash, check.ok);
          if (!check.ok) {
            snapshotHealthy = false;
            if (check.reason === "missing") {
              missingBlobs++;
              issues.push({
                severity: "error",
                code: "MISSING_BLOB",
                message: `Blob faltante (${file.hash.slice(0, 12)}) referenciado por #${summary.seq} (${file.path}).`,
              });
            } else {
              corruptBlobs++;
              issues.push({
                severity: "error",
                code: "CORRUPT_BLOB",
                message: `Blob corrupto (${file.hash.slice(0, 12)}) referenciado por #${summary.seq} (${file.path}).`,
              });
            }
          }
        }

        if (snapshotHealthy || !repair) {
          validSnapshots.push(summary);
        } else {
          await rm(this.manifestPath(summary.id), { force: true }).catch(() => {});
          repairedItems++;
        }
      }

      // Check for orphaned blobs on disk
      const allDiskHashes = await this.objectStore.listAllBlobHashes();
      let orphanedBlobs = 0;
      for (const h of allDiskHashes) {
        if (!referencedHashes.has(h)) orphanedBlobs++;
      }

      if (orphanedBlobs > 0) {
        issues.push({
          severity: "warning",
          code: "ORPHANED_BLOBS",
          message: `${orphanedBlobs} blob(s) huérfanos en disco sin referencia en snapshots.`,
        });
      }

      if (repair) {
        index.snapshots = validSnapshots;
        if (
          index.activeSnapshotId &&
          !index.snapshots.some((s) => s.id === index.activeSnapshotId)
        ) {
          index.activeSnapshotId = index.snapshots[index.snapshots.length - 1]?.id ?? null;
        }
        const cleaned = await this.runGarbageCollection(index);
        repairedItems += cleaned;
        await this.saveIndex(index);
      }

      return {
        healthy: missingBlobs === 0 && corruptBlobs === 0 && issues.every((i) => i.severity !== "error"),
        recoveredFromBackup: recovered,
        snapshotsChecked: index.snapshots.length,
        blobsVerified,
        missingBlobs,
        corruptBlobs,
        orphanedBlobs,
        repairedItems,
        issues,
      };
    });
  }

  async diffAgainstLive(snapshotId: string): Promise<SnapshotDiffReport> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      const index = await this.loadIndex();
      const summary = index.snapshots.find((s) => s.id === snapshotId);
      if (!summary) {
        throw new Error(`Snapshot no encontrado: ${snapshotId}`);
      }
      const manifest = await this.loadManifest(snapshotId);
      if (!manifest) {
        throw new Error(`Manifiesto no encontrado para #${summary.seq}`);
      }

      const live = await scanWorkspace(this.workspaceDir, config, {
        statCache: manifest.files,
        canReuseCachedHash: (hash) => this.objectStore.hasBlob(hash),
      });
      const counts = compareFileTrees(manifest.files, live.files, 20);
      const files = await buildDetailedDiff(
        manifest.files,
        live.files,
        async (entry: FileEntry) => {
          try {
            return await this.objectStore.getBlob(entry.hash);
          } catch {
            return null;
          }
        },
        async (entry: FileEntry) => {
          try {
            return await readFile(this.safeResolveWorkspacePath(entry.path));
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
    });
  }

  async deleteSnapshot(snapshotId: string): Promise<{ readonly deleted: boolean }> {
    return this.withLock(async () => {
      const index = await this.loadIndex();
      const pos = index.snapshots.findIndex((s) => s.id === snapshotId);
      if (pos === -1) return { deleted: false };

      index.snapshots.splice(pos, 1);
      await rm(this.manifestPath(snapshotId), { force: true }).catch(() => {});
      if (index.activeSnapshotId === snapshotId) {
        index.activeSnapshotId = index.snapshots[index.snapshots.length - 1]?.id ?? null;
      }
      await this.runGarbageCollection(index);
      await this.saveIndex(index);
      return { deleted: true };
    });
  }

  async clearAll(): Promise<{ readonly clearedCount: number }> {
    return this.withLock(async () => {
      const index = await this.loadIndex();
      const clearedCount = index.snapshots.length;
      for (const s of index.snapshots) {
        await rm(this.manifestPath(s.id), { force: true }).catch(() => {});
      }
      index.snapshots = [];
      index.activeSnapshotId = null;
      await this.runGarbageCollection(index);
      await this.saveIndex(index);
      return { clearedCount };
    });
  }

  private safeResolveWorkspacePath(relPosix: string): string {
    if (!relPosix || relPosix.includes("\0")) {
      throw new Error(`Ruta inválida bloqueada por seguridad: ${relPosix}`);
    }
    const segments = relPosix.split("/");
    for (const seg of segments) {
      if (!seg || seg === "." || seg === ".." || WINDOWS_RESERVED_SEGMENT.test(seg)) {
        throw new Error(`Segmento de ruta inseguro bloqueado: ${relPosix}`);
      }
    }
    const resolved = path.resolve(this.workspaceDir, ...segments);
    const relative = path.relative(this.workspaceDir, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Ruta fuera del workspace bloqueada por seguridad: ${relPosix}`);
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
          throw new Error(
            `Restauración bloqueada por seguridad: "${path.relative(this.workspaceDir, current)}" es un enlace simbólico.`,
          );
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") return;
        throw err;
      }
    }
  }

  private async pruneEmptyDirsUpward(startDir: string): Promise<void> {
    let current = path.resolve(startDir);
    while (current !== this.workspaceDir && current.startsWith(this.workspaceDir + path.sep)) {
      if (!existsSync(current)) {
        current = path.dirname(current);
        continue;
      }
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
