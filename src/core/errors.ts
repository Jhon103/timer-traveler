export type SnapshotEngineErrorCode =
  | "NOT_FOUND"
  | "AMBIGUOUS_REF"
  | "CORRUPT_STORE"
  | "INVALID_PATH"
  | "SYMLINK_ESCAPE"
  | "LOCK_TIMEOUT"
  | "IO_ERROR";

export class SnapshotEngineError extends Error {
  readonly code: SnapshotEngineErrorCode;

  constructor(code: SnapshotEngineErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SnapshotEngineError";
    this.code = code;
  }
}
