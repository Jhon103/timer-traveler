#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  MAX_DISK_MB,
  MAX_FILE_SIZE_MB,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SnapshotEngine,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
  type CompressionMode,
  type TimerTravelConfigPatch,
} from "../../core/index.js";

const SERVER_NAME = "timer-travel";
const SERVER_VERSION = "0.4.0-exp.1";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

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
      "Optional absolute path to the project directory. Defaults to the current working directory.",
  },
};

export const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "timer_travel_list",
    description:
      "Show the current live workspace status (VERSION ACTUAL), all saved Timer Travel snapshots, disk usage, and maxSnapshots limit.",
    inputSchema: {
      type: "object",
      properties: { ...WORKSPACE_PROP },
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
      "Rewind or travel the workspace (or specific files) to a saved snapshot (#N or snapshot ID). Automatically saves a safety backup of live edits first without touching Git.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        snapshot: {
          type: "string",
          description: "Snapshot sequence number (e.g. '2' or '#2') or snapshot ID.",
        },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional list of relative file paths to restore selectively without touching the rest of the project.",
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
    name: "timer_travel_pin",
    description:
      "Pin or unpin a snapshot so it is protected from automatic eviction when maxSnapshots or maxDiskMB is reached.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        snapshot: {
          type: "string",
          description: "Snapshot sequence number (e.g. '2' or '#2') or snapshot ID.",
        },
        pinned: {
          type: "boolean",
          description: "True to pin/protect, false to unpin (default true).",
        },
      },
      required: ["snapshot"],
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_optimize",
    description:
      "Recompress existing snapshot blobs using the chosen or configured compression codec (auto/zstd/brotli/gzip/none) and remove orphaned blobs to save disk space.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        compression: {
          type: "string",
          enum: ["auto", "zstd", "brotli", "gzip", "none"],
          description: "Optional compression codec override for optimization.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "timer_travel_doctor",
    description:
      "Verify SHA-256 cryptographic integrity of all snapshot blobs, manifests, and index health. Pass repair: true to clean orphaned/corrupt entries.",
    inputSchema: {
      type: "object",
      properties: {
        ...WORKSPACE_PROP,
        repair: {
          type: "boolean",
          description: "Repair issues and clean orphaned/broken entries (default false).",
        },
      },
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
          description: `Maximum number of snapshots to retain (${MIN_SNAPSHOTS}-${MAX_SNAPSHOTS}).`,
        },
        maxDiskMB: {
          type: "number",
          description: `Optional disk budget in MB (0 = unlimited, 1-${MAX_DISK_MB}).`,
        },
        compression: {
          type: "string",
          enum: ["auto", "zstd", "brotli", "gzip", "none"],
          description: "Blob compression codec (default 'auto').",
        },
        excludeSensitiveFiles: {
          type: "boolean",
          description: "Protect .env, private keys, and credentials by excluding them automatically (default true).",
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
          description: `Skip individual files larger than this size (${MIN_FILE_SIZE_MB}-${MAX_FILE_SIZE_MB} MB).`,
        },
        respectGitignore: {
          type: "boolean",
          description: "Respect workspace .gitignore files when scanning.",
        },
        ignore: {
          type: "array",
          items: { type: "string" },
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

function getEngine(args?: Record<string, unknown>, defaultWorkspace?: string): SnapshotEngine {
  const workspace =
    typeof args?.workspace === "string" && args.workspace.trim()
      ? path.resolve(args.workspace.trim())
      : defaultWorkspace || process.env.TIMER_TRAVEL_CWD || process.cwd();
  return new SnapshotEngine({ workspaceDir: workspace });
}

async function resolveSnapshotId(engine: SnapshotEngine, ref: string): Promise<string> {
  const status = await engine.getStatus();
  const clean = ref.trim();
  const seqMatch = clean.match(/^#?(\d+)$/);
  const found = seqMatch
    ? status.snapshots.find((s) => s.seq === Number(seqMatch[1]))
    : status.snapshots.find((s) => s.id === clean || s.id.startsWith(clean));
  if (!found) {
    throw new Error(`No se encontró ningún snapshot con referencia "${ref}".`);
  }
  return found.id;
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
        const status = await engine.getStatus();
        const liveState = status.liveDirty
          ? `MODIFICADA (${formatDiffBadge(status.liveChanges)})`
          : status.activeSnapshotSeq
            ? `sincronizada con #${status.activeSnapshotSeq}`
            : "sin snapshots aún";

        const skippedNote =
          status.skippedLargeFiles > 0
            ? `\nAviso: ${status.skippedLargeFiles} archivo(s) > ${status.config.maxFileSizeMB} MB omitido(s).`
            : "";

        const header = [
          `⏱ Timer Travel — ${status.workspaceDir}`,
          `Capacidad: ${status.stats.snapshotCount}/${status.config.maxSnapshots} snapshots | Disco: ${formatBytes(status.stats.diskBytes)} (${status.stats.blobCount} blobs únicos)`,
          `Auto-captura: ${status.config.autoCapture ? "ACTIVA" : "PAUSADA"} | Respaldo antes de rebobinar: ${status.config.saveBeforeRewind ? "ON" : "OFF"}`,
          `● VERSIÓN ACTUAL: ${liveState}${skippedNote}`,
        ].join("\n");

        if (status.snapshots.length === 0) {
          return {
            text: `${header}\n\nNo hay snapshots guardados todavía. Usa timer_travel_snapshot para guardar uno.`,
          };
        }

        const lines = status.snapshots.map((s) => {
          const marker = s.id === status.activeSnapshotId ? "▶" : " ";
          return `${marker} #${s.seq} [${formatTriggerBadge(s.trigger)}] ${formatClockTime(s.createdAt)} (${formatRelativeTime(s.createdAt)}) | ${s.label} | ${s.fileCount} archivos (${formatDiffBadge(s.diffFromPrevious)}) [id: ${s.id}]`;
        });
        return { text: `${header}\n\nHistorial (más recientes primero):\n${lines.join("\n")}` };
      }

      case "timer_travel_snapshot": {
        const label =
          typeof args.label === "string" && args.label.trim()
            ? args.label.trim()
            : "Checkpoint manual";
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
          text: `Snapshot #${res.snapshot.seq} guardado: "${res.snapshot.label}" (${res.snapshot.fileCount} archivos, ${formatBytes(res.snapshot.totalBytes)})${rotated}.`,
        };
      }

      case "timer_travel_diff": {
        const ref = typeof args.snapshot === "string" ? args.snapshot : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot' (ej: '#2').");
        const id = await resolveSnapshotId(engine, ref);
        const report = await engine.diffAgainstLive(id);
        if (report.counts.total === 0) {
          return { text: `Sin diferencias entre ${report.baseLabel} y ${report.targetLabel}.` };
        }
        const parts = [
          `Base:   ${report.baseLabel}`,
          `Actual: ${report.targetLabel}`,
          `Resumen: ${formatDiffBadge(report.counts)} (${report.counts.total} archivo(s))`,
          "",
        ];
        for (const f of report.files.slice(0, 20)) {
          parts.push(`[${f.status.toUpperCase()}] ${f.path}`);
          if (f.preview) parts.push(f.preview);
          parts.push("");
        }
        return { text: parts.join("\n").trim() };
      }

      case "timer_travel_restore": {
        const ref = typeof args.snapshot === "string" ? args.snapshot : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot' (ej: '#2').");
        const id = await resolveSnapshotId(engine, ref);
        const files = Array.isArray(args.files)
          ? args.files.filter((v): v is string => typeof v === "string")
          : undefined;
        const res = await engine.restore(id, {
          skipSafetySnapshot:
            typeof args.skipSafetySnapshot === "boolean" ? args.skipSafetySnapshot : false,
          files,
        });
        const safety = res.safetySnapshot
          ? `\nRespaldo automático guardado: #${res.safetySnapshot.seq} ("${res.safetySnapshot.label}")`
          : "";
        const scopeLabel = res.partial ? "Restauración parcial desde" : "Rebobinado a";
        return {
          text: `${scopeLabel} #${res.targetSnapshot.seq} ("${res.targetSnapshot.label}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados, ${res.unchangedCount} sin cambios.${safety}\nGit no fue modificado.`,
        };
      }

      case "timer_travel_pin": {
        const ref = typeof args.snapshot === "string" ? args.snapshot : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot' (ej: '#2').");
        const id = await resolveSnapshotId(engine, ref);
        const pinned = typeof args.pinned === "boolean" ? args.pinned : true;
        const res = await engine.pinSnapshot(id, pinned);
        return {
          text: pinned
            ? `Snapshot #${res.snapshot.seq} fijado (protegido contra rotación automática).`
            : `Snapshot #${res.snapshot.seq} desfijado.`,
        };
      }

      case "timer_travel_optimize": {
        const mode =
          typeof args.compression === "string"
            ? (args.compression as CompressionMode)
            : undefined;
        const res = await engine.optimize(mode);
        return {
          text: `Almacén optimizado (modo '${res.compression}'): ${res.blobsProcessed} blobs revisados, ${res.blobsRecompressed} recomprimidos, ${res.orphansRemoved} huérfanos eliminados. Disco: ${formatBytes(res.bytesBefore)} -> ${formatBytes(res.bytesAfter)} (ahorro: ${formatBytes(res.bytesSaved)}).`,
        };
      }

      case "timer_travel_doctor": {
        const repair = typeof args.repair === "boolean" ? args.repair : false;
        const report = await engine.doctor({ repair });
        return { text: JSON.stringify(report, null, 2) };
      }

      case "timer_travel_undo": {
        const res = await engine.undo();
        const safety = res.safetySnapshot
          ? ` (respaldo automático #${res.safetySnapshot.seq} guardado)`
          : "";
        return {
          text: `Rebobinado a #${res.targetSnapshot.seq} ("${res.targetSnapshot.label}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados${safety}.`,
        };
      }

      case "timer_travel_config": {
        const patch: TimerTravelConfigPatch = {
          maxSnapshots: typeof args.maxSnapshots === "number" ? args.maxSnapshots : undefined,
          maxDiskMB: typeof args.maxDiskMB === "number" ? args.maxDiskMB : undefined,
          compression:
            typeof args.compression === "string"
              ? (args.compression as CompressionMode)
              : undefined,
          excludeSensitiveFiles:
            typeof args.excludeSensitiveFiles === "boolean"
              ? args.excludeSensitiveFiles
              : undefined,
          autoCapture: typeof args.autoCapture === "boolean" ? args.autoCapture : undefined,
          captureBeforePrompt:
            typeof args.captureBeforePrompt === "boolean" ? args.captureBeforePrompt : undefined,
          saveBeforeRewind:
            typeof args.saveBeforeRewind === "boolean" ? args.saveBeforeRewind : undefined,
          maxFileSizeMB: typeof args.maxFileSizeMB === "number" ? args.maxFileSizeMB : undefined,
          respectGitignore:
            typeof args.respectGitignore === "boolean" ? args.respectGitignore : undefined,
          ignore: Array.isArray(args.ignore)
            ? args.ignore.filter((v): v is string => typeof v === "string")
            : undefined,
        };

        const hasChanges = Object.values(patch).some((v) => v !== undefined);
        if (hasChanges) {
          const updated = await engine.updateConfig(patch);
          const status = await engine.getStatus();
          return {
            text: `Configuración actualizada${updated.evictedCount > 0 ? ` (${updated.evictedCount} snapshot(s) antiguos rotados)` : ""}:\n${JSON.stringify({ config: updated.config, stats: status.stats }, null, 2)}`,
          };
        }

        const status = await engine.getStatus();
        return {
          text: JSON.stringify({ config: status.config, stats: status.stats }, null, 2),
        };
      }

      case "timer_travel_delete": {
        const ref = typeof args.snapshot === "string" ? args.snapshot : "";
        if (!ref) throw new Error("Debes especificar el parámetro 'snapshot'.");
        const id = await resolveSnapshotId(engine, ref);
        const res = await engine.deleteSnapshot(id);
        return {
          text: res.deleted
            ? `Snapshot "${ref}" eliminado del historial de Timer Travel.`
            : `No se pudo eliminar "${ref}".`,
        };
      }

      case "timer_travel_clear": {
        const res = await engine.clearAll();
        return {
          text: `Historial vaciado (${res.clearedCount} snapshot(s) eliminados). Tus archivos y Git no fueron modificados.`,
        };
      }

      default:
        return { text: `Herramienta desconocida: ${name}`, isError: true };
    }
  } catch (err) {
    return {
      text: err instanceof Error ? err.message : String(err),
      isError: true,
    };
  }
}

