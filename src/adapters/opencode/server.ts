import { Plugin } from "@opencode/plugin";
import {
  SnapshotEngine,
  extractPromptPreview,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatTriggerBadge,
  isMutatingTool,
  summarizeToolTarget,
  type CompressionMode,
  type TimerTravelConfigPatch,
} from "../../core/index.js";
import { TimerTravelRpc } from "./rpc.js";

export { isMutatingTool };

function parsePluginOptions(raw: unknown): TimerTravelConfigPatch {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  return {
    maxSnapshots: typeof obj.maxSnapshots === "number" ? obj.maxSnapshots : undefined,
    maxDiskMB: typeof obj.maxDiskMB === "number" ? obj.maxDiskMB : undefined,
    compression: typeof obj.compression === "string" ? (obj.compression as CompressionMode) : undefined,
    excludeSensitiveFiles:
      typeof obj.excludeSensitiveFiles === "boolean" ? obj.excludeSensitiveFiles : undefined,
    autoCapture: typeof obj.autoCapture === "boolean" ? obj.autoCapture : undefined,
    captureBeforePrompt:
      typeof obj.captureBeforePrompt === "boolean" ? obj.captureBeforePrompt : undefined,
    saveBeforeRewind:
      typeof obj.saveBeforeRewind === "boolean" ? obj.saveBeforeRewind : undefined,
    maxFileSizeMB: typeof obj.maxFileSizeMB === "number" ? obj.maxFileSizeMB : undefined,
    respectGitignore:
      typeof obj.respectGitignore === "boolean" ? obj.respectGitignore : undefined,
    ignore: Array.isArray(obj.ignore)
      ? obj.ignore.filter((v): v is string => typeof v === "string")
      : undefined,
  };
}

