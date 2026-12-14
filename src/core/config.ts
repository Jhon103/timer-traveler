import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SnapshotEngineError } from "./errors.js";
import type { TimerTravelConfig, TimerTravelConfigPatch } from "./types.js";

export const MIN_SNAPSHOTS = 2;
export const MAX_SNAPSHOTS = 500;
export const MIN_FILE_SIZE_MB = 0.1;
export const MAX_FILE_SIZE_MB = 200;
export const MAX_IGNORE_PATTERNS = 100;
export const MAX_IGNORE_PATTERN_LENGTH = 256;

export const DEFAULT_CONFIG: TimerTravelConfig = {
  maxSnapshots: 20,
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
    return path.resolve(xdgData, "timer-travel");
  }
  return path.join(os.homedir(), ".timer-travel");
}

export function canonicalizeWorkspaceDir(workspaceDir: string): string {
  const resolved = path.resolve(workspaceDir);
  try {
    if (existsSync(resolved)) {
      if (typeof realpathSync.native === "function") {
        return realpathSync.native(resolved);
      }
      return realpathSync(resolved);
    }
  } catch {
    try {
      return realpathSync(resolved);
    } catch {
      // Fall back to resolved path when realpath fails
    }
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
  input: TimerTravelConfigPatch | null | undefined,
  base: TimerTravelConfig = DEFAULT_CONFIG,
): TimerTravelConfig {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      ...base,
      ignore: [...base.ignore],
    };
  }

  const rawMax =
    typeof input.maxSnapshots === "number" && Number.isFinite(input.maxSnapshots)
      ? Math.round(input.maxSnapshots)
      : base.maxSnapshots;
  const maxSnapshots = Math.min(MAX_SNAPSHOTS, Math.max(MIN_SNAPSHOTS, rawMax));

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
            .filter((item) => item.length > 0 && item.length <= MAX_IGNORE_PATTERN_LENGTH),
        ),
      ).slice(0, MAX_IGNORE_PATTERNS)
    : [...base.ignore];

  return {
    maxSnapshots,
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithWindowsRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = process.platform === "win32" ? 6 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        attempt + 1 < maxAttempts &&
        (code === "EPERM" || code === "EBUSY" || code === "EACCES")
      ) {
        await sleep(15 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

export async function atomicWriteFile(
  filePath: string,
  data: string | Buffer,
  options?: { readonly mode?: number },
): Promise<void> {
  const mode = options?.mode ?? 0o600;
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await open(tmpPath, "wx", mode);
    try {
      if (typeof data === "string") {
        await handle.writeFile(data, "utf8");
      } else {
        await handle.writeFile(data);
      }
      try {
        await handle.sync();
      } catch (syncErr) {
        const syncCode = (syncErr as NodeJS.ErrnoException)?.code;
        if (syncCode !== "EINVAL" && syncCode !== "ENOTSUP" && syncCode !== "EROFS") {
          throw syncErr;
        }
      }
    } finally {
      await handle.close();
    }
    await renameWithWindowsRetry(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function atomicWriteJson(
  filePath: string,
  data: unknown,
  options?: { readonly pretty?: boolean; readonly mode?: number },
): Promise<void> {
  const pretty = options?.pretty ?? true;
  const serialized = pretty ? JSON.stringify(data, null, 2) + "\n" : JSON.stringify(data);
  await atomicWriteFile(filePath, serialized, { mode: options?.mode ?? 0o600 });
}

export async function loadProjectConfig(
  projectStorageDir: string,
  initialOverrides?: TimerTravelConfigPatch,
): Promise<TimerTravelConfig> {
  const defaults = initialOverrides
    ? sanitizeConfig(initialOverrides, DEFAULT_CONFIG)
    : DEFAULT_CONFIG;
  const configPath = path.join(projectStorageDir, "config.json");
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return defaults;
    }
    throw new SnapshotEngineError(
      "IO_ERROR",
      `No se pudo leer la configuración del proyecto (${configPath}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SnapshotEngineError(
      "CORRUPT_STORE",
      `Archivo de configuración corrupto (${configPath}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SnapshotEngineError(
      "CORRUPT_STORE",
      `Archivo de configuración inválido (${configPath}): se esperaba un objeto JSON.`,
    );
  }

  return sanitizeConfig(parsed as TimerTravelConfigPatch, defaults);
}

export async function saveProjectConfig(
  projectStorageDir: string,
  config: TimerTravelConfig,
): Promise<void> {
  const configPath = path.join(projectStorageDir, "config.json");
  await atomicWriteJson(configPath, config, { pretty: true, mode: 0o600 });
}