export async function handleMcpRequest(
  req: JsonRpcRequest,
  defaultWorkspace?: string,
): Promise<JsonRpcResponse | null> {
  const id = req.id ?? null;

  // Notifications have no id and expect no response
  if (req.id === undefined && req.method.startsWith("notifications/")) {
    return null;
  }

  switch (req.method) {
    case "initialize": {
      const requestedVersion =
        typeof req.params?.protocolVersion === "string"
          ? req.params.protocolVersion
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
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === "object"
          ? (req.params.arguments as Record<string, unknown>)
          : {};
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
      const promptName = typeof req.params?.name === "string" ? req.params.name : "";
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
        error: { code: -32602, message: `Prompt desconocido: ${promptName}` },
      };
    }

    default:
      if (req.id === undefined) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Método no soportado: ${req.method}` },
      };
  }
}

export function startMcpStdioServer(defaultWorkspace?: string): void {
  let buffer = Buffer.alloc(0);
  let useContentLengthFraming = false;

  function writeMessage(msg: JsonRpcResponse): void {
    const json = JSON.stringify(msg);
    if (useContentLengthFraming) {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  async function processJsonLine(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const response = await handleMcpRequest(parsed, defaultWorkspace);
    if (response) {
      writeMessage(response);
    }
  }

  let processing: Promise<void> = Promise.resolve();

  function drainBuffer(): void {
    while (buffer.length > 0) {
      // Skip leading whitespace/newlines before checking framing
      let offset = 0;
      while (offset < buffer.length && (buffer[offset] === 0x0d || buffer[offset] === 0x0a)) {
        offset++;
      }
      if (offset > 0) {
        buffer = buffer.subarray(offset);
      }
      if (buffer.length === 0) return;

      // Detect Content-Length header framing (LSP-style)
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 32)).toString("ascii");
      if (/^content-length:/i.test(headPreview)) {
        useContentLengthFraming = true;
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) return;
        const headerStr = buffer.subarray(0, headerEnd).toString("ascii");
        const match = headerStr.match(/content-length:\s*(\d+)/i);
        if (!match) {
          buffer = buffer.subarray(headerEnd + 4);
          continue;
        }
        const len = Number.parseInt(match[1]!, 10);
        const bodyStart = headerEnd + 4;
        if (buffer.length < bodyStart + len) return;
        const body = buffer.subarray(bodyStart, bodyStart + len).toString("utf8");
        buffer = buffer.subarray(bodyStart + len);
        processing = processing.then(() => processJsonLine(body));
        continue;
      }

      // Standard MCP newline-delimited JSON-RPC framing
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString("utf8");
      buffer = buffer.subarray(nlIdx + 1);
      processing = processing.then(() => processJsonLine(line));
    }
  }

  process.stdin.on("data", (chunk: Buffer | string) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    buffer = Buffer.concat([buffer, buf]);
    drainBuffer();
  });

  process.stdin.resume();
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  startMcpStdioServer();
}
