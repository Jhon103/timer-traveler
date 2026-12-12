export {
  DEFAULT_CONFIG,
  MAX_DISK_MB,
  MAX_FILE_SIZE_MB,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SNAPSHOT_PRESETS,
  VALID_COMPRESSION_MODES,
  canonicalizeWorkspaceDir,
  ensurePrivateDir,
  loadProjectConfig,
  resolveProjectStorageDir,
  resolveStorageRoot,
  sanitizeConfig,
  saveProjectConfig,
  type ConfigPreset,
} from "./config.js";
export { buildDetailedDiff, compareFileTrees, isBinaryBuffer } from "./diff.js";
export {
  SnapshotEngine,
  type QuickTimelineCounts,
  type SnapshotEngineOptions,
} from "./engine.js";
export {
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
} from "./format.js";
export { withFileLock, type FileLockOptions } from "./lock.js";
export { ObjectStore, SUPPORTS_ZSTD, type BlobVerificationResult } from "./object-store.js";
export {
  DEFAULT_IGNORE_NAMES,
  computeTreeHash,
  isSensitiveFile,
  normalizeFileMode,
  scanWorkspace,
  type ScanOptions,
  type ScannedWorkspace,
} from "./scanner.js";
export { extractPromptPreview, isMutatingTool, summarizeToolTarget } from "./tools.js";
export type {
  BlobCodec,
  CaptureOptions,
  CaptureResult,
  CompressionMode,
  DiffCounts,
  DoctorIssue,
  DoctorReport,
  FileDiffDetail,
  FileEntry,
  OptimizeResult,
  RewindFileAction,
  RewindOptions,
  RewindResult,
  SnapshotDiffReport,
  SnapshotManifest,
  SnapshotSummary,
  SnapshotTrigger,
  StorageStats,
  TimelineStatus,
  TimerTravelConfig,
  TimerTravelConfigPatch,
} from "./types.js";
