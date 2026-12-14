import { Plugin } from "@opencode/plugin";
import {
  MAX_FILE_SIZE_MB,
  MAX_IGNORE_PATTERNS,
  MAX_IGNORE_PATTERN_LENGTH,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SnapshotEngine,
  SnapshotEngineError,
  extractPromptPreview,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatTriggerBadge,
  isMutatingTool,
  redactSensitiveText,
  sanitizeTerminalText,
  summarizeToolTarget,
  type TimerTravelConfigPatch,
} from "../../core/index.js";
import { TimerTravelRpc } from "./rpc.js";

export { isMutatingTool };

const MAX_LABEL_LENGTH = 200;
const MAX_SNAPSHOT_REF_LENGTH = 128;
const DEFAULT_LIST_LIMIT = 50;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function sanitizeLabel(raw: string, fallback: string): string {
  const clean = redactSensitiveText(sanitizeTerminalText(raw))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
  return clean || fallback;
}

function formatErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return sanitizeTerminalText(raw);
}

function validateSnapshotRef(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: "snapshotId debe ser una cadena de texto." };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_SNAPSHOT_REF_LENGTH) {
    return {
      ok: false,
      error: `snapshotId debe tener entre 1 y ${MAX_SNAPSHOT_REF_LENGTH} caracteres.`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateConfigPatch(
  raw: unknown,
): { ok: true; patch: TimerTravelConfigPatch } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "La configuración debe ser un objeto JSON válido." };
  }

  let maxSnapshots: number | undefined;
  if (raw.maxSnapshots !== undefined) {
    if (
      typeof raw.maxSnapshots !== "number" ||
      !Number.isFinite(raw.maxSnapshots) ||
      !Number.isInteger(raw.maxSnapshots) ||
      raw.maxSnapshots < MIN_SNAPSHOTS ||
      raw.maxSnapshots > MAX_SNAPSHOTS
    ) {
      return {
        ok: false,
        error: `maxSnapshots debe ser un entero entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}.`,
      };
    }
    maxSnapshots = raw.maxSnapshots;
  }

  let maxFileSizeMB: number | undefined;
  if (raw.maxFileSizeMB !== undefined) {
    if (
      typeof raw.maxFileSizeMB !== "number" ||
      !Number.isFinite(raw.maxFileSizeMB) ||
      raw.maxFileSizeMB < MIN_FILE_SIZE_MB ||
      raw.maxFileSizeMB > MAX_FILE_SIZE_MB
    ) {
      return {
        ok: false,
        error: `maxFileSizeMB debe ser un número entre ${MIN_FILE_SIZE_MB} y ${MAX_FILE_SIZE_MB}.`,
      };
    }
    maxFileSizeMB = raw.maxFileSizeMB;
  }

  const boolKeys = [
    "autoCapture",
    "captureBeforePrompt",
    "saveBeforeRewind",
    "respectGitignore",
  ] as const;
  for (const key of boolKeys) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") {
      return { ok: false, error: `${key} debe ser un valor booleano.` };
    }
  }

  let ignore: string[] | undefined;
  if (raw.ignore !== undefined) {
    if (!Array.isArray(raw.ignore)) {
      return { ok: false, error: "ignore debe ser un arreglo de cadenas." };
    }
    const cleaned: string[] = [];
    for (const item of raw.ignore) {
      if (typeof item !== "string") {
        return { ok: false, error: "Todos los elementos de ignore deben ser cadenas de texto." };
      }
      const trimmed = sanitizeTerminalText(item).trim();
      if (!trimmed) continue;
      if (trimmed.length > MAX_IGNORE_PATTERN_LENGTH) {
        return {
          ok: false,
          error: `Cada patrón de ignore debe tener como máximo ${MAX_IGNORE_PATTERN_LENGTH} caracteres.`,
        };
      }
      cleaned.push(trimmed);
      if (cleaned.length >= MAX_IGNORE_PATTERNS) break;
    }
    ignore = Array.from(new Set(cleaned));
  }

  return {
    ok: true,
    patch: {
      maxSnapshots,
      autoCapture: raw.autoCapture as boolean | undefined,
      captureBeforePrompt: raw.captureBeforePrompt as boolean | undefined,
      saveBeforeRewind: raw.saveBeforeRewind as boolean | undefined,
      maxFileSizeMB,
      respectGitignore: raw.respectGitignore as boolean | undefined,
      ignore,
    },
  };
}

