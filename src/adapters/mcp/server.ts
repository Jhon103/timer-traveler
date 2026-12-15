#!/usr/bin/env node
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  MAX_FILE_SIZE_MB,
  MAX_IGNORE_PATTERNS,
  MAX_IGNORE_PATTERN_LENGTH,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SnapshotEngine,
  SnapshotEngineError,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
  redactSensitiveText,
  sanitizeTerminalText,
  type TimerTravelConfigPatch,
} from "../../core/index.js";

const SERVER_NAME = "timer-travel";
const SERVER_VERSION = "0.4.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

export const MAX_MCP_HEADER_BYTES = 16 * 1024;
export const MAX_MCP_MESSAGE_BYTES = 8 * 1024 * 1024;
const MAX_PENDING_REQUESTS = 64;
const MAX_LABEL_LENGTH = 200;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_DIFF_FILES = 20;
const MAX_DIFF_RESPONSE_BYTES = 64 * 1024;

interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const WORKSPACE_PROP = {
  workspace: {
    type: "string",
    description:
      "Optional absolute path to the project directory (must stay within the allowed workspace root). Defaults to the current working directory.",
  },
};

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "timer_travel_list",
    description:
      "Show Timer Travel workspace configuration and paginated saved snapshots without scanning the full workspace.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        limit: {
          type: "number",
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: `Maximum number of snapshots to return (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}).`,
        },
        offset: {
          type: "number",
          minimum: 0,
          description: "Number of most-recent snapshots to skip for pagination (default 0).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_snapshot",
    description:
      "Capture a manual Timer Travel snapshot checkpoint of the current workspace without modifying Git.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        label: {
          type: "string",
          maxLength: MAX_LABEL_LENGTH,
          description: "Short human-readable note identifying this checkpoint.",
        },
        force: {
          type: "boolean",
          description: "Save even if the workspace matches the latest snapshot (default true).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_diff",
    description:
      "Inspect file-by-file differences between a saved snapshot (#N or snapshot ID) and the current live workspace before rewinding.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        snapshot: {
          type: "string",
          description: "Snapshot sequence number (e.g. '2' or '#2') or snapshot ID.",
        },
      },
      required: ["snapshot"],
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_restore",
    description:
      "Rewind or travel the workspace to a saved snapshot (#N or snapshot ID). Automatically saves a safety backup of live edits first without touching Git.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        snapshot: {
          type: "string",
          description: "Snapshot sequence number (e.g. '2' or '#2') or snapshot ID.",
        },
        skipSafetySnapshot: {
          type: "boolean",
          description: "Skip saving an automatic backup of live edits before rewinding.",
        },
      },
      required: ["snapshot"],
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_undo",
    description:
      "Quickly rewind one step to the previous Timer Travel snapshot (or undo unsaved live edits back to the active snapshot).",
    inputSchema: {
      type: "object",
      properties: { ...WORKSPACE_PROP },
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_config",
    description:
      "View or update Timer Travel settings for this project, including maxSnapshots (2-500), autoCapture, captureBeforePrompt, saveBeforeRewind, maxFileSizeMB, respectGitignore, and ignore patterns.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        maxSnapshots: {
          type: "number",
          minimum: MIN_SNAPSHOTS,
          maximum: MAX_SNAPSHOTS,
          description: `Maximum number of snapshots to retain (${MIN_SNAPSHOTS}-${MAX_SNAPSHOTS}).`,
        },
        autoCapture: {
          type: "boolean",
          description: "Enable or pause automatic snapshots before modifying actions.",
        },
        captureBeforePrompt: {
          type: "boolean",
          description: "Capture a snapshot right before processing each user prompt.",
        },
        saveBeforeRewind: {
          type: "boolean",
          description: "Automatically save a safety backup of live edits before rewinding.",
        },
        maxFileSizeMB: {
          type: "number",
          minimum: MIN_FILE_SIZE_MB,
          maximum: MAX_FILE_SIZE_MB,
          description: `Skip individual files larger than this size (${MIN_FILE_SIZE_MB}-${MAX_FILE_SIZE_MB} MB).`,
        },
        respectGitignore: {
          type: "boolean",
          description: "Respect workspace .gitignore files when scanning.",
        },
        ignore: {
          type: "array",
          maxItems: MAX_IGNORE_PATTERNS,
          items: { type: "string", maxLength: MAX_IGNORE_PATTERN_LENGTH },
          description: "Additional ignore patterns (e.g. ['*.log', 'tmp/']).",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_delete",
    description: "Delete a single snapshot from Timer Travel history without modifying workspace files.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        snapshot: {
          type: "string",
          description: "Snapshot sequence number (e.g. '2' or '#2') or snapshot ID.",
        },
      },
      required: ["snapshot"],
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_clear",
    description:
      "Clear all saved Timer Travel snapshots for this project to free disk space without modifying workspace files or Git.",
    inputSchema: {
      type: "object",
      properties: { ...WORKSPACE_PROP },
      additionalProperties: false,
    },
  },
];

