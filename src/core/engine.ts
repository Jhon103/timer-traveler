import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  atomicWriteJson,
  canonicalizeWorkspaceDir,
  loadProjectConfig,
  resolveProjectStorageDir,
  sanitizeConfig,
  saveProjectConfig,
} from "./config.js";
import { buildDetailedDiff, compareFileTrees } from "./diff.js";
import { ObjectStore } from "./object-store.js";
import { scanWorkspace } from "./scanner.js";
import type {
  CaptureOptions,
  CaptureResult,
  DiffCounts,
  FileEntry,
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

const EMPTY_DIFF: DiffCounts = {
  added: 0,
  modified: 0,
  deleted: 0,
  total: 0,
  sampleFiles: [],
};

export class SnapshotEngine {
  readonly workspaceDir: string;
  readonly storageDir: string;
  private readonly indexPath: string;
  private readonly snapshotsDir: string;
  private readonly objectStore: ObjectStore;
  private readonly initialConfig?: TimerTravelConfigPatch;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: SnapshotEngineOptions) {
    this.workspaceDir = canonicalizeWorkspaceDir(options.workspaceDir);
    this.storageDir = resolveProjectStorageDir(this.workspaceDir, options.storageRoot);
    this.indexPath = path.join(this.storageDir, "index.json");
    this.snapshotsDir = path.join(this.storageDir, "snapshots");
    this.objectStore = new ObjectStore(this.storageDir);
    this.initialConfig = options.initialConfig;
  }

  private async withLock<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.lockChain;
    this.lockChain = prev.then(() => next);
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private manifestPath(snapshotId: string): string {
    return path.join(this.snapshotsDir, `${snapshotId}.json`);
  }

  private async loadIndex(): Promise<ProjectIndex> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as ProjectIndex;
      if (parsed && Array.isArray(parsed.snapshots)) {
        return {
          version: 1,
          workspaceDir: this.workspaceDir,
          nextSeq: typeof parsed.nextSeq === "number" ? parsed.nextSeq : parsed.snapshots.length + 1,
          activeSnapshotId: parsed.activeSnapshotId ?? null,
          snapshots: parsed.snapshots,
        };
      }
    } catch {
      // Fresh project index
    }
    return {
      version: 1,
      workspaceDir: this.workspaceDir,
      nextSeq: 1,
      activeSnapshotId: null,
      snapshots: [],
    };
  }

  private async saveIndex(index: ProjectIndex): Promise<void> {
    await atomicWriteJson(this.indexPath, index);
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

  private async runGarbageCollection(index: ProjectIndex): Promise<void> {
    const referenced = new Set<string>();
    for (const summary of index.snapshots) {
      const manifest = await this.loadManifest(summary.id);
      if (!manifest) continue;
      for (const file of Object.values(manifest.files)) {
        referenced.add(file.hash);
      }
    }
    await this.objectStore.garbageCollect(referenced);
  }

  private async enforceRetention(
    index: ProjectIndex,
    maxSnapshots: number,
  ): Promise<number> {
    let evicted = 0;
    while (index.snapshots.length > maxSnapshots) {
      const oldest = index.snapshots.shift();
      if (!oldest) break;
      evicted++;
      if (index.activeSnapshotId === oldest.id) {
        index.activeSnapshotId = index.snapshots[0]?.id ?? null;
      }
      await rm(this.manifestPath(oldest.id), { force: true }).catch(() => {});
    }
    if (evicted > 0) {
      await this.runGarbageCollection(index);
    }
    return evicted;
  }

  async getConfig(): Promise<TimerTravelConfig> {
    return loadProjectConfig(this.storageDir, this.initialConfig);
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
      const evictedCount = await this.enforceRetention(index, updated.maxSnapshots);
      if (evictedCount > 0) {
        await this.saveIndex(index);
      }
      return { config: updated, evictedCount };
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

      // Collect pending blobs during scan; only persist if not skipped
      const pendingBlobs = new Map<string, Buffer>();
      const scanned = await scanWorkspace(this.workspaceDir, config, {
        onFileContent: (entry, content) => {
          if (!this.objectStore.hasBlob(entry.hash) && !pendingBlobs.has(entry.hash)) {
            pendingBlobs.set(entry.hash, content);
          }
        },
      });

      if (!options.force && latest && latest.treeHash === scanned.treeHash) {
        return {
          created: false,
          skippedReason: "unchanged",
          snapshot: latest,
          evictedCount: 0,
        };
      }

      // Persist only newly seen blobs
      for (const [hash, content] of pendingBlobs) {
        await this.objectStore.putBlob(content, hash);
      }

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
        diffFromPrevious,
      };

      const manifest: SnapshotManifest = {
        ...summary,
        files: scanned.files,
      };

      await this.saveManifest(manifest);
      index.snapshots.push(summary);
      index.activeSnapshotId = id;

      const evictedCount = await this.enforceRetention(index, config.maxSnapshots);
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
      const scanned = await scanWorkspace(this.workspaceDir, config);

      const activeSummary =
        index.snapshots.find((s) => s.id === index.activeSnapshotId) ??
        index.snapshots[index.snapshots.length - 1] ??
        null;

      const activeManifest = activeSummary ? await this.loadManifest(activeSummary.id) : null;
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
        snapshots: [...index.snapshots].reverse(),
      };
    });
  }

  async restore(snapshotId: string, options?: RewindOptions): Promise<RewindResult> {
    return this.withLock(async () => {
      const config = await loadProjectConfig(this.storageDir, this.initialConfig);
      const index = await this.loadIndex();

      const targetSummary = index.snapshots.find((s) => s.id === snapshotId);
      if (!targetSummary) {
        throw new Error(`Snapshot no encontrado: ${snapshotId}`);
      }
      const targetManifest = await this.loadManifest(snapshotId);
      if (!targetManifest) {
        throw new Error(`El manifiesto del snapshot #${targetSummary.seq} no está disponible.`);
      }

      // Scan current live workspace to detect differences and optionally save a safety backup
      const pendingBlobs = new Map<string, Buffer>();
      const live = await scanWorkspace(this.workspaceDir, config, {
        onFileContent: (entry, content) => {
          if (!this.objectStore.hasBlob(entry.hash) && !pendingBlobs.has(entry.hash)) {
            pendingBlobs.set(entry.hash, content);
          }
        },
      });

      let safetySnapshot: SnapshotSummary | null = null;
      const latest = index.snapshots[index.snapshots.length - 1] ?? null;
      const alreadySavedInTimeline = index.snapshots.some((s) => s.treeHash === live.treeHash);

      if (
        config.saveBeforeRewind &&
        !options?.skipSafetySnapshot &&
        live.treeHash !== targetManifest.treeHash &&
        !alreadySavedInTimeline
      ) {
        for (const [hash, content] of pendingBlobs) {
          await this.objectStore.putBlob(content, hash);
        }
        const latestManifest = latest ? await this.loadManifest(latest.id) : null;
        const diffFromPrevious = latestManifest
          ? compareFileTrees(latestManifest.files, live.files)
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
          treeHash: live.treeHash,
          fileCount: live.fileCount,
          totalBytes: live.totalBytes,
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

      // 1. Restore/create every file from the target snapshot
      for (const [relPath, targetEntry] of Object.entries(targetManifest.files)) {
        const liveEntry = live.files[relPath];
        if (liveEntry && liveEntry.hash === targetEntry.hash) {
          if (liveEntry.mode !== targetEntry.mode) {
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
        await mkdir(path.dirname(absPath), { recursive: true });
        await writeFile(absPath, content);
        await chmod(absPath, targetEntry.mode).catch(() => {});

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
      for (const relPath of Object.keys(live.files)) {
        if (targetManifest.files[relPath]) continue;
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

      index.activeSnapshotId = targetSummary.id;
      await this.enforceRetention(index, config.maxSnapshots);
      await this.saveIndex(index);

      changedFiles.sort((a, b) => a.path.localeCompare(b.path));

      return {
        targetSnapshot: targetSummary,
        safetySnapshot,
        restoredCount,
        createdCount,
        deletedCount,
        unchangedCount,
        changedFiles,
      };
    });
  }

  async undo(): Promise<RewindResult> {
    const status = await this.getStatus();
    if (status.snapshots.length === 0) {
      throw new Error("Todavía no hay snapshots guardados para rebobinar.");
    }

    // status.snapshots is newest-first
    const activeIdx = status.activeSnapshotId
      ? status.snapshots.findIndex((s) => s.id === status.activeSnapshotId)
      : 0;

    // If live workspace has unsaved edits relative to the active snapshot, restore the active snapshot first
    if (status.liveDirty && activeIdx >= 0 && status.snapshots[activeIdx]) {
      return this.restore(status.snapshots[activeIdx]!.id);
    }

    // Otherwise step back to the immediately older snapshot
    const prevIdx = activeIdx >= 0 ? activeIdx + 1 : 1;
    const previous = status.snapshots[prevIdx];
    if (!previous) {
      throw new Error("Ya estás en el snapshot más antiguo disponible.");
    }
    return this.restore(previous.id);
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

      const live = await scanWorkspace(this.workspaceDir, config);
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
    const resolved = path.resolve(this.workspaceDir, ...relPosix.split("/"));
    const relative = path.relative(this.workspaceDir, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Ruta fuera del workspace bloqueada por seguridad: ${relPosix}`);
    }
    return resolved;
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