function parsePluginOptions(raw: unknown): TimerTravelConfigPatch {
  if (!isPlainObject(raw)) return {};
  return {
    maxSnapshots:
      typeof raw.maxSnapshots === "number" && Number.isFinite(raw.maxSnapshots)
        ? raw.maxSnapshots
        : undefined,
    autoCapture: typeof raw.autoCapture === "boolean" ? raw.autoCapture : undefined,
    captureBeforePrompt:
      typeof raw.captureBeforePrompt === "boolean" ? raw.captureBeforePrompt : undefined,
    saveBeforeRewind:
      typeof raw.saveBeforeRewind === "boolean" ? raw.saveBeforeRewind : undefined,
    maxFileSizeMB:
      typeof raw.maxFileSizeMB === "number" && Number.isFinite(raw.maxFileSizeMB)
        ? raw.maxFileSizeMB
        : undefined,
    respectGitignore:
      typeof raw.respectGitignore === "boolean" ? raw.respectGitignore : undefined,
    ignore: Array.isArray(raw.ignore)
      ? Array.from(
          new Set(
            raw.ignore
              .filter((v): v is string => typeof v === "string")
              .map((v) => sanitizeTerminalText(v).trim())
              .filter((v) => v.length > 0 && v.length <= MAX_IGNORE_PATTERN_LENGTH),
          ),
        ).slice(0, MAX_IGNORE_PATTERNS)
      : undefined,
  };
}

