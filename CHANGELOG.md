# Changelog

All notable changes to `timer-travel` are documented in this file.

## [0.4.1] - 2026-12-17

### Fixed and Improved
- Hardened lock heartbeat renewal (`renewLease`) to update the verified lockfile descriptor in place (`O_RDWR | O_NOFOLLOW`), closing the TOCTOU window on lock reclamation.
- Cached pre-flight verified blobs (bounded to 64 MB) during `restore` to avoid double decompression and double SHA-256 hashing.
- Deduplicated atomic file writing (`atomicWriteFile`), workspace containment helpers, and `validateConfigPatch` into `src/core/`, fixing unhandled `fsync` errors (`EINVAL`/`ENOTSUP`/`EROFS`) in the installer and enforcing strict validation in `timer_travel_config`.
- Loaded MCP `SERVER_VERSION` dynamically from `package.json` and added automated version-sync test coverage across `package.json`, `.claude-plugin/plugin.json`, and MCP `initialize`.
- Updated SHA-pinned GitHub Actions (`actions/checkout` v7.0.1, `actions/setup-node` v7.2.0), updated `README.md`, and added `CHANGELOG.md` and `SECURITY.md`.

## [0.4.0] - 2026-12-14

### Security and Integrity
- Hardened core scanner against catastrophic ReDoS patterns, symlinked `.gitignore` files, and prototype-polluting filenames (`constructor`, `toString`, `__proto__`).
- Enforced SHA-256 verification and decompression size caps (anti-gzip-bomb) in `ObjectStore`, plus `0o700`/`0o600` permissions on storage artifacts.
- Hardened workspace restore with atomic sibling temp files (`O_NOFOLLOW`), hardlink breaking, SUID bit masking, delete-before-create ordering for case-insensitive filesystems, and fail-safe GC on unreadable manifests.
- Added lease heartbeat and token verification to cross-process file locks.
- Enforced workspace containment (`TIMER_TRAVEL_ALLOWED_ROOTS`), strict framing/size limits, and secret redaction across the MCP server and universal hook runner.
- Hardened installer shell quoting, TOML/JSONC handling, automatic `.timer-travel.bak` backups, and `--project` scope isolation.
- Hardened CLI and OpenCode adapters with strict numeric parsing, ANSI escape sanitization, non-TTY `--yes` confirmation for `clear`, and typed `SnapshotEngineError` handling.

## [0.3.0] - 2026-12-11

### Added and Fixed
- Added cross-process file locking with stale PID recovery, pre-flight blob integrity checks, and symlink escape protection.
- Added multi-hunk LCS diff engine and stat-cache reuse.
- Added multi-OS CI matrix (Ubuntu, macOS, Windows on Node 20 and 22) and English README.

## [0.2.0] - 2026-12-11

### Added
- Initial multi-harness release supporting OpenCode v2, Claude Code, OpenAI Codex CLI, Gemini CLI, Cursor, standalone CLI, and stdio MCP server.
