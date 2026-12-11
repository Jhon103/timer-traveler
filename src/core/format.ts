import type { DiffCounts } from "./types.js";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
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
  const d = new Date(timestampMs);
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
      return trigger.toUpperCase();
  }
}