export default Plugin.define({
  id: "timer-travel",
  async setup(ctx) {
    const workspaceDir = ctx.location.directory;
    const rawOpts = isPlainObject(ctx.options) ? ctx.options : {};
    const storageRoot =
      typeof rawOpts.storageRoot === "string" && rawOpts.storageRoot.trim()
        ? rawOpts.storageRoot.trim()
        : undefined;

    const engine = new SnapshotEngine({
      workspaceDir,
      storageRoot,
      initialConfig: parsePluginOptions(ctx.options),
    });

    let disposed = false;

    const rpcRegistration = await ctx.rpc.register(TimerTravelRpc, {
      status: async (_rawInput, callCtx) => {
        try {
          const status = await engine.getStatus();
          return status as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },

      quickCounts: async (_rawInput, callCtx) => {
        try {
          const counts = await engine.getQuickCounts();
          return {
            snapshotCount: counts.snapshotCount,
            maxSnapshots: counts.maxSnapshots,
            activeSnapshotSeq: counts.activeSnapshotSeq,
          };
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },

      list: async (rawInput, callCtx) => {
        if (rawInput !== undefined && !isPlainObject(rawInput)) {
          const msg = "Los parámetros de list deben ser un objeto.";
          return callCtx.error("invalid_input", msg, msg);
        }
        const obj = (rawInput ?? {}) as Record<string, unknown>;
        let limit: number | undefined;
        let offset: number | undefined;

        if (obj.limit !== undefined) {
          if (
            typeof obj.limit !== "number" ||
            !Number.isInteger(obj.limit) ||
            obj.limit < 1 ||
            obj.limit > MAX_SNAPSHOTS
          ) {
            const msg = `limit debe ser un entero entre 1 y ${MAX_SNAPSHOTS}.`;
            return callCtx.error("invalid_input", msg, msg);
          }
          limit = obj.limit;
        }
        if (obj.offset !== undefined) {
          if (typeof obj.offset !== "number" || !Number.isInteger(obj.offset) || obj.offset < 0) {
            const msg = "offset debe ser un entero mayor o igual a 0.";
            return callCtx.error("invalid_input", msg, msg);
          }
          offset = obj.offset;
        }

        try {
          const res = await engine.listSnapshots({ limit, offset });
          return res as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },

      metadataStatus: async (_rawInput, callCtx) => {
        try {
          const meta = await engine.getMetadataStatus();
          return meta as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },

      capture: async (rawInput, callCtx) => {
        if (rawInput !== undefined && !isPlainObject(rawInput)) {
          const msg = "Los parámetros de capture deben ser un objeto.";
          return callCtx.error("invalid_input", msg, msg);
        }
        const obj = (rawInput ?? {}) as Record<string, unknown>;
        if (obj.label !== undefined && typeof obj.label !== "string") {
          const msg = "label debe ser una cadena de texto.";
          return callCtx.error("invalid_input", msg, msg);
        }
        if (obj.force !== undefined && typeof obj.force !== "boolean") {
          const msg = "force debe ser un valor booleano.";
          return callCtx.error("invalid_input", msg, msg);
        }

        try {
          const label = sanitizeLabel(
            typeof obj.label === "string" ? obj.label : "",
            "Checkpoint manual",
          );
          const result = await engine.capture({
            label,
            trigger: "manual",
            action: "manual",
            force: typeof obj.force === "boolean" ? obj.force : true,
          });
          await emitTimelineUpdate("manual_capture", result.snapshot?.label);
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },

      restore: async (rawInput, callCtx) => {
        if (!isPlainObject(rawInput)) {
          const msg = "Los parámetros de restore deben ser un objeto.";
          return callCtx.error("invalid_input", msg, msg);
        }
        const refCheck = validateSnapshotRef(rawInput.snapshotId);
        if (!refCheck.ok) {
          return callCtx.error("invalid_input", refCheck.error, refCheck.error);
        }
        if (
          rawInput.skipSafetySnapshot !== undefined &&
          typeof rawInput.skipSafetySnapshot !== "boolean"
        ) {
          const msg = "skipSafetySnapshot debe ser un valor booleano.";
          return callCtx.error("invalid_input", msg, msg);
        }

        try {
          const resolved = await engine.resolveSnapshotRef(refCheck.value);
          const result = await engine.restore(resolved.id, {
            skipSafetySnapshot: rawInput.skipSafetySnapshot as boolean | undefined,
          });
          await emitTimelineUpdate("restore", result.targetSnapshot.label);
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          if (err instanceof SnapshotEngineError) {
            if (err.code === "NOT_FOUND") {
              return callCtx.error("not_found", msg, msg);
            }
            if (err.code === "AMBIGUOUS_REF") {
              return callCtx.error("ambiguous_ref", msg, msg);
            }
          }
          return callCtx.error("restore_failed", msg, msg);
        }
      },

      undo: async (_rawInput, callCtx) => {
        try {
          const result = await engine.undo();
          await emitTimelineUpdate("undo", result.targetSnapshot.label);
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          if (err instanceof SnapshotEngineError && err.code === "NOT_FOUND") {
            return callCtx.error("nothing_to_undo", msg, msg);
          }
          return callCtx.error("restore_failed", msg, msg);
        }
      },

      diff: async (rawInput, callCtx) => {
        if (!isPlainObject(rawInput)) {
          const msg = "Los parámetros de diff deben ser un objeto.";
          return callCtx.error("invalid_input", msg, msg);
        }
        const refCheck = validateSnapshotRef(rawInput.snapshotId);
        if (!refCheck.ok) {
          return callCtx.error("invalid_input", refCheck.error, refCheck.error);
        }

        try {
          const resolved = await engine.resolveSnapshotRef(refCheck.value);
          const report = await engine.diffAgainstLive(resolved.id);
          return report as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          if (err instanceof SnapshotEngineError) {
            if (err.code === "NOT_FOUND") {
              return callCtx.error("not_found", msg, msg);
            }
            if (err.code === "AMBIGUOUS_REF") {
              return callCtx.error("ambiguous_ref", msg, msg);
            }
          }
          return callCtx.error("diff_failed", msg, msg);
        }
      },

      deleteSnapshot: async (rawInput, callCtx) => {
        if (!isPlainObject(rawInput)) {
          const msg = "Los parámetros de deleteSnapshot deben ser un objeto.";
          return callCtx.error("invalid_input", msg, msg);
        }
        const refCheck = validateSnapshotRef(rawInput.snapshotId);
        if (!refCheck.ok) {
          return callCtx.error("invalid_input", refCheck.error, refCheck.error);
        }

        try {
          let targetId: string;
          try {
            const resolved = await engine.resolveSnapshotRef(refCheck.value);
            targetId = resolved.id;
          } catch (resolveErr) {
            if (resolveErr instanceof SnapshotEngineError && resolveErr.code === "NOT_FOUND") {
              return { deleted: false };
            }
            throw resolveErr;
          }
          const res = await engine.deleteSnapshot(targetId);
          if (res.deleted) {
            await emitTimelineUpdate("delete");
          }
          return res;
        } catch (err) {
          const msg = formatErrorMessage(err);
          if (err instanceof SnapshotEngineError && err.code === "AMBIGUOUS_REF") {
            return callCtx.error("ambiguous_ref", msg, msg);
          }
          return callCtx.error("internal_error", msg, msg);
        }
      },

      clearAll: async (_rawInput, callCtx) => {
        try {
          const res = await engine.clearAll();
          await emitTimelineUpdate("clear");
          return res;
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },

      updateConfig: async (rawInput, callCtx) => {
        const validated = validateConfigPatch(rawInput);
        if (!validated.ok) {
          return callCtx.error("invalid_input", validated.error, validated.error);
        }
        try {
          const res = await engine.updateConfig(validated.patch);
          await emitTimelineUpdate("config");
          return res as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = formatErrorMessage(err);
          return callCtx.error("internal_error", msg, msg);
        }
      },
    });

    async function emitTimelineUpdate(reason: string, lastSnapshotLabel?: string): Promise<void> {
      if (disposed) return;
      try {
        const counts = await engine.getQuickCounts();
        if (disposed) return;
        const safeLabel = lastSnapshotLabel ? sanitizeLabel(lastSnapshotLabel, "") : "";
        await rpcRegistration.events.emit("timeline.updated", {
          reason,
          snapshotCount: counts.snapshotCount,
          maxSnapshots: counts.maxSnapshots,
          activeSnapshotSeq: counts.activeSnapshotSeq,
          ...(safeLabel ? { lastSnapshotLabel: safeLabel } : {}),
        });
      } catch {
        // Event emission is best-effort
      }
    }

    // Run initial baseline snapshot asynchronously off the setup() critical path so editor boot never stalls
    void (async () => {
      try {
        const meta = await engine.getMetadataStatus();
        if (disposed) return;
        if (meta.snapshots.length === 0 && meta.config.autoCapture) {
          const res = await engine.capture({
            label: "Estado inicial del proyecto",
            trigger: "initial",
            action: "init",
            force: false,
          });
          if (!disposed && res.created) {
            await emitTimelineUpdate("initial", res.snapshot?.label);
          }
        }
      } catch {
        // Never fail plugin boot due to baseline scan
      }
    })();

    // Hook 1: Capture workspace state before a user prompt begins executing
    const promptHook = await ctx.session.hook("prompt", async (input) => {
      try {
        const label = sanitizeLabel(extractPromptPreview(input.prompt), "Antes del prompt");
        const res = await engine.capture({
          label,
          trigger: "auto-prompt",
          action: "prompt",
          force: false,
        });
        if (res.created) {
          await emitTimelineUpdate("auto_prompt", res.snapshot?.label);
        }
      } catch {
        // Never interrupt user prompts
      }
    });

    // Hook 2: Capture workspace state right before any mutating tool executes
    const toolHook = await ctx.tool.hook("execute.before", async (input) => {
      try {
        if (typeof input.tool !== "string" || !isMutatingTool(input.tool)) return;
        const label = sanitizeLabel(
          summarizeToolTarget(input.tool, input.input, workspaceDir),
          `Antes de ${sanitizeTerminalText(input.tool)}`,
        );
        const res = await engine.capture({
          label,
          trigger: "auto-tool",
          action: input.tool,
          force: false,
        });
        if (res.created) {
          await emitTimelineUpdate("auto_tool", res.snapshot?.label);
        }
      } catch {
        // Never interrupt tool execution
      }
    });

    // Optional agent tools so the user can also ask the assistant in chat about snapshots
    const toolTransform = await ctx.tool.transform((editor) => {
      editor.add({
        name: "timer_travel_list",
        description:
          "List Timer Travel workspace snapshots, current version status, and configured maxSnapshots limit.",
        input: {
          type: "object",
          properties: {
            limit: {
              type: "number",
              description: `Maximum snapshots to display (default ${DEFAULT_LIST_LIMIT}, max ${MAX_SNAPSHOTS}).`,
            },
            offset: {
              type: "number",
              description: "Pagination offset (default 0).",
            },
          },
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          try {
            const obj = isPlainObject(rawInput) ? rawInput : {};
            const limit =
              typeof obj.limit === "number" && Number.isInteger(obj.limit) && obj.limit >= 1
                ? Math.min(MAX_SNAPSHOTS, obj.limit)
                : DEFAULT_LIST_LIMIT;
            const offset =
              typeof obj.offset === "number" && Number.isInteger(obj.offset) && obj.offset >= 0
                ? obj.offset
                : 0;

            const status = await engine.getStatus();
            const header = [
              `Timer Travel (${status.stats.snapshotCount}/${status.config.maxSnapshots} snapshots, ${formatBytes(status.stats.diskBytes)} en disco)`,
              `Auto-captura: ${status.config.autoCapture ? "ACTIVA" : "PAUSADA"}`,
              `Versión actual: ${
                status.activeSnapshotSeq ? `#${status.activeSnapshotSeq}` : "sin base"
              }${status.liveDirty ? ` (con cambios en vivo: ${formatDiffBadge(status.liveChanges)})` : " (sincronizada)"}`,
            ].join("\n");

            if (status.snapshots.length === 0) {
              return { content: `${header}\n\nNo hay snapshots guardados todavía.` };
            }

            const page = status.snapshots.slice(offset, offset + limit);
            const lines = page.map((s) => {
              const marker = s.id === status.activeSnapshotId ? "▶" : " ";
              const safeLabel = sanitizeLabel(s.label, `Snapshot #${s.seq}`);
              return `${marker} #${s.seq} [${formatTriggerBadge(s.trigger)}] ${formatClockTime(s.createdAt)} | ${safeLabel} (${formatDiffBadge(s.diffFromPrevious)}) [id: ${s.id}]`;
            });
            const footer =
              status.snapshots.length > offset + page.length || offset > 0
                ? `\n\nMostrando ${page.length} de ${status.snapshots.length} snapshots (offset ${offset}, limit ${limit}).`
                : "";
            return { content: `${header}\n\n${lines.join("\n")}${footer}` };
          } catch (err) {
            return { content: `Error al listar snapshots: ${formatErrorMessage(err)}` };
          }
        },
      });

      editor.add({
        name: "timer_travel_snapshot",
        description:
          "Create a manual Timer Travel snapshot checkpoint of the current workspace without touching Git.",
        input: {
          type: "object",
          properties: {
            label: {
              type: "string",
              description: "Short human-readable description for this snapshot",
            },
          },
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          try {
            const obj = isPlainObject(rawInput) ? rawInput : {};
            const label = sanitizeLabel(
              typeof obj.label === "string" ? obj.label : "",
              "Checkpoint manual",
            );
            const res = await engine.capture({
              label,
              trigger: "manual",
              action: "manual",
              force: true,
            });
            await emitTimelineUpdate("manual_capture", res.snapshot?.label);
            return {
              content: res.snapshot
                ? `Snapshot #${res.snapshot.seq} guardado: "${sanitizeTerminalText(res.snapshot.label)}" (${res.snapshot.fileCount} archivos).`
                : "No se creó un nuevo snapshot.",
            };
          } catch (err) {
            return { content: `Error al guardar snapshot: ${formatErrorMessage(err)}` };
          }
        },
      });

      editor.add({
        name: "timer_travel_restore",
        description:
          "Rewind/restore the workspace to a specific Timer Travel snapshot by ID or sequence number (saves a safety backup first).",
        input: {
          type: "object",
          properties: {
            snapshotId: {
              type: "string",
              description: "Snapshot ID (e.g. snap_0002_...) or sequence number (e.g. 2 or #2)",
            },
          },
          required: ["snapshotId"],
          additionalProperties: false,
        },
        execute: async (rawInput) => {
          try {
            if (!isPlainObject(rawInput)) {
              return { content: "Error: debes indicar 'snapshotId'." };
            }
            const refCheck = validateSnapshotRef(rawInput.snapshotId);
            if (!refCheck.ok) {
              return { content: `Error: ${refCheck.error}` };
            }

            const resolved = await engine.resolveSnapshotRef(refCheck.value);
            const result = await engine.restore(resolved.id);
            await emitTimelineUpdate("restore", result.targetSnapshot.label);
            const safetyNote = result.safetySnapshot
              ? ` Se guardó respaldo automático #${result.safetySnapshot.seq} antes de rebobinar.`
              : "";
            return {
              content: `Workspace rebobinado a #${result.targetSnapshot.seq} ("${sanitizeTerminalText(result.targetSnapshot.label)}"): ${result.restoredCount} restaurados, ${result.createdCount} recreados, ${result.deletedCount} eliminados.${safetyNote}`,
            };
          } catch (err) {
            return { content: `Error al rebobinar snapshot: ${formatErrorMessage(err)}` };
          }
        },
      });
    });

    return async () => {
      disposed = true;
      await Promise.allSettled([
        promptHook.dispose(),
        toolHook.dispose(),
        toolTransform.dispose(),
        rpcRegistration.dispose(),
      ]);
    };
  },
});
