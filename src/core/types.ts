export type SnapshotTrigger =
  | "initial"
  | "auto-tool"
  | "auto-prompt"
  | "auto-rewind-safety"
  | "manual";

export type CompressionMode = "auto" | "brotli" | "zstd" | "gzip" | "none";

export type BlobCodec = "br" | "zst" | "gz" | "raw";

export interface FileEntry {
  /** POSIX-normalized path relative to workspace root */
  readonly path: string;
  /** SHA-256 hex digest of raw file bytes */
  readonly hash: string;
  /** Raw uncompressed byte size */
  readonly size: number;
  /** File permission bits (e.g. 0o644, 0o755; normalized on Windows) */
  readonly mode: number;
  /** Last modified timestamp in ms for fast stat-cache reuse (excluded from treeHash) */
  readonly mtimeMs?: number;
}

export interface DiffCounts {
  readonly added: number;
  readonly modified: number;
  readonly deleted: number;
  readonly total: number;
  /** Up to a capped sample of changed file paths for compact UI summaries */
  readonly sampleFiles: readonly string[];
}

export interface SnapshotSummary {
  readonly id: string;
  readonly seq: number;
  readonly label: string;
  readonly trigger: SnapshotTrigger;
  readonly action?: string;
  readonly createdAt: number;
  readonly treeHash: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  /** When true, snapshot is protected from automatic eviction by maxSnapshots / maxDiskMB */
  readonly pinned?: boolean;
  readonly skippedLargeFiles?: number;
  readonly skippedSensitiveFiles?: number;
  readonly diffFromPrevious: DiffCounts;
}

export interface SnapshotManifest extends SnapshotSummary {
  readonly files: Readonly<Record<string, FileEntry>>;
}

export interface TimerTravelConfig {
  /** Maximum number of snapshots retained for this workspace (2..500) */
  readonly maxSnapshots: number;
  /** Optional disk storage budget in MB (0 = unlimited, otherwise 1..10000) */
  readonly maxDiskMB: number;
  /** Compression strategy for stored file blobs */
  readonly compression: CompressionMode;
  /** Automatically exclude sensitive files (.env, private keys, credentials) from snapshots */
  readonly excludeSensitiveFiles: boolean;
  /** Automatically capture snapshots before modifying actions */
  readonly autoCapture: boolean;
  /** Automatically capture a snapshot before each user prompt */
  readonly captureBeforePrompt: boolean;
  /** Automatically save a safety snapshot of live edits before rewinding */
  readonly saveBeforeRewind: boolean;
  /** Skip individual files larger than this limit (in MB) */
  readonly maxFileSizeMB: number;
  /** Respect workspace .gitignore files when scanning */
  readonly respectGitignore: boolean;
  /** Additional ignore patterns (directory names or simple globs) */
  readonly ignore: readonly string[];
}

export type TimerTravelConfigPatch = Partial<TimerTravelConfig>;

export interface StorageStats {
  readonly snapshotCount: number;
  readonly maxSnapshots: number;
  readonly blobCount: number;
  readonly diskBytes: number;
  readonly logicalBytes: number;
  readonly storageDir: string;
}

export interface TimelineStatus {
  readonly workspaceDir: string;
  readonly config: TimerTravelConfig;
  readonly stats: StorageStats;
  readonly activeSnapshotId: string | null;
  readonly activeSnapshotSeq: number | null;
  readonly liveDirty: boolean;
  readonly liveTreeHash: string;
  readonly liveChanges: DiffCounts;
  readonly skippedLargeFiles: number;
  readonly skippedSensitiveFiles: number;
  /** Ordered newest-first for timeline display */
  readonly snapshots: readonly SnapshotSummary[];
}

export interface CaptureOptions {
  readonly label: string;
  readonly trigger: SnapshotTrigger;
  readonly action?: string;
  /** Save even if workspace treeHash matches latest snapshot */
  readonly force?: boolean;
  /** Mark this snapshot as pinned immediately */
  readonly pinned?: boolean;
}

export interface CaptureResult {
  readonly created: boolean;
  readonly skippedReason?: "unchanged" | "disabled";
  readonly snapshot: SnapshotSummary | null;
  readonly evictedCount: number;
}

export interface RewindOptions {
  readonly skipSafetySnapshot?: boolean;
  /** Optional subset of POSIX relative paths to restore selectively without touching other files */
  readonly files?: readonly string[];
}

export interface RewindFileAction {
  readonly path: string;
  readonly action: "restored" | "created" | "deleted";
}

export interface RewindResult {
  readonly targetSnapshot: SnapshotSummary;
  readonly safetySnapshot: SnapshotSummary | null;
  readonly partial: boolean;
  readonly restoredCount: number;
  readonly createdCount: number;
  readonly deletedCount: number;
  readonly unchangedCount: number;
  readonly changedFiles: readonly RewindFileAction[];
}

export interface FileDiffDetail {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted";
  readonly sizeBefore?: number;
  readonly sizeAfter?: number;
  readonly isBinary: boolean;
  readonly preview: string;
}

export interface SnapshotDiffReport {
  readonly baseLabel: string;
  readonly targetLabel: string;
  readonly counts: DiffCounts;
  readonly files: readonly FileDiffDetail[];
}

export interface OptimizeResult {
  readonly compression: CompressionMode;
  readonly blobsProcessed: number;
  readonly blobsRecompressed: number;
  readonly orphansRemoved: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly bytesSaved: number;
}

export interface DoctorIssue {
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
}

export interface DoctorReport {
  readonly healthy: boolean;
  readonly recoveredFromBackup: boolean;
  readonly snapshotsChecked: number;
  readonly blobsVerified: number;
  readonly missingBlobs: number;
  readonly corruptBlobs: number;
  readonly orphanedBlobs: number;
  readonly repairedItems: number;
  readonly issues: readonly DoctorIssue[];
}