const MCP_PROMPTS = [
  {
    name: "timer-travel",
    description:
      "Open the interactive Timer Travel timeline showing the current version and saved snapshots to inspect or rewind.",
    arguments: [],
  },
  {
    name: "timer-travel-undo",
    description: "Inspect changes since the previous snapshot and rewind if confirmed.",
    arguments: [],
  },
  {
    name: "timer-travel-config",
    description: "Review and configure Timer Travel maxSnapshots limit and automation preferences.",
    arguments: [],
  },
] as const;

function canonicalizeExistingDir(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0")) return null;
  try {
    const resolved = path.resolve(rawPath);
    const info = statSync(resolved);
    if (!info.isDirectory()) return null;
    return typeof realpathSync.native === "function"
      ? realpathSync.native(resolved)
      : realpathSync(resolved);
  } catch {
    return null;
  }
}

function isFilesystemRoot(canonicalPath: string): boolean {
  return path.parse(canonicalPath).root === canonicalPath;
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isSamePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function isSameOrSubdir(parent: string, child: string): boolean {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function getExplicitAllowedRoots(): string[] {
  const raw = process.env.TIMER_TRAVEL_ALLOWED_ROOTS;
  if (!raw) return [];
  const roots: string[] = [];
  for (const part of raw.split(path.delimiter)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const canonical = canonicalizeExistingDir(trimmed);
    if (canonical && !isFilesystemRoot(canonical)) {
      roots.push(canonical);
    }
  }
  return roots;
}

function resolveAllowedWorkspace(
  args?: Record<string, unknown>,
  defaultWorkspace?: string,
): string {
  const rawDefault = defaultWorkspace || process.env.TIMER_TRAVEL_CWD || process.cwd();
  const canonicalDefault = canonicalizeExistingDir(rawDefault);
  if (!canonicalDefault) {
    throw new Error(`El directorio base de workspace no existe o no es un directorio válido: ${rawDefault}`);
  }
  if (isFilesystemRoot(canonicalDefault)) {
    throw new Error("No se permite usar la raíz del sistema de archivos como workspace.");
  }

  const explicitRoots = getExplicitAllowedRoots();
  const allowedRoots = [canonicalDefault, ...explicitRoots];

  const hasWorkspaceArg = args !== undefined && Object.hasOwn(args, "workspace") && args.workspace !== undefined;
  if (!hasWorkspaceArg) {
    return canonicalDefault;
  }

  if (typeof args.workspace !== "string") {
    throw new Error("El parámetro 'workspace' debe ser una cadena de texto.");
  }

  const trimmed = args.workspace.trim();
  if (!trimmed) {
    return canonicalDefault;
  }
  if (trimmed.includes("\0")) {
    throw new Error("Ruta de workspace inválida.");
  }

  const candidate = path.resolve(canonicalDefault, trimmed);
  const canonicalTarget = canonicalizeExistingDir(candidate);
  if (!canonicalTarget) {
    throw new Error(`El workspace solicitado no existe o no es un directorio válido: ${trimmed}`);
  }
  if (isFilesystemRoot(canonicalTarget)) {
    throw new Error("Acceso denegado: no se permite usar la raíz del sistema de archivos como workspace.");
  }

  const homeCanonical = canonicalizeExistingDir(os.homedir());
  if (
    homeCanonical &&
    isSamePath(canonicalTarget, homeCanonical) &&
    !isSamePath(canonicalDefault, homeCanonical) &&
    !explicitRoots.some((root) => isSamePath(root, homeCanonical))
  ) {
    throw new Error("Acceso denegado: no se permite usar el directorio HOME directamente como workspace.");
  }

  const isAllowed = allowedRoots.some((root) => isSameOrSubdir(root, canonicalTarget));
  if (!isAllowed) {
    throw new Error(
      `Acceso denegado: el workspace "${trimmed}" está fuera de los directorios permitidos.`,
    );
  }

  return canonicalTarget;
}

function getEngine(args?: Record<string, unknown>, defaultWorkspace?: string): SnapshotEngine {
  const workspace = resolveAllowedWorkspace(args, defaultWorkspace);
  return new SnapshotEngine({ workspaceDir: workspace });
}

function clampPaginationNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function formatDiffBounded(
  baseLabel: string,
  targetLabel: string,
  counts: { readonly added: number; readonly modified: number; readonly deleted: number; readonly total: number },
  files: ReadonlyArray<{ readonly status: string; readonly path: string; readonly preview?: string }>,
): string {
  const safeBase = sanitizeTerminalText(baseLabel);
  const safeTarget = sanitizeTerminalText(targetLabel);
  const header = [
    `Base:   ${safeBase}`,
    `Actual: ${safeTarget}`,
    `Resumen: ${formatDiffBadge({ ...counts, sampleFiles: [] })} (${counts.total} archivo(s))`,
    "",
  ].join("\n");

  const truncationSuffix = "\n... (diff truncado por límite de tamaño)";
  const maxBodyBytes = MAX_DIFF_RESPONSE_BYTES - Buffer.byteLength(truncationSuffix, "utf8");
  const out: string[] = [header];
  let currentBytes = Buffer.byteLength(header, "utf8");
  let byteTruncated = false;

  const displayed = files.slice(0, MAX_DIFF_FILES);
  for (const f of displayed) {
    const safePath = sanitizeTerminalText(f.path);
    const safePreview = f.preview ? sanitizeTerminalText(f.preview) : "";
    const entryLines = [`[${f.status.toUpperCase()}] ${safePath}`];
    if (safePreview) entryLines.push(safePreview);
    entryLines.push("");
    const entryText = entryLines.join("\n") + "\n";
    const entryBytes = Buffer.byteLength(entryText, "utf8");

    if (currentBytes + entryBytes > maxBodyBytes) {
      const remainingBytes = maxBodyBytes - currentBytes;
      if (remainingBytes > 64) {
        const sliced = Buffer.from(entryText, "utf8").subarray(0, remainingBytes).toString("utf8");
        out.push(sliced);
      }
      byteTruncated = true;
      break;
    }

    out.push(entryText);
    currentBytes += entryBytes;
  }

  if (!byteTruncated && counts.total > displayed.length) {
    const moreNotice = `... y ${counts.total - displayed.length} archivo(s) más.`;
    if (currentBytes + Buffer.byteLength(moreNotice, "utf8") <= maxBodyBytes) {
      out.push(moreNotice);
    } else {
      byteTruncated = true;
    }
  }

  const body = out.join("").trimEnd();
  return byteTruncated ? `${body}${truncationSuffix}` : body;
}

export async function executeMcpTool(
  name: string,
  args: Record<string, unknown> = {},
  defaultWorkspace?: string,
): Promise<{ readonly text: string; readonly isError?: boolean }> {
  try {
    const engine = getEngine(args, defaultWorkspace);

    switch (name) {
      case "timer_travel_list": {
        const limit = clampPaginationNumber(args.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
        const offset = clampPaginationNumber(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);

        const [meta, page] = await Promise.all([
          engine.getMetadataStatus(),
          engine.listSnapshots({ limit, offset }),
        ]);

        const activeSnap =
          (meta.activeSnapshotId
            ? meta.snapshots.find((s) => s.id === meta.activeSnapshotId)
            : null) ??
          meta.snapshots[0] ??
          null;

        const activeState = activeSnap
          ? `#${activeSnap.seq} ("${sanitizeTerminalText(activeSnap.label)}")`
          : "sin snapshots aún";

        const header = [
          `⏱ Timer Travel — ${sanitizeTerminalText(meta.workspaceDir)}`,
          `Capacidad: ${page.total}/${meta.config.maxSnapshots} snapshots`,
          `Auto-captura: ${meta.config.autoCapture ? "ACTIVA" : "PAUSADA"} | Respaldo antes de rebobinar: ${meta.config.saveBeforeRewind ? "ON" : "OFF"}`,
          `● VERSIÓN ACTUAL: ${activeState}`,
        ].join("\n");

        if (page.total === 0) {
          return {
            text: `${header}\n\nNo hay snapshots guardados todavía. Usa timer_travel_snapshot para guardar uno.`,
          };
        }

        if (page.snapshots.length === 0) {
          return {
            text: `${header}\n\nNo hay snapshots en este rango (offset=${offset}, total=${page.total}).`,
          };
        }

        const lines = page.snapshots.map((s) => {
          const marker = s.id === page.activeSnapshotId ? "▶" : " ";
          const safeLabel = sanitizeTerminalText(s.label);
          return `${marker} #${s.seq} [${formatTriggerBadge(s.trigger)}] ${formatClockTime(s.createdAt)} (${formatRelativeTime(s.createdAt)}) | ${safeLabel} | ${s.fileCount} archivos (${formatDiffBadge(s.diffFromPrevious)}) [id: ${s.id}]`;
        });

        const rangeStart = offset + 1;
        const rangeEnd = offset + page.snapshots.length;
        const remaining = page.total - rangeEnd;
        const footer =
          remaining > 0
            ? `\n... y ${remaining} snapshot(s) más (usa offset=${rangeEnd}, limit=${limit} para ver los siguientes).`
            : "";

        return {
          text: `${header}\n\nHistorial (mostrando ${rangeStart}-${rangeEnd} de ${page.total}, más recientes primero):\n${lines.join("\n")}${footer}`,
        };
      }

      case "timer_travel_snapshot": {
        const rawLabel =
          typeof args.label === "string" && args.label.trim()
            ? args.label.trim()
            : "Checkpoint manual";
        const label =
          redactSensitiveText(sanitizeTerminalText(rawLabel))
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, MAX_LABEL_LENGTH) || "Checkpoint manual";
        const force = typeof args.force === "boolean" ? args.force : true;
        const res = await engine.capture({
          label,
          trigger: "manual",
          action: "manual",
          force,
        });
        if (!res.snapshot) {
          return { text: `No se creó snapshot (${res.skippedReason ?? "sin cambios"}).` };
        }
        const rotated =
          res.evictedCount > 0
            ? ` (${res.evictedCount} snapshot(s) antiguos rotados por límite)`
            : "";
        return {
          text: `Snapshot #${res.snapshot.seq} guardado: "${sanitizeTerminalText(res.snapshot.label)}" (${res.snapshot.fileCount} archivos, ${formatBytes(res.snapshot.totalBytes)})${rotated}.`,
        };
      }

      case "timer_travel_diff": {
        const ref = typeof args.snapshot === "string" ? args.snapshot.trim() : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot' (ej: '#2').");
        const snap = await engine.resolveSnapshotRef(ref);
        const report = await engine.diffAgainstLive(snap.id);
        if (report.counts.total === 0) {
          return {
            text: `Sin diferencias entre ${sanitizeTerminalText(report.baseLabel)} y ${sanitizeTerminalText(report.targetLabel)}.`,
          };
        }
        return {
          text: formatDiffBounded(report.baseLabel, report.targetLabel, report.counts, report.files),
        };
      }

      case "timer_travel_restore": {
        const ref = typeof args.snapshot === "string" ? args.snapshot.trim() : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot' (ej: '#2').");
        const snap = await engine.resolveSnapshotRef(ref);
        const res = await engine.restore(snap.id, {
          skipSafetySnapshot:
            typeof args.skipSafetySnapshot === "boolean" ? args.skipSafetySnapshot : false,
        });
        const safety = res.safetySnapshot
          ? `\nRespaldo automático guardado: #${res.safetySnapshot.seq} ("${sanitizeTerminalText(res.safetySnapshot.label)}")`
          : "";
        return {
          text: `Rebobinado a #${res.targetSnapshot.seq} ("${sanitizeTerminalText(res.targetSnapshot.label)}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados, ${res.unchangedCount} sin cambios.${safety}\nGit no fue modificado.`,
        };
      }

      case "timer_travel_undo": {
        const res = await engine.undo();
        const safety = res.safetySnapshot
          ? ` (respaldo automático #${res.safetySnapshot.seq} guardado)`
          : "";
        return {
          text: `Rebobinado a #${res.targetSnapshot.seq} ("${sanitizeTerminalText(res.targetSnapshot.label)}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados${safety}.`,
        };
      }

      case "timer_travel_config": {
        const sanitizedIgnore = Array.isArray(args.ignore)
          ? args.ignore
              .filter((v): v is string => typeof v === "string")
              .map((v) => v.trim().slice(0, MAX_IGNORE_PATTERN_LENGTH))
              .filter(Boolean)
              .slice(0, MAX_IGNORE_PATTERNS)
          : undefined;

        const patch: TimerTravelConfigPatch = {
          maxSnapshots:
            typeof args.maxSnapshots === "number" && Number.isFinite(args.maxSnapshots)
              ? args.maxSnapshots
              : undefined,
          autoCapture: typeof args.autoCapture === "boolean" ? args.autoCapture : undefined,
          captureBeforePrompt:
            typeof args.captureBeforePrompt === "boolean" ? args.captureBeforePrompt : undefined,
          saveBeforeRewind:
            typeof args.saveBeforeRewind === "boolean" ? args.saveBeforeRewind : undefined,
          maxFileSizeMB:
            typeof args.maxFileSizeMB === "number" && Number.isFinite(args.maxFileSizeMB)
              ? args.maxFileSizeMB
              : undefined,
          respectGitignore:
            typeof args.respectGitignore === "boolean" ? args.respectGitignore : undefined,
          ignore: sanitizedIgnore,
        };

        const hasChanges = Object.values(patch).some((v) => v !== undefined);
        if (hasChanges) {
          const updated = await engine.updateConfig(patch);
          const meta = await engine.getMetadataStatus();
          return {
            text: `Configuración actualizada${updated.evictedCount > 0 ? ` (${updated.evictedCount} snapshot(s) antiguos rotados)` : ""}:\n${JSON.stringify(
              {
                config: updated.config,
                stats: {
                  snapshotCount: meta.snapshots.length,
                  maxSnapshots: updated.config.maxSnapshots,
                  storageDir: meta.storageDir,
                },
              },
              null,
              2,
            )}`,
          };
        }

        const meta = await engine.getMetadataStatus();
        return {
          text: JSON.stringify(
            {
              config: meta.config,
              stats: {
                snapshotCount: meta.snapshots.length,
                maxSnapshots: meta.config.maxSnapshots,
                storageDir: meta.storageDir,
              },
            },
            null,
            2,
          ),
        };
      }

      case "timer_travel_delete": {
        const ref = typeof args.snapshot === "string" ? args.snapshot.trim() : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot'.");
        const snap = await engine.resolveSnapshotRef(ref);
        const res = await engine.deleteSnapshot(snap.id);
        return {
          text: res.deleted
            ? `Snapshot "${sanitizeTerminalText(ref)}" (#${snap.seq}) eliminado del historial de Timer Travel.`
            : `No se pudo eliminar "${sanitizeTerminalText(ref)}".`,
        };
      }

      case "timer_travel_clear": {
        const res = await engine.clearAll();
        return {
          text: `Historial vaciado (${res.clearedCount} snapshot(s) eliminados). Tus archivos y Git no fueron modificados.`,
        };
      }

      default:
        return { text: `Herramienta desconocida: ${sanitizeTerminalText(name)}`, isError: true };
    }
  } catch (err) {
    const message =
      err instanceof SnapshotEngineError || err instanceof Error ? err.message : String(err);
    return {
      text: sanitizeTerminalText(message),
      isError: true,
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidJsonRpcId(value: unknown): value is string | number | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

export async function handleMcpRequest(
  rawReq: unknown,
  defaultWorkspace?: string,
): Promise<JsonRpcResponse | null> {
  if (!isPlainObject(rawReq)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const hasId = Object.hasOwn(rawReq, "id") && rawReq.id !== undefined;
  if (hasId && !isValidJsonRpcId(rawReq.id)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: id must be string, number, or null" },
    };
  }

  const id = (hasId ? rawReq.id : null) as string | number | null;
  const method = rawReq.method;

  if (typeof method !== "string" || !method.trim()) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: method must be a non-empty string" },
    };
  }

  // JSON-RPC 2.0: Notifications have no id and MUST NOT receive a response
  if (!hasId) {
    return null;
  }

  if (rawReq.params !== undefined && !isPlainObject(rawReq.params)) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: "Invalid params: expected an object" },
    };
  }
  const params = rawReq.params;

  switch (method) {
    case "initialize": {
      const requestedVersion =
        typeof params?.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {},
            prompts: {},
          },
          serverInfo: {
            name: SERVER_NAME,
            version: SERVER_VERSION,
          },
        },
      };
    }

    case "ping":
      return { jsonrpc: "2.0", id, result: {} };

    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };

    case "tools/call": {
      const toolName = typeof params?.name === "string" ? params.name : "";
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: tool name must be a non-empty string" },
        };
      }
      const rawArguments = params?.arguments;
      if (rawArguments !== undefined && !isPlainObject(rawArguments)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: arguments must be a JSON object" },
        };
      }
      const toolArgs = rawArguments ?? {};
      const res = await executeMcpTool(toolName, toolArgs, defaultWorkspace);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: res.text }],
          ...(res.isError ? { isError: true } : {}),
        },
      };
    }

    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: MCP_PROMPTS } };

    case "prompts/get": {
      const promptName = typeof params?.name === "string" ? params.name : "";
      if (promptName === "timer-travel") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Abrir el Timeline interactivo de Timer Travel",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Llama a `timer_travel_list` y muéstrame de forma clara la versión actual y la lista numerada de snapshots disponibles. Pregúntame si quiero ver el diff de alguno, rebobinar a un número específico, guardar un checkpoint manual o cambiar el límite máximo de snapshots.",
                },
              },
            ],
          },
        };
      }
      if (promptName === "timer-travel-undo") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Rebobinar al snapshot anterior previa confirmación",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Llama a `timer_travel_list` y `timer_travel_diff` contra el snapshot anterior, muéstrame qué archivos cambiarían y pregúntame confirmación antes de llamar a `timer_travel_undo`.",
                },
              },
            ],
          },
        };
      }
      if (promptName === "timer-travel-config") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            description: "Configurar límite de snapshots y opciones de Timer Travel",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Llama a `timer_travel_config` sin argumentos para mostrar mi configuración actual y uso en disco, y pregúntame qué límite máximo de snapshots (5, 20, 50, 100 o personalizado) u opción deseo ajustar.",
                },
              },
            ],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: `Prompt desconocido: ${sanitizeTerminalText(promptName)}` },
      };
    }

    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Método no soportado: ${sanitizeTerminalText(method)}` },
      };
  }
}

export function startMcpStdioServer(defaultWorkspace?: string): void {
  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let useContentLengthFraming = false;
  let expectedBodyBytes: number | null = null;
  let discardBodyBytes = 0;
  let discardingLine = false;
  let closed = false;
  let pendingCount = 0;
  let stdinPaused = false;
  let processing: Promise<void> = Promise.resolve();

  function coalesce(): Buffer {
    if (chunks.length === 0) return Buffer.alloc(0);
    if (chunks.length === 1) return chunks[0]!;
    const merged = Buffer.concat(chunks, totalBytes);
    chunks = [merged];
    return merged;
  }

  function setRemaining(tail: Buffer): void {
    if (tail.length === 0) {
      chunks = [];
      totalBytes = 0;
    } else {
      // Copy remaining tail into a fresh Buffer so large slabs are never pinned
      const copy = Buffer.from(tail);
      chunks = [copy];
      totalBytes = copy.length;
    }
  }

  function writeMessage(msg: JsonRpcResponse): void {
    if (closed || process.stdout.destroyed || !process.stdout.writable) return;
    const json = JSON.stringify(msg);
    try {
      if (useContentLengthFraming) {
        const byteLen = Buffer.byteLength(json, "utf8");
        process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
      } else {
        process.stdout.write(`${json}\n`);
      }
    } catch {
      closed = true;
      process.stdin.pause();
    }
  }

  async function processJsonLine(text: string): Promise<void> {
    if (closed) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    try {
      const response = await handleMcpRequest(parsed, defaultWorkspace);
      if (response) {
        writeMessage(response);
      }
    } catch (err) {
      const id =
        isPlainObject(parsed) && Object.hasOwn(parsed, "id") && isValidJsonRpcId(parsed.id)
          ? parsed.id
          : null;
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : "Internal error",
        },
      });
    }
  }

  function enqueueResponse(msg: JsonRpcResponse): void {
    processing = processing
      .then(() => {
        writeMessage(msg);
      })
      .catch(() => {});
  }

  function enqueueMessage(body: string): void {
    pendingCount++;
    if (pendingCount >= MAX_PENDING_REQUESTS && !stdinPaused) {
      stdinPaused = true;
      process.stdin.pause();
    }
    processing = processing
      .then(() => processJsonLine(body))
      .catch(() => {})
      .finally(() => {
        pendingCount = Math.max(0, pendingCount - 1);
        if (stdinPaused && pendingCount < MAX_PENDING_REQUESTS / 2 && !closed) {
          stdinPaused = false;
          process.stdin.resume();
        }
      });
  }

  function drainBuffer(): void {
    if (totalBytes === 0) return;
    const buf = coalesce();
    let cursor = 0;

    while (cursor < buf.length && !closed) {
      // 1. Waiting for exact Content-Length body bytes
      if (expectedBodyBytes !== null) {
        const avail = buf.length - cursor;
        if (avail < expectedBodyBytes) {
          break;
        }
        const body = buf.subarray(cursor, cursor + expectedBodyBytes).toString("utf8");
        cursor += expectedBodyBytes;
        expectedBodyBytes = null;
        enqueueMessage(body);
        continue;
      }

      // 2. Skip leading CR / LF between messages
      while (cursor < buf.length && (buf[cursor] === 0x0d || buf[cursor] === 0x0a)) {
        cursor++;
      }
      if (cursor >= buf.length) break;

      // 3. Check for newline boundary
      const nlIdx = buf.indexOf(0x0a, cursor);
      if (nlIdx === -1) {
        const partialLen = buf.length - cursor;
        const preview = buf.subarray(cursor, Math.min(buf.length, cursor + 32)).toString("ascii");
        const looksLikeHeader =
          useContentLengthFraming || /^(?:content-length|content-type)\s*:/i.test(preview);
        if (looksLikeHeader && partialLen > MAX_MCP_HEADER_BYTES) {
          enqueueResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Header too large" },
          });
          cursor = buf.length;
          discardingLine = true;
          break;
        }
        if (partialLen > MAX_MCP_MESSAGE_BYTES) {
          enqueueResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Message exceeds maximum allowed size" },
          });
          cursor = buf.length;
          discardingLine = true;
          break;
        }
        break;
      }

      const firstLine = buf.subarray(cursor, nlIdx).toString("ascii").trim();
      const isHeaderFrame =
        /^(?:content-length|content-type)\s*:/i.test(firstLine) ||
        (useContentLengthFraming && /^[A-Za-z][A-Za-z0-9-]*\s*:/.test(firstLine));

      if (isHeaderFrame) {
        useContentLengthFraming = true;

        const crlfEnd = buf.indexOf("\r\n\r\n", cursor);
        const lfEnd = buf.indexOf("\n\n", cursor);
        let headerEnd = -1;
        let sepLen = 0;
        if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd <= lfEnd)) {
          headerEnd = crlfEnd;
          sepLen = 4;
        } else if (lfEnd !== -1) {
          headerEnd = lfEnd;
          sepLen = 2;
        }

        if (headerEnd === -1) {
          if (buf.length - cursor > MAX_MCP_HEADER_BYTES) {
            enqueueResponse({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32600, message: "Header too large" },
            });
            cursor = buf.length;
            discardingLine = true;
            break;
          }
          break;
        }

        if (headerEnd - cursor > MAX_MCP_HEADER_BYTES) {
          enqueueResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Header too large" },
          });
          cursor = headerEnd + sepLen;
          continue;
        }

        const headerBlock = buf.subarray(cursor, headerEnd).toString("ascii");
        cursor = headerEnd + sepLen;

        let contentLength: number | null = null;
        let invalidContentLength = false;
        for (const rawHeaderLine of headerBlock.split(/\r?\n/)) {
          const match = /^content-length\s*:\s*(.*)$/i.exec(rawHeaderLine.trim());
          if (match) {
            const valStr = match[1]!.trim();
            if (!/^\d+$/.test(valStr)) {
              invalidContentLength = true;
              break;
            }
            const parsedLen = Number(valStr);
            if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
              invalidContentLength = true;
              break;
            }
            contentLength = parsedLen;
            break;
          }
        }

        if (invalidContentLength || contentLength === null) {
          enqueueResponse({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32600, message: "Invalid Content-Length header" },
          });
          continue;
        }

        if (contentLength > MAX_MCP_MESSAGE_BYTES) {
          enqueueResponse({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32600,
              message: `Message size ${contentLength} exceeds limit of ${MAX_MCP_MESSAGE_BYTES} bytes`,
            },
          });
          const avail = buf.length - cursor;
          if (avail >= contentLength) {
            cursor += contentLength;
          } else {
            discardBodyBytes = contentLength - avail;
            cursor = buf.length;
          }
          continue;
        }

        if (contentLength === 0) {
          continue;
        }

        expectedBodyBytes = contentLength;
        continue;
      }

      // Standard MCP newline-delimited JSON-RPC framing
      const lineLen = nlIdx - cursor;
      if (lineLen > MAX_MCP_MESSAGE_BYTES) {
        enqueueResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Message exceeds maximum allowed size" },
        });
        cursor = nlIdx + 1;
        continue;
      }
      const line = buf.subarray(cursor, nlIdx).toString("utf8");
      cursor = nlIdx + 1;
      enqueueMessage(line);
    }

    setRemaining(buf.subarray(cursor));
  }

  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE" || err.code === "ERR_STREAM_DESTROYED") {
      closed = true;
      process.stdin.pause();
    }
  });

  process.stdin.on("error", () => {
    closed = true;
  });

  process.stdin.on("data", (chunk: Buffer | string) => {
    if (closed) return;
    let incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;

    if (discardBodyBytes > 0) {
      if (incoming.length <= discardBodyBytes) {
        discardBodyBytes -= incoming.length;
        return;
      }
      incoming = incoming.subarray(discardBodyBytes);
      discardBodyBytes = 0;
    }

    if (discardingLine) {
      const nl = incoming.indexOf(0x0a);
      if (nl === -1) return;
      discardingLine = false;
      incoming = incoming.subarray(nl + 1);
      if (incoming.length === 0) return;
    }

    chunks.push(incoming);
    totalBytes += incoming.length;

    if (expectedBodyBytes !== null && totalBytes < expectedBodyBytes) {
      return;
    }
    if (expectedBodyBytes === null && !incoming.includes(0x0a)) {
      if (useContentLengthFraming && totalBytes > MAX_MCP_HEADER_BYTES) {
        drainBuffer();
        return;
      }
      if (totalBytes > MAX_MCP_MESSAGE_BYTES) {
        enqueueResponse({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Message exceeds maximum allowed size" },
        });
        chunks = [];
        totalBytes = 0;
        discardingLine = true;
      }
      return;
    }

    drainBuffer();
  });

  process.stdin.on("end", () => {
    if (
      !closed &&
      !discardingLine &&
      discardBodyBytes === 0 &&
      expectedBodyBytes === null &&
      totalBytes > 0
    ) {
      const tail = coalesce().toString("utf8").trim();
      chunks = [];
      totalBytes = 0;
      if (tail && !/^(?:content-length|content-type)\s*:/i.test(tail)) {
        enqueueMessage(tail);
      }
    }
    void processing.finally(() => {
      closed = true;
    });
  });

  process.stdin.resume();
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    const argvPath = realpathSync(path.resolve(process.argv[1]));
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    return argvPath === modulePath;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedDirectly()) {
  startMcpStdioServer();
}
