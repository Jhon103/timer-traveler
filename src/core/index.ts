export {
  DEFAULT_CONFIG,
  MAX_FILE_SIZE_MB,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SNAPSHOT_PRESETS,
  canonicalizeWorkspaceDir,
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
export { withFileLock, type FileLockOptions } from "./lock.js";
export {
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
} from "./format.js";
export { ObjectStore } from "./object-store.js";
export {
  DEFAULT_IGNORE_NAMES,
  computeTreeHash,
  scanWorkspace,
  type ScanOptions,
  type ScannedWorkspace,
} from "./scanner.js";
export { extractPromptPreview, isMutatingTool, summarizeToolTarget } from "./tools.js";
export type {
  CaptureOptions,
  CaptureResult,
  DiffCounts,
  FileDiffDetail,
  FileEntry,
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
