import type { DialogSelectOption } from "@opencode/plugin/tui/context";
import type { Definition as TuiPluginDefinition } from "@opencode/plugin/tui/plugin";
import {
  MAX_FILE_SIZE_MB,
  MAX_IGNORE_PATTERNS,
  MAX_IGNORE_PATTERN_LENGTH,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SNAPSHOT_PRESETS,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
  redactSensitiveText,
  sanitizeTerminalText,
  type CaptureResult,
  type MetadataStatus,
  type QuickTimelineCounts,
  type RewindResult,
  type SnapshotDiffReport,
  type SnapshotSummary,
  type TimelineStatus,
  type TimerTravelConfig,
  type TimerTravelConfigPatch,
} from "../../core/index.js";
import { TimerTravelRpc } from "./rpc.js";

const MAX_LABEL_LENGTH = 200;
const MAX_DIFF_PREVIEW_LINE_LENGTH = 180;
const MAX_DIFF_ALERT_FILES = 12;
const MAX_DIFF_ALERT_LINES_PER_FILE = 6;
const MAX_REWIND_CONFIRM_FILES = 8;
const STRICT_INT_RE = /^\d+$/;
const STRICT_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

type TimelineChoice =
  | { readonly kind: "live" }
  | { readonly kind: "snapshot"; readonly snapshot: SnapshotSummary }
  | { readonly kind: "create" }
  | { readonly kind: "config" }
  | { readonly kind: "clear" };

type SnapshotActionChoice = "rewind" | "diff" | "delete" | "back";

type ConfigChoice =
  | "maxSnapshots"
  | "toggleAutoCapture"
  | "toggleCaptureBeforePrompt"
  | "toggleSaveBeforeRewind"
  | "maxFileSizeMB"
  | "toggleRespectGitignore"
  | "editIgnore"
  | "clearAll"
  | "done";

interface ConfigDialogState {
  config: TimerTravelConfig;
  snapshotCount: number;
  diskBytes: number | null;
  blobCount: number | null;
  storageDir: string;
}

