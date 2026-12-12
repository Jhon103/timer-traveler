import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompressionMode, TimerTravelConfig, TimerTravelConfigPatch } from "./types.js";

export const MIN_SNAPSHOTS = 2;
export const MAX_SNAPSHOTS = 500;
export const MIN_FILE_SIZE_MB = 0.1;
export const MAX_FILE_SIZE_MB = 200;
export const MAX_DISK_MB = 10_000;

export const VALID_COMPRESSION_MODES: readonly CompressionMode[] = [
  "auto",
  "brotli",
  "zstd",
  "gzip",
  "none",
];

export const DEFAULT_CONFIG: TimerTravelConfig = {
  maxSnapshots: 20,
  maxDiskMB: 0,
  compression: "auto",
  excludeSensitiveFiles: true,
  autoCapture: true,
  captureBeforePrompt: true,
  saveBeforeRewind: true,
  maxFileSizeMB: 10,
  respectGitignore: true,
  ignore: [],
};

export interface ConfigPreset {
  readonly id: string;
  readonly label: string;
  readonly maxSnapshots: number;
  readonly description: string;
}

export const SNAPSHOT_PRESETS: readonly ConfigPreset[] = [
  {
    id: "light",
    label: "5 snapshots (Ligero / Bajo consumo)",
    maxSnapshots: 5,
    description: "Ideal para equipos con poco espacio o proyectos muy grandes",
  },
  {
    id: "balanced",
    label: "20 snapshots (Balanceado - Recomendado)",
    maxSnapshots: 20,
    description: "Buen equilibrio entre historial amplio y uso mínimo de memoria",
  },
  {
    id: "extended",
    label: "50 snapshots (Amplio)",
    maxSnapshots: 50,
    description: "Historial profundo para sesiones largas de refactorización",
  },
  {
    id: "deep",
    label: "100 snapshots (Extensivo)",
    maxSnapshots: 100,
    description: "Máxima granularidad con deduplicación automática de archivos",
  },
];

export function resolveStorageRoot(customRoot?: string): string {
  if (customRoot) return path.resolve(customRoot);
  if (process.env.TIMER_TRAVEL_HOME) {
    return path.resolve(process.env.TIMER_TRAVEL_HOME);
  }
  const xdgData = process.env.XDG_DATA_HOME;
  if (xdgData) {
    return path.join(xdgData, "timer-travel");
  }
  return path.join(os.homedir(), ".timer-travel");
}

export function canonicalizeWorkspaceDir(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  try {
    if (existsSync(resolved)) {
      return realpathSync(resolved);
    }
  } catch {
    // Fall back to resolved path when realpath fails
  }
  return resolved;
}

export function resolveProjectStorageDir(
  workspaceDir: string,
  customStorageRoot?: string,
): string {
  const canonical = canonicalizeWorkspaceDir(workspaceDir);
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  const baseName = path
    .basename(canonical)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const folder = baseName ? `${baseName}-${hash}` : hash;
  return path.join(resolveStorageRoot(customStorageRoot), "projects", folder);
}

export function sanitizeConfig(
  input: TimerTravelConfigPatch,
  base: TimerTravelConfig = DEFAULT_CONFIG,
): TimerTravelConfig {
  const rawMax =
    typeof input.maxSnapshots === "number" && Number.isFinite(input.maxSnapshots)
      ? Math.round(input.maxSnapshots)
      : base.maxSnapshots;
  const maxSnapshots = Math.min(MAX_SNAPSHOTS, Math.max(MIN_SNAPSHOTS, rawMax));

  const rawMaxDisk =
    typeof input.maxDiskMB === "number" && Number.isFinite(input.maxDiskMB)
      ? Math.round(input.maxDiskMB)
      : base.maxDiskMB;
  const maxDiskMB = rawMaxDisk <= 0 ? 0 : Math.min(MAX_DISK_MB, Math.max(1, rawMaxDisk));

  const compression: CompressionMode =
    typeof input.compression === "string" &&
    (VALID_COMPRESSION_MODES as readonly string[]).includes(input.compression)
      ? (input.compression as CompressionMode)
      : base.compression;

  const rawMaxSize =
    typeof input.maxFileSizeMB === "number" && Number.isFinite(input.maxFileSizeMB)
      ? input.maxFileSizeMB
      : base.maxFileSizeMB;
  const maxFileSizeMB = Math.min(
    MAX_FILE_SIZE_MB,
    Math.max(MIN_FILE_SIZE_MB, Math.round(rawMaxSize * 10) / 10),
  );

  const ignore = Array.isArray(input.ignore)
    ? Array.from(
        new Set(
          input.ignore
            .filter((item): item is string => typeof item === "string")
            .map((item) => item.trim())
            .filter(Boolean),
        ),
      )
    : base.ignore;

  return {
    maxSnapshots,
    maxDiskMB,
    compression,
    excludeSensitiveFiles:
      typeof input.excludeSensitiveFiles === "boolean"
        ? input.excludeSensitiveFiles
        : base.excludeSensitiveFiles,
    autoCapture:
      typeof input.autoCapture === "boolean" ? input.autoCapture : base.autoCapture,
    captureBeforePrompt:
      typeof input.captureBeforePrompt === "boolean"
        ? input.captureBeforePrompt
        : base.captureBeforePrompt,
    saveBeforeRewind:
      typeof input.saveBeforeRewind === "boolean"
        ? input.saveBeforeRewind
        : base.saveBeforeRewind,
    maxFileSizeMB,
    respectGitignore:
      typeof input.respectGitignore === "boolean"
        ? input.respectGitignore
        : base.respectGitignore,
    ignore,
  };
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700).catch(() => {});
  }
}

export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: { readonly keepBackup?: boolean },
): Promise<void> {
  await ensurePrivateDir(path.dirname(filePath));
  if (options?.keepBackup && existsSync(filePath)) {
    await copyFile(filePath, `${filePath}.bak`).catch(() => {});
    if (process.platform !== "win32") {
      await chmod(`${filePath}.bak`, 0o600).catch(() => {});
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(tmpPath, filePath);
  if (process.platform !== "win32") {
    await chmod(filePath, 0o600).catch(() => {});
  }
}

export async function loadProjectConfig(
  projectStorageDir: string,
  initialOverrides?: TimerTravelConfigPatch,
): Promise<TimerTravelConfig> {
  const defaults = initialOverrides
    ? sanitizeConfig(initialOverrides, DEFAULT_CONFIG)
    : DEFAULT_CONFIG;
  const configPath = path.join(projectStorageDir, "config.json");
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw) as TimerTravelConfigPatch;
    return sanitizeConfig(parsed, defaults);
  } catch {
    return defaults;
  }
}

export async function saveProjectConfig(
  projectStorageDir: string,
  config: TimerTravelConfig,
): Promise<void> {
  const configPath = path.join(projectStorageDir, "config.json");
  await atomicWriteJson(configPath, config, { keepBackup: true });
}