export default Plugin.define({
  id: "timer-travel",
  async setup(ctx) {
    const workspaceDir = ctx.location.directory;
    const engine = new SnapshotEngine({
      workspaceDir,
      initialConfig: parsePluginOptions(ctx.options),
    });

    const rpcRegistration = await ctx.rpc.register(TimerTravelRpc, {
      status: async () => {
        const status = await engine.getStatus();
        return status as unknown as Record<string, unknown>;
      },

      capture: async (rawInput) => {
        const input = (rawInput ?? {}) as { label?: string; force?: boolean };
        const result = await engine.capture({
          label: input.label?.trim() || "Checkpoint manual",
          trigger: "manual",
          action: "manual",
          force: input.force ?? true,
        });
        await emitTimelineUpdate("manual_capture", result.snapshot?.label);
        return result as unknown as Record<string, unknown>;
      },

      restore: async (rawInput, callCtx) => {
        const input = rawInput as {
          snapshotId: string;
          skipSafetySnapshot?: boolean;
          files?: string[];
        };
        try {
          const result = await engine.restore(input.snapshotId, {
            skipSafetySnapshot: input.skipSafetySnapshot,
            files: input.files,
          });
          await emitTimelineUpdate("restore", result.targetSnapshot.label);
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("no encontrado")) {
            return callCtx.error("not_found", msg, msg);
          }
          return callCtx.error("restore_failed", msg, msg);
        }
      },

      pinSnapshot: async (rawInput, callCtx) => {
        const input = rawInput as { snapshotId: string; pinned: boolean };
        try {
          const result = await engine.pinSnapshot(input.snapshotId, input.pinned);
          await emitTimelineUpdate("pin", result.snapshot.label);
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return callCtx.error("not_found", msg, msg);
        }
      },

      optimize: async (rawInput) => {
        const input = (rawInput ?? {}) as { compression?: CompressionMode };
        const result = await engine.optimize(input.compression);
        await emitTimelineUpdate("optimize");
        return result as unknown as Record<string, unknown>;
      },

      doctor: async (rawInput) => {
        const input = (rawInput ?? {}) as { repair?: boolean };
        const report = await engine.doctor({ repair: input.repair });
        if (input.repair) {
          await emitTimelineUpdate("doctor_repair");
        }
        return report as unknown as Record<string, unknown>;
      },

      undo: async (_rawInput, callCtx) => {
        try {
          const result = await engine.undo();
          await emitTimelineUpdate("undo", result.targetSnapshot.label);
          return result as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return callCtx.error("nothing_to_undo", msg, msg);
        }
      },

      diff: async (rawInput, callCtx) => {
        const input = rawInput as { snapshotId: string };
        try {
          const report = await engine.diffAgainstLive(input.snapshotId);
          return report as unknown as Record<string, unknown>;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return callCtx.error("not_found", msg, msg);
        }
      },

      deleteSnapshot: async (rawInput) => {
        const input = rawInput as { snapshotId: string };
        const res = await engine.deleteSnapshot(input.snapshotId);
        if (res.deleted) {
          await emitTimelineUpdate("delete");
        }
        return res;
      },

      clearAll: async () => {
        const res = await engine.clearAll();
        await emitTimelineUpdate("clear");
        return res;
      },

      updateConfig: async (rawInput) => {
        const patch = (rawInput ?? {}) as TimerTravelConfigPatch;
        const res = await engine.updateConfig(patch);
        await emitTimelineUpdate("config");
        return res as unknown as Record<string, unknown>;
      },
    });

    async function emitTimelineUpdate(reason: string, lastSnapshotLabel?: string): Promise<void> {
      try {
        const counts = await engine.getQuickCounts();
        await rpcRegistration.events.emit("timeline.updated", {
          reason,
          snapshotCount: counts.snapshotCount,
          maxSnapshots: counts.maxSnapshots,
          activeSnapshotSeq: counts.activeSnapshotSeq,
          ...(lastSnapshotLabel ? { lastSnapshotLabel } : {}),
        });
      } catch {
        // Event emission is best-effort
      }
    }

    // Ensure an initial baseline snapshot exists if workspace already has files
    try {
      const counts = await engine.getQuickCounts();
      const config = await engine.getConfig();
      if (counts.snapshotCount === 0 && config.autoCapture) {
        const res = await engine.capture({
          label: "Estado inicial del proyecto",
          trigger: "initial",
          action: "init",
          force: false,
        });
        if (res.created) {
          await emitTimelineUpdate("initial", res.snapshot?.label);
        }
      }
    } catch {
      // Never fail plugin boot due to baseline scan
    }

    // Hook 1: Capture workspace state before a user prompt begins executing
    const promptHook = await ctx.session.hook("prompt", async (input) => {
      try {
        const config = await engine.getConfig();
        if (!config.autoCapture || !config.captureBeforePrompt) return;
        const label = extractPromptPreview(input.prompt);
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
        if (!isMutatingTool(input.tool)) return;
        const config = await engine.getConfig();
        if (!config.autoCapture) return;

        const label = summarizeToolTarget(input.tool, input.input, workspaceDir);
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
          properties: {},
          additionalProperties: false,
        },
        execute: async () => {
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

          const lines = status.snapshots.map((s) => {
            const marker = s.id === status.activeSnapshotId ? "▶" : " ";
            return `${marker} #${s.seq} [${formatTriggerBadge(s.trigger)}] ${formatClockTime(s.createdAt)} | ${s.label} (${formatDiffBadge(s.diffFromPrevious)}) [id: ${s.id}]`;
          });
          return { content: `${header}\n\n${lines.join("\n")}` };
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
          const input = (rawInput ?? {}) as { label?: string };
          const res = await engine.capture({
            label: input.label?.trim() || "Checkpoint manual",
            trigger: "manual",
            action: "manual",
            force: true,
          });
          await emitTimelineUpdate("manual_capture", res.snapshot?.label);
          return {
            content: res.snapshot
              ? `Snapshot #${res.snapshot.seq} guardado: "${res.snapshot.label}" (${res.snapshot.fileCount} archivos).`
              : "No se creó un nuevo snapshot.",
          };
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
          const input = rawInput as { snapshotId: string };
          const status = await engine.getStatus();
          const raw = input.snapshotId.trim();
          const seqMatch = raw.match(/^#?(\d+)$/);
          const resolved = seqMatch
            ? status.snapshots.find((s) => s.seq === Number(seqMatch[1]))
            : status.snapshots.find((s) => s.id === raw);

          if (!resolved) {
            return { content: `No se encontró ningún snapshot con referencia "${raw}".` };
          }
          const result = await engine.restore(resolved.id);
          await emitTimelineUpdate("restore", result.targetSnapshot.label);
          const safetyNote = result.safetySnapshot
            ? ` Se guardó respaldo automático #${result.safetySnapshot.seq} antes de rebobinar.`
            : "";
          return {
            content: `Workspace rebobinado a #${result.targetSnapshot.seq} ("${result.targetSnapshot.label}"): ${result.restoredCount} restaurados, ${result.createdCount} recreados, ${result.deletedCount} eliminados.${safetyNote}`,
          };
        },
      });
    });

    return async () => {
      await Promise.allSettled([
        promptHook.dispose(),
        toolHook.dispose(),
        toolTransform.dispose(),
        rpcRegistration.dispose(),
      ]);
    };
  },
});
