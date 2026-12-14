import type { DiffCounts } from "./types.js";

// Strip ANSI CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC sequences, 8-bit C1 CSI, and lone ESC
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*(?:\x1b\\|$)|[@-Z\\-_])|\x9b[0-?]*[ -/]*[@-~]|\x1b/g;

// Strip C0 and C1 control characters except \t (0x09) and \n (0x0a)
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/**
 * Removes ANSI terminal escape sequences and unsafe control characters while
 * preserving tabs and newlines, and normalizing CR/CRLF line endings.
 */
export function sanitizeTerminalText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_CHARS_RE, "");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)) {
    return "desconocido";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 5) return "ahora mismo";
  if (diffSec < 60) return `hace ${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `hace ${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `hace ${diffHr}h`;
  const diffDays = Math.floor(diffHr / 24);
  return `hace ${diffDays}d`;
}

export function formatClockTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) return "--:--:--";
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatDiffBadge(counts: DiffCounts): string {
  if (counts.total === 0) return "sin cambios";
  const parts: string[] = [];
  if (counts.added > 0) parts.push(`+${counts.added}`);
  if (counts.modified > 0) parts.push(`~${counts.modified}`);
  if (counts.deleted > 0) parts.push(`-${counts.deleted}`);
  return parts.join(" ");
}

export function formatTriggerBadge(trigger: string): string {
  switch (trigger) {
    case "initial":
      return "BASE";
    case "auto-tool":
      return "AUTO";
    case "auto-prompt":
      return "PROMPT";
    case "auto-rewind-safety":
      return "BACKUP";
    case "manual":
      return "MANUAL";
    default:
      return sanitizeTerminalText(trigger).toUpperCase();
  }
}