function cleanSingleLine(text: string, maxLen = MAX_LABEL_LENGTH): string {
  const clean = sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function cleanPreviewLine(line: string, maxLen = MAX_DIFF_PREVIEW_LINE_LENGTH): string {
  const clean = sanitizeTerminalText(line).replace(/\n/g, " ");
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return sanitizeTerminalText(err.message);
  if (err && typeof err === "object" && "message" in err) {
    return sanitizeTerminalText(String((err as { message: unknown }).message));
  }
  return sanitizeTerminalText(String(err));
}

function buildDiffAlertMessage(report: SnapshotDiffReport): string {
  const baseLabel = cleanSingleLine(report.baseLabel);
  const targetLabel = cleanSingleLine(report.targetLabel);

  if (report.counts.total === 0) {
    return `Sin diferencias entre "${baseLabel}" y "${targetLabel}".`;
  }

  const header = [
    `Base:   ${baseLabel}`,
    `Actual: ${targetLabel}`,
    `Resumen: ${formatDiffBadge(report.counts)} (${report.counts.total} archivo(s))`,
    "",
  ];

  const shownFiles = report.files.slice(0, MAX_DIFF_ALERT_FILES);
  const blocks: string[] = [];
  for (const file of shownFiles) {
    const icon =
      file.status === "added" ? "[+]" : file.status === "deleted" ? "[-]" : "[~]";
    const safePath = cleanSingleLine(file.path, 240);
    const snippet = file.preview
      ? sanitizeTerminalText(file.preview)
          .split("\n")
          .slice(0, MAX_DIFF_ALERT_LINES_PER_FILE)
          .map((l) => `    ${cleanPreviewLine(l)}`)
          .join("\n")
      : "";
    blocks.push(snippet ? `${icon} ${safePath}\n${snippet}` : `${icon} ${safePath}`);
  }

  const remaining = Math.max(0, report.counts.total - shownFiles.length);
  if (remaining > 0) {
    blocks.push(`... y ${remaining} archivo(s) más.`);
  }

  return [...header, ...blocks].join("\n");
}

function buildRewindConfirmMessage(
  snapshot: SnapshotSummary,
  diff: SnapshotDiffReport,
  saveBeforeRewind: boolean,
): string {
  const safeLabel = cleanSingleLine(snapshot.label);
  const lines = [
    `Objetivo: #${snapshot.seq} — ${safeLabel}`,
    `Capturado: ${formatClockTime(snapshot.createdAt)} (${formatRelativeTime(snapshot.createdAt)})`,
    "",
  ];

  if (diff.counts.total === 0) {
    lines.push("El workspace actual ya coincide exactamente con este snapshot.");
  } else {
    // Remember: diff is snapshot -> live, so rewinding reverses live back to snapshot:
    // live "added" files will be DELETED; live "deleted" files will be RECREATED; "modified" will be RESTORED.
    lines.push(
      `Cambios al rebobinar: ${diff.counts.modified} restaurados, ${diff.counts.deleted} recreados, ${diff.counts.added} eliminados.`,
    );
    const shownFiles = diff.files.slice(0, MAX_REWIND_CONFIRM_FILES);
    const previewFiles = shownFiles.map((f) => {
      const safePath = cleanSingleLine(f.path, 240);
      if (f.status === "added") return `  - eliminar: ${safePath}`;
      if (f.status === "deleted") return `  + recrear:  ${safePath}`;
      return `  ~ restaurar: ${safePath}`;
    });
    lines.push(...previewFiles);
    const remaining = Math.max(0, diff.counts.total - shownFiles.length);
    if (remaining > 0) {
      lines.push(`  ... y ${remaining} archivo(s) más.`);
    }
  }

  lines.push("");
  lines.push(
    saveBeforeRewind
      ? "Seguridad: se guardará un respaldo automático de tu estado actual antes de rebobinar (puedes volver adelante cuando quieras)."
      : "Aviso: el respaldo automático antes de rebobinar está desactivado.",
  );
  lines.push("Git no será modificado.");

  return lines.join("\n");
}

const plugin: TuiPluginDefinition = {
  id: "timer-travel",
  setup(ctx) {
    const rpc = ctx.client.rpc(TimerTravelRpc);
    const rpcAny = rpc as unknown as Record<string, unknown>;

    const callOptions = () => {
      const loc = ctx.location ?? ctx.data.location.default();
      return loc ? { location: loc } : undefined;
    };

    const [, setState] = ctx.storage.memory("timer-travel-state", {
      initial: {
        snapshotCount: 0,
        maxSnapshots: 20,
        activeSnapshotSeq: null as number | null,
      },
    });

    const unsubscribeEvents = rpc.events.on("timeline.updated", (event) => {
      const data = event.data as {
        reason?: string;
        snapshotCount?: number;
        maxSnapshots?: number;
        activeSnapshotSeq?: number | null;
      };
      setState((draft) => {
        if (typeof data.snapshotCount === "number") draft.snapshotCount = data.snapshotCount;
        if (typeof data.maxSnapshots === "number") draft.maxSnapshots = data.maxSnapshots;
        if (data.activeSnapshotSeq !== undefined) draft.activeSnapshotSeq = data.activeSnapshotSeq;
      });
    });

    let dialogFlowActive = false;

    async function runGuardedDialog(flow: () => Promise<void>): Promise<void> {
      if (dialogFlowActive) return;
      dialogFlowActive = true;
      try {
        await flow();
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Error inesperado: ${formatError(err)}`,
          variant: "error",
        });
      } finally {
        dialogFlowActive = false;
      }
    }

    async function fetchStatus(): Promise<TimelineStatus> {
      const raw = await rpc.status({}, callOptions());
      const status = raw as unknown as TimelineStatus;
      setState((draft) => {
        draft.snapshotCount = status.stats.snapshotCount;
        draft.maxSnapshots = status.config.maxSnapshots;
        draft.activeSnapshotSeq = status.activeSnapshotSeq;
      });
      return status;
    }

    async function fetchQuickCountsWarmup(): Promise<void> {
      if (typeof rpcAny.quickCounts === "function") {
        const counts = (await rpc.quickCounts({}, callOptions())) as unknown as QuickTimelineCounts;
        setState((draft) => {
          draft.snapshotCount = counts.snapshotCount;
          draft.maxSnapshots = counts.maxSnapshots;
          draft.activeSnapshotSeq = counts.activeSnapshotSeq;
        });
        return;
      }
      await fetchStatus();
    }

    async function loadConfigDialogState(
      initialStatus?: TimelineStatus,
    ): Promise<ConfigDialogState> {
      if (initialStatus) {
        return {
          config: initialStatus.config,
          snapshotCount: initialStatus.stats.snapshotCount,
          diskBytes: initialStatus.stats.diskBytes,
          blobCount: initialStatus.stats.blobCount,
          storageDir: initialStatus.stats.storageDir,
        };
      }
      if (typeof rpcAny.metadataStatus === "function") {
        const meta = (await rpc.metadataStatus({}, callOptions())) as unknown as MetadataStatus;
        setState((draft) => {
          draft.snapshotCount = meta.snapshots.length;
          draft.maxSnapshots = meta.config.maxSnapshots;
          const active = meta.snapshots.find((s) => s.id === meta.activeSnapshotId);
          draft.activeSnapshotSeq = active?.seq ?? meta.snapshots[0]?.seq ?? null;
        });
        return {
          config: meta.config,
          snapshotCount: meta.snapshots.length,
          diskBytes: null,
          blobCount: null,
          storageDir: meta.storageDir,
        };
      }
      const status = await fetchStatus();
      return {
        config: status.config,
        snapshotCount: status.stats.snapshotCount,
        diskBytes: status.stats.diskBytes,
        blobCount: status.stats.blobCount,
        storageDir: status.stats.storageDir,
      };
    }

    async function createSnapshotFlow(inlineLabel?: string): Promise<boolean> {
      let label = inlineLabel?.trim();
      if (!label) {
        const entered = await ctx.ui.dialog.prompt({
          title: "Timer Travel: Guardar Snapshot Manual",
          description:
            "Escribe una nota corta para identificar este punto en el tiempo (deja vacío para usar el nombre automático).",
          placeholder: "Ej: Antes de refactorizar autenticación",
        });
        if (entered === undefined) return false;
        label = entered.trim() || "Checkpoint manual";
      }

      const safeLabel =
        redactSensitiveText(sanitizeTerminalText(label))
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_LABEL_LENGTH) || "Checkpoint manual";

      try {
        const result = (await rpc.capture(
          { label: safeLabel, force: true },
          callOptions(),
        )) as unknown as CaptureResult;
        if (result.snapshot) {
          const evictedText =
            result.evictedCount > 0
              ? ` (${result.evictedCount} antiguo(s) rotado(s) por límite)`
              : "";
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `Snapshot #${result.snapshot.seq} guardado: "${cleanSingleLine(result.snapshot.label)}"${evictedText}`,
            variant: "success",
            duration: 3500,
          });
          return true;
        }
        return false;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo guardar el snapshot: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }
    }

    async function showSnapshotDiff(snapshot: SnapshotSummary): Promise<void> {
      try {
        const report = (await rpc.diff(
          { snapshotId: snapshot.id },
          callOptions(),
        )) as unknown as SnapshotDiffReport;
        await ctx.ui.dialog.alert({
          title: `Cambios: #${snapshot.seq} vs Versión Actual`,
          message: buildDiffAlertMessage(report),
        });
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo calcular el diff: ${formatError(err)}`,
          variant: "error",
        });
      }
    }

    async function confirmAndRewind(
      snapshot: SnapshotSummary,
      config: TimerTravelConfig,
    ): Promise<boolean> {
      let report: SnapshotDiffReport;
      try {
        report = (await rpc.diff(
          { snapshotId: snapshot.id },
          callOptions(),
        )) as unknown as SnapshotDiffReport;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Error al preparar rebobinado: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }

      const confirmed = await ctx.ui.dialog.confirm({
        title: `Rebobinar al Snapshot #${snapshot.seq}`,
        message: buildRewindConfirmMessage(snapshot, report, config.saveBeforeRewind),
        label: {
          confirm: `Rebobinar a #${snapshot.seq}`,
          cancel: "Cancelar",
        },
      });

      if (!confirmed) return false;

      try {
        const res = (await rpc.restore(
          { snapshotId: snapshot.id },
          callOptions(),
        )) as unknown as RewindResult;
        const safetyNote = res.safetySnapshot
          ? ` (respaldo #${res.safetySnapshot.seq} guardado)`
          : "";
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Rebobinado a #${res.targetSnapshot.seq}: ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados${safetyNote}`,
          variant: "success",
          duration: 4500,
        });
        return true;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Error al rebobinar: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }
    }

    async function confirmAndDeleteSnapshot(snapshot: SnapshotSummary): Promise<boolean> {
      const ok = await ctx.ui.dialog.confirm({
        title: `Eliminar Snapshot #${snapshot.seq}`,
        message: `¿Eliminar permanentemente "#${snapshot.seq} ${cleanSingleLine(snapshot.label)}"?\nLos archivos en tu proyecto actual NO se modificarán.`,
        label: { confirm: "Eliminar", cancel: "Cancelar" },
      });
      if (!ok) return false;

      try {
        await rpc.deleteSnapshot({ snapshotId: snapshot.id }, callOptions());
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Snapshot #${snapshot.seq} eliminado.`,
          variant: "info",
        });
        return true;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo eliminar: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }
    }

    async function confirmAndClearAll(count: number): Promise<boolean> {
      const ok = await ctx.ui.dialog.confirm({
        title: "Vaciar Historial de Timer Travel",
        message: `¿Eliminar los ${count} snapshot(s) guardados de este proyecto?\nEsto libera espacio en disco y NO modifica los archivos actuales ni tu Git.`,
        label: { confirm: "Vaciar historial", cancel: "Cancelar" },
      });
      if (!ok) return false;

      try {
        const res = (await rpc.clearAll({}, callOptions())) as { clearedCount: number };
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Historial limpiado (${res.clearedCount} snapshot(s) eliminados).`,
          variant: "info",
        });
        return true;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo limpiar: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }
    }

    async function applyConfigUpdate(
      state: ConfigDialogState,
      patch: TimerTravelConfigPatch,
      toastOnSuccess?: (res: { config: TimerTravelConfig; evictedCount: number }) => {
        message: string;
        variant: "success" | "info";
      } | null,
    ): Promise<boolean> {
      try {
        const res = (await rpc.updateConfig(patch, callOptions())) as unknown as {
          config: TimerTravelConfig;
          evictedCount: number;
        };
        state.config = res.config;
        if (typeof res.evictedCount === "number" && res.evictedCount > 0) {
          state.snapshotCount = Math.max(0, state.snapshotCount - res.evictedCount);
        }
        setState((draft) => {
          draft.maxSnapshots = res.config.maxSnapshots;
          draft.snapshotCount = state.snapshotCount;
        });
        const toast = toastOnSuccess?.(res);
        if (toast) {
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: toast.message,
            variant: toast.variant,
          });
        }
        return true;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo actualizar la configuración: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }
    }

    async function pickMaxSnapshots(state: ConfigDialogState): Promise<boolean> {
      const current = state.config.maxSnapshots;
      type LimitValue =
        | { readonly type: "preset"; readonly value: number }
        | { readonly type: "custom" };
      const options: DialogSelectOption<LimitValue>[] = [
        ...SNAPSHOT_PRESETS.map((preset) => ({
          title: preset.label,
          description: preset.description,
          footer: preset.maxSnapshots === current ? "ACTUAL" : undefined,
          value: { type: "preset" as const, value: preset.maxSnapshots },
        })),
        {
          title: `Valor personalizado (${MIN_SNAPSHOTS} - ${MAX_SNAPSHOTS})...`,
          description:
            "Define manualmente cuántos snapshots máximos conservar según tu memoria y disco",
          value: { type: "custom" as const },
        },
      ];

      const chosen = await ctx.ui.dialog.select<LimitValue>({
        title: `Límite Máximo de Snapshots (actual: ${current})`,
        placeholder: "Selecciona un perfil o ingresa un número personalizado...",
        options,
      });
      if (!chosen) return false;

      let nextLimit: number;
      if (chosen.type === "preset") {
        nextLimit = chosen.value;
      } else {
        const raw = await ctx.ui.dialog.prompt({
          title: "Límite Personalizado de Snapshots",
          description: `Ingresa un número entero entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}:`,
          placeholder: String(current),
          value: String(current),
        });
        if (raw === undefined) return false;
        const trimmed = raw.trim();
        if (!STRICT_INT_RE.test(trimmed)) {
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `Valor inválido. Ingresa un número entero entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}.`,
            variant: "warning",
          });
          return false;
        }
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isSafeInteger(parsed) || parsed < MIN_SNAPSHOTS || parsed > MAX_SNAPSHOTS) {
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `Valor inválido. Ingresa un número entero entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}.`,
            variant: "warning",
          });
          return false;
        }
        nextLimit = parsed;
      }

      return applyConfigUpdate(state, { maxSnapshots: nextLimit }, (res) => {
        const pruned =
          res.evictedCount > 0
            ? ` (${res.evictedCount} snapshot(s) antiguos eliminados para ajustar el límite)`
            : "";
        return {
          message: `Límite actualizado a ${res.config.maxSnapshots} snapshots${pruned}.`,
          variant: "success",
        };
      });
    }

    async function openConfigDialog(initialStatus?: TimelineStatus): Promise<boolean> {
      let state: ConfigDialogState;
      try {
        state = await loadConfigDialogState(initialStatus);
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo leer la configuración: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }

      let changed = false;

      while (true) {
        const { config } = state;
        const diskInfo =
          state.diskBytes !== null && state.blobCount !== null
            ? ` (${formatBytes(state.diskBytes)} en disco, ${state.blobCount} blobs únicos)`
            : "";
        const ignoreDisplay =
          config.ignore.length > 0
            ? cleanSingleLine(config.ignore.join(", "), 180)
            : "Ninguno configurado (ej: *.log, tmp/, assets/*.mp4)";

        const options: DialogSelectOption<ConfigChoice>[] = [
          {
            title: `Límite máximo de snapshots: ${config.maxSnapshots}`,
            description: `Actualmente guardados: ${state.snapshotCount}/${config.maxSnapshots}${diskInfo}`,
            footer: "Cambiar",
            category: "Memoria y Retención",
            value: "maxSnapshots",
          },
          {
            title: `Tamaño máximo por archivo: ${config.maxFileSizeMB} MB`,
            description:
              "Archivos más grandes se omiten automáticamente para mantener velocidad y baja memoria",
            footer: "Editar",
            category: "Memoria y Retención",
            value: "maxFileSizeMB",
          },
          {
            title: `Captura automática antes de cada acción: ${config.autoCapture ? "ACTIVA" : "PAUSADA"}`,
            description:
              "Guarda un snapshot automáticamente antes de editar archivos o ejecutar comandos",
            footer: config.autoCapture ? "ON" : "OFF",
            category: "Automatización",
            value: "toggleAutoCapture",
          },
          {
            title: `Capturar antes de cada prompt: ${config.captureBeforePrompt ? "ACTIVA" : "DESACTIVADA"}`,
            description:
              "Respalda tus cambios manuales previos justo antes de que el agente procese tu solicitud",
            footer: config.captureBeforePrompt ? "ON" : "OFF",
            category: "Automatización",
            value: "toggleCaptureBeforePrompt",
          },
          {
            title: `Respaldo automático antes de rebobinar: ${config.saveBeforeRewind ? "ACTIVO" : "DESACTIVADO"}`,
            description:
              "Guarda el estado actual antes de viajar a otro snapshot para poder volver adelante sin perder nada",
            footer: config.saveBeforeRewind ? "ON" : "OFF",
            category: "Seguridad",
            value: "toggleSaveBeforeRewind",
          },
          {
            title: `Respetar .gitignore: ${config.respectGitignore ? "SÍ" : "NO"}`,
            description: "Omite archivos ignorados por Git (además de .git, node_modules, dist, etc.)",
            footer: config.respectGitignore ? "ON" : "OFF",
            category: "Filtros",
            value: "toggleRespectGitignore",
          },
          {
            title: `Patrones ignorados adicionales (${config.ignore.length})`,
            description: ignoreDisplay,
            footer: "Editar",
            category: "Filtros",
            value: "editIgnore",
          },
          {
            title: `Vaciar todos los snapshots (${state.snapshotCount})`,
            description: `Almacenamiento externo: ${cleanSingleLine(state.storageDir, 220)}`,
            category: "Mantenimiento",
            disabled: state.snapshotCount === 0,
            value: "clearAll",
          },
          {
            title: "← Volver",
            category: "Mantenimiento",
            value: "done",
          },
        ];

        const choice = await ctx.ui.dialog.select<ConfigChoice>({
          title: "Timer Travel — Configuración",
          placeholder: "Selecciona una opción para configurar...",
          options,
        });

        if (!choice || choice === "done") return changed;

        if (choice === "maxSnapshots") {
          if (await pickMaxSnapshots(state)) changed = true;
        } else if (choice === "toggleAutoCapture") {
          const next = !config.autoCapture;
          if (
            await applyConfigUpdate(state, { autoCapture: next }, () => ({
              message: next ? "Captura automática ACTIVADA." : "Captura automática PAUSADA.",
              variant: "info",
            }))
          ) {
            changed = true;
          }
        } else if (choice === "toggleCaptureBeforePrompt") {
          if (await applyConfigUpdate(state, { captureBeforePrompt: !config.captureBeforePrompt })) {
            changed = true;
          }
        } else if (choice === "toggleSaveBeforeRewind") {
          if (await applyConfigUpdate(state, { saveBeforeRewind: !config.saveBeforeRewind })) {
            changed = true;
          }
        } else if (choice === "toggleRespectGitignore") {
          if (await applyConfigUpdate(state, { respectGitignore: !config.respectGitignore })) {
            changed = true;
          }
        } else if (choice === "maxFileSizeMB") {
          const raw = await ctx.ui.dialog.prompt({
            title: "Tamaño Máximo por Archivo (MB)",
            description: `Ingresa un número entre ${MIN_FILE_SIZE_MB} y ${MAX_FILE_SIZE_MB} MB:`,
            value: String(config.maxFileSizeMB),
          });
          if (raw !== undefined) {
            const trimmed = raw.trim();
            const parsed = STRICT_DECIMAL_RE.test(trimmed) ? Number.parseFloat(trimmed) : Number.NaN;
            if (Number.isFinite(parsed) && parsed >= MIN_FILE_SIZE_MB && parsed <= MAX_FILE_SIZE_MB) {
              if (
                await applyConfigUpdate(state, { maxFileSizeMB: parsed }, (res) => ({
                  message: `Límite por archivo actualizado a ${res.config.maxFileSizeMB} MB.`,
                  variant: "success",
                }))
              ) {
                changed = true;
              }
            } else {
              ctx.ui.toast.show({
                title: "Timer Travel",
                message: `Valor inválido (${MIN_FILE_SIZE_MB}-${MAX_FILE_SIZE_MB} MB).`,
                variant: "warning",
              });
            }
          }
        } else if (choice === "editIgnore") {
          const raw = await ctx.ui.dialog.prompt({
            title: "Patrones Ignorados Adicionales",
            description: `Separados por comas (máximo ${MAX_IGNORE_PATTERNS} patrones, ej: *.log, tmp/, data/*.csv):`,
            value: config.ignore.join(", "),
          });
          if (raw !== undefined) {
            const items = Array.from(
              new Set(
                raw
                  .split(",")
                  .map((s) => sanitizeTerminalText(s).trim())
                  .filter((s) => s.length > 0 && s.length <= MAX_IGNORE_PATTERN_LENGTH),
              ),
            ).slice(0, MAX_IGNORE_PATTERNS);
            if (
              await applyConfigUpdate(state, { ignore: items }, (res) => ({
                message: `Patrones ignorados actualizados (${res.config.ignore.length}).`,
                variant: "success",
              }))
            ) {
              changed = true;
            }
          }
        } else if (choice === "clearAll") {
          const cleared = await confirmAndClearAll(state.snapshotCount);
          if (cleared) {
            state.snapshotCount = 0;
            state.diskBytes = 0;
            state.blobCount = 0;
            changed = true;
          }
        }
      }
    }

    async function openSnapshotActions(
      snapshot: SnapshotSummary,
      config: TimerTravelConfig,
    ): Promise<"done" | "refresh" | "unchanged"> {
      while (true) {
        const action = await ctx.ui.dialog.select<SnapshotActionChoice>({
          title: `Snapshot #${snapshot.seq} — ${cleanSingleLine(snapshot.label)}`,
          placeholder: "¿Qué deseas hacer con este snapshot?",
          options: [
            {
              title: `⏪ Rebobinar workspace a #${snapshot.seq}`,
              description: config.saveBeforeRewind
                ? "Restaura los archivos a esta versión (guarda respaldo automático del estado actual)"
                : "Restaura los archivos exactamente a esta versión",
              value: "rewind",
            },
            {
              title: "🔍 Ver diferencias contra la versión actual",
              description: "Inspecciona archivo por archivo qué cambiaría antes de rebobinar",
              value: "diff",
            },
            {
              title: "✕ Eliminar este snapshot",
              description: "Borra solo este punto del historial de Timer Travel",
              value: "delete",
            },
            {
              title: "← Volver al Timeline",
              value: "back",
            },
          ],
        });

        if (!action || action === "back") return "unchanged";
        if (action === "rewind") {
          const didRewind = await confirmAndRewind(snapshot, config);
          return didRewind ? "done" : "unchanged";
        }
        if (action === "diff") {
          await showSnapshotDiff(snapshot);
          continue;
        }
        if (action === "delete") {
          const deleted = await confirmAndDeleteSnapshot(snapshot);
          return deleted ? "refresh" : "unchanged";
        }
        return "unchanged";
      }
    }

    async function openTimeline(): Promise<void> {
      let cachedStatus: TimelineStatus | null = null;
      let needsRefresh = true;

      while (true) {
        if (needsRefresh || !cachedStatus) {
          try {
            cachedStatus = await fetchStatus();
            needsRefresh = false;
          } catch (err) {
            ctx.ui.toast.show({
              title: "Timer Travel",
              message: `No se pudo conectar con el motor de snapshots: ${formatError(err)}`,
              variant: "error",
            });
            return;
          }
        }

        const status = cachedStatus;
        const liveTitle = status.liveDirty
          ? `● VERSIÓN ACTUAL (modificada: ${formatDiffBadge(status.liveChanges)})`
          : status.activeSnapshotSeq
            ? `● VERSIÓN ACTUAL (sincronizada con #${status.activeSnapshotSeq})`
            : "● VERSIÓN ACTUAL (sin snapshots aún)";

        const skippedNotice =
          status.skippedLargeFiles > 0
            ? ` • ⚠ ${status.skippedLargeFiles} archivo(s) > ${status.config.maxFileSizeMB} MB omitido(s)`
            : "";

        const liveDesc = status.config.autoCapture
          ? `Auto-captura ACTIVA • ${status.stats.snapshotCount}/${status.config.maxSnapshots} snapshots • ${formatBytes(status.stats.diskBytes)} en disco${skippedNotice} • Enter para guardar checkpoint`
          : `Auto-captura PAUSADA • ${status.stats.snapshotCount}/${status.config.maxSnapshots} snapshots${skippedNotice} • Enter para guardar checkpoint`;

        const options: DialogSelectOption<TimelineChoice>[] = [
          {
            title: liveTitle,
            description: liveDesc,
            footer: status.liveDirty ? "EN VIVO*" : "EN VIVO",
            category: "Estado Actual",
            value: { kind: "live" },
          },
        ];

        let currentChoice: TimelineChoice | undefined = options[0]?.value;

        for (const snap of status.snapshots) {
          const isActive = snap.id === status.activeSnapshotId;
          const choice: TimelineChoice = { kind: "snapshot", snapshot: snap };
          if (isActive && !status.liveDirty) {
            currentChoice = choice;
          }
          options.push({
            title: `${isActive ? "▶ " : "  "}#${snap.seq}  ${cleanSingleLine(snap.label)}`,
            description: `[${formatTriggerBadge(snap.trigger)}] ${formatClockTime(snap.createdAt)} (${formatRelativeTime(snap.createdAt)}) • ${snap.fileCount} archivos • ${formatDiffBadge(snap.diffFromPrevious)}`,
            footer: isActive ? "ACTIVO" : formatBytes(snap.totalBytes),
            category: `Historial de Snapshots (${status.stats.snapshotCount}/${status.config.maxSnapshots})`,
            value: choice,
          });
        }

        options.push(
          {
            title: "+ Guardar nuevo snapshot manual",
            description: "Crea un punto de restauración con nombre personalizado",
            category: "Acciones y Configuración",
            value: { kind: "create" },
          },
          {
            title: `⚙ Configurar Timer Travel (límite: ${status.config.maxSnapshots} snapshots)`,
            description:
              "Ajusta cuántos snapshots guardar según tu memoria, auto-captura y filtros",
            category: "Acciones y Configuración",
            value: { kind: "config" },
          },
        );

        if (status.stats.snapshotCount > 0) {
          options.push({
            title: `✕ Vaciar historial (${status.stats.snapshotCount} snapshots)`,
            description: "Libera almacenamiento sin tocar tus archivos ni Git",
            category: "Acciones y Configuración",
            value: { kind: "clear" },
          });
        }

        let deferredAction: (() => Promise<boolean>) | null = null;

        const selected = await ctx.ui.dialog.select<TimelineChoice>({
          title: `⏱ Timer Travel — Timeline (${status.stats.snapshotCount}/${status.config.maxSnapshots})`,
          placeholder: "Busca por nombre, #número o acción... (Enter para abrir/rebobinar)",
          options,
          current: currentChoice,
          actions: [
            {
              bind: "ctrl+d",
              title: "Diff",
              side: "left",
              selection: "required",
              onTrigger: (value) => {
                if (value.kind === "snapshot") {
                  deferredAction = async () => {
                    await showSnapshotDiff(value.snapshot);
                    return false;
                  };
                  ctx.ui.dialog.clear();
                }
              },
            },
            {
              bind: "ctrl+n",
              title: "Nuevo",
              side: "right",
              selection: "none",
              onTrigger: () => {
                deferredAction = () => createSnapshotFlow();
                ctx.ui.dialog.clear();
              },
            },
            {
              bind: "ctrl+g",
              title: "Config",
              side: "right",
              selection: "none",
              onTrigger: () => {
                deferredAction = () => openConfigDialog(status);
                ctx.ui.dialog.clear();
              },
            },
            {
              bind: "ctrl+x",
              title: "Eliminar",
              side: "left",
              selection: "required",
              onTrigger: (value) => {
                if (value.kind === "snapshot") {
                  deferredAction = () => confirmAndDeleteSnapshot(value.snapshot);
                  ctx.ui.dialog.clear();
                }
              },
            },
          ],
        });

        if (deferredAction) {
          const actionToRun: () => Promise<boolean> = deferredAction;
          deferredAction = null;
          const mutated = await actionToRun();
          if (mutated) needsRefresh = true;
          continue;
        }

        if (!selected) return;

        if (selected.kind === "live" || selected.kind === "create") {
          if (await createSnapshotFlow()) needsRefresh = true;
          continue;
        }
        if (selected.kind === "config") {
          if (await openConfigDialog(status)) needsRefresh = true;
          continue;
        }
        if (selected.kind === "clear") {
          if (await confirmAndClearAll(status.stats.snapshotCount)) needsRefresh = true;
          continue;
        }
        if (selected.kind === "snapshot") {
          const outcome = await openSnapshotActions(selected.snapshot, status.config);
          if (outcome === "done") return;
          if (outcome === "refresh") needsRefresh = true;
          continue;
        }
      }
    }

    async function quickUndoFlow(): Promise<void> {
      let status: TimelineStatus;
      try {
        status = await fetchStatus();
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Error al consultar snapshots: ${formatError(err)}`,
          variant: "error",
        });
        return;
      }

      if (status.snapshots.length === 0) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: "Todavía no hay snapshots guardados para rebobinar.",
          variant: "warning",
        });
        return;
      }

      const activeIdx = status.activeSnapshotId
        ? status.snapshots.findIndex((s) => s.id === status.activeSnapshotId)
        : 0;

      const target =
        status.liveDirty && activeIdx >= 0 && status.snapshots[activeIdx]
          ? status.snapshots[activeIdx]
          : status.snapshots[activeIdx >= 0 ? activeIdx + 1 : 1];

      if (!target) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: "Ya estás en el snapshot más antiguo disponible.",
          variant: "info",
        });
        return;
      }

      await confirmAndRewind(target, status.config);
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "timer-travel.open",
          title: "Timer Travel: Abrir Timeline",
          description:
            "Muestra la versión actual y los snapshots guardados para inspeccionar o rebobinar al instante",
          group: "Timer Travel",
          palette: true,
          suggested: true,
          bind: "alt+t",
          slash: {
            name: "tt",
            aliases: ["timer-travel", "rewind", "snapshots", "timer-traveler"],
          },
          run: () => runGuardedDialog(() => openTimeline()),
        },
        {
          id: "timer-travel.snapshot",
          title: "Timer Travel: Guardar Snapshot Manual",
          description: "Crea un checkpoint instantáneo del estado actual sin tocar Git",
          group: "Timer Travel",
          palette: true,
          bind: false,
          slash: {
            name: "snapshot",
            aliases: ["timer-save", "checkpoint"],
            arguments: true,
          },
          run: (input) =>
            runGuardedDialog(async () => {
              await createSnapshotFlow(input);
            }),
        },
        {
          id: "timer-travel.undo",
          title: "Timer Travel: Rebobinar al Anterior (Quick Undo)",
          description: "Vuelve rápidamente al snapshot anterior con confirmación y respaldo",
          group: "Timer Travel",
          palette: true,
          bind: "alt+u",
          slash: {
            name: "timer-undo",
            aliases: ["tt-undo", "undo-snapshot"],
          },
          run: () => runGuardedDialog(() => quickUndoFlow()),
        },
        {
          id: "timer-travel.config",
          title: "Timer Travel: Configurar Límite y Opciones",
          description:
            "Configura cuántos snapshots guardar según tu memoria, auto-captura y filtros",
          group: "Timer Travel",
          palette: true,
          bind: false,
          slash: {
            name: "timer-config",
            aliases: ["tt-config", "tt-settings"],
          },
          run: () =>
            runGuardedDialog(async () => {
              await openConfigDialog();
            }),
        },
      ],
    }));

    // Warm up initial snapshot count quietly using lightweight quickCounts when supported
    void fetchQuickCountsWarmup().catch(() => {});

    return () => {
      unsubscribeEvents();
    };
  },
};

export default plugin;
