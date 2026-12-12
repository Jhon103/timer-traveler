import type { DialogSelectOption } from "@opencode/plugin/tui/context";
import type { Definition as TuiPluginDefinition } from "@opencode/plugin/tui/plugin";
import {
  MAX_DISK_MB,
  MAX_FILE_SIZE_MB,
  MAX_SNAPSHOTS,
  MIN_FILE_SIZE_MB,
  MIN_SNAPSHOTS,
  SNAPSHOT_PRESETS,
  SUPPORTS_ZSTD,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
  type CaptureResult,
  type CompressionMode,
  type DoctorReport,
  type OptimizeResult,
  type RewindResult,
  type SnapshotDiffReport,
  type SnapshotSummary,
  type TimelineStatus,
  type TimerTravelConfig,
} from "../../core/index.js";
import { TimerTravelRpc } from "./rpc.js";

type TimelineChoice =
  | { readonly kind: "live" }
  | { readonly kind: "snapshot"; readonly snapshot: SnapshotSummary }
  | { readonly kind: "create" }
  | { readonly kind: "config" }
  | { readonly kind: "clear" };

type SnapshotActionChoice = "rewind" | "partial" | "pin" | "diff" | "delete" | "back";

type ConfigChoice =
  | "maxSnapshots"
  | "maxDiskMB"
  | "compression"
  | "toggleSensitive"
  | "toggleAutoCapture"
  | "toggleCaptureBeforePrompt"
  | "toggleSaveBeforeRewind"
  | "maxFileSizeMB"
  | "toggleRespectGitignore"
  | "editIgnore"
  | "optimize"
  | "doctor"
  | "clearAll"
  | "done";

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

function buildDiffAlertMessage(report: SnapshotDiffReport): string {
  if (report.counts.total === 0) {
    return `Sin diferencias entre "${report.baseLabel}" y "${report.targetLabel}".`;
  }

  const header = [
    `Base:   ${report.baseLabel}`,
    `Actual: ${report.targetLabel}`,
    `Resumen: ${formatDiffBadge(report.counts)} (${report.counts.total} archivo(s))`,
    "",
  ];

  const blocks: string[] = [];
  for (const file of report.files.slice(0, 12)) {
    const icon =
      file.status === "added" ? "[+]" : file.status === "deleted" ? "[-]" : "[~]";
    const snippet = file.preview
      ? file.preview
          .split("\n")
          .slice(0, 6)
          .map((l) => `    ${l}`)
          .join("\n")
      : "";
    blocks.push(snippet ? `${icon} ${file.path}\n${snippet}` : `${icon} ${file.path}`);
  }

  if (report.counts.total > 12) {
    blocks.push(`... y ${report.counts.total - 12} archivo(s) más.`);
  }

  return [...header, ...blocks].join("\n");
}

function buildRewindConfirmMessage(
  snapshot: SnapshotSummary,
  diff: SnapshotDiffReport,
  saveBeforeRewind: boolean,
): string {
  const lines = [
    `Objetivo: #${snapshot.seq} — ${snapshot.label}`,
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
    const previewFiles = diff.files.slice(0, 8).map((f) => {
      if (f.status === "added") return `  - eliminar: ${f.path}`;
      if (f.status === "deleted") return `  + recrear:  ${f.path}`;
      return `  ~ restaurar: ${f.path}`;
    });
    lines.push(...previewFiles);
    if (diff.counts.total > 8) {
      lines.push(`  ... y ${diff.counts.total - 8} archivo(s) más.`);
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

      try {
        const result = (await rpc.capture(
          { label, force: true },
          callOptions(),
        )) as unknown as CaptureResult;
        if (result.snapshot) {
          const evictedText =
            result.evictedCount > 0
              ? ` (${result.evictedCount} antiguo(s) rotado(s) por límite)`
              : "";
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `Snapshot #${result.snapshot.seq} guardado: "${result.snapshot.label}"${evictedText}`,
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
        message: `¿Eliminar permanentemente "#${snapshot.seq} ${snapshot.label}"?\nLos archivos en tu proyecto actual NO se modificarán.`,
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

    async function pickMaxSnapshots(current: number): Promise<void> {
      type LimitValue = { readonly type: "preset"; readonly value: number } | { readonly type: "custom" };
      const options: DialogSelectOption<LimitValue>[] = [
        ...SNAPSHOT_PRESETS.map((preset) => ({
          title: preset.label,
          description: preset.description,
          footer: preset.maxSnapshots === current ? "ACTUAL" : undefined,
          value: { type: "preset" as const, value: preset.maxSnapshots },
        })),
        {
          title: `Valor personalizado (${MIN_SNAPSHOTS} - ${MAX_SNAPSHOTS})...`,
          description: "Define manualmente cuántos snapshots máximos conservar según tu memoria y disco",
          value: { type: "custom" as const },
        },
      ];

      const chosen = await ctx.ui.dialog.select<LimitValue>({
        title: `Límite Máximo de Snapshots (actual: ${current})`,
        placeholder: "Selecciona un perfil o ingresa un número personalizado...",
        options,
      });
      if (!chosen) return;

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
        if (raw === undefined) return;
        const parsed = Number.parseInt(raw.trim(), 10);
        if (!Number.isFinite(parsed) || parsed < MIN_SNAPSHOTS || parsed > MAX_SNAPSHOTS) {
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `Valor inválido. Ingresa un número entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}.`,
            variant: "warning",
          });
          return;
        }
        nextLimit = parsed;
      }

      try {
        const res = (await rpc.updateConfig(
          { maxSnapshots: nextLimit },
          callOptions(),
        )) as unknown as { config: TimerTravelConfig; evictedCount: number };
        const pruned =
          res.evictedCount > 0
            ? ` (${res.evictedCount} snapshot(s) antiguos eliminados para ajustar el límite)`
            : "";
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Límite actualizado a ${res.config.maxSnapshots} snapshots${pruned}.`,
          variant: "success",
        });
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo actualizar el límite: ${formatError(err)}`,
          variant: "error",
        });
      }
    }

    async function openConfigDialog(): Promise<void> {
      while (true) {
        let status: TimelineStatus;
        try {
          status = await fetchStatus();
        } catch (err) {
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `No se pudo leer la configuración: ${formatError(err)}`,
            variant: "error",
          });
          return;
        }

        const { config, stats } = status;
        const options: DialogSelectOption<ConfigChoice>[] = [
          {
            title: `Límite máximo de snapshots: ${config.maxSnapshots}`,
            description: `Actualmente guardados: ${stats.snapshotCount}/${config.maxSnapshots} (${formatBytes(stats.diskBytes)} en disco, ${stats.blobCount} blobs únicos)`,
            footer: "Cambiar",
            category: "Memoria y Retención",
            value: "maxSnapshots",
          },
          {
            title: `Límite máximo en disco: ${config.maxDiskMB > 0 ? `${config.maxDiskMB} MB` : "Sin límite"}`,
            description: "Rota automáticamente snapshots no fijados si el almacén supera este tamaño en disco",
            footer: "Editar",
            category: "Memoria y Retención",
            value: "maxDiskMB",
          },
          {
            title: `Compresión de snapshots: ${config.compression.toUpperCase()}`,
            description: SUPPORTS_ZSTD
              ? "Auto elige Zstd para texto/código y omite archivos ya comprimidos (PNG, ZIP, MP4)"
              : "Auto elige Brotli para texto/código y omite archivos ya comprimidos (PNG, ZIP, MP4)",
            footer: "Cambiar",
            category: "Memoria y Retención",
            value: "compression",
          },
          {
            title: `Tamaño máximo por archivo: ${config.maxFileSizeMB} MB`,
            description: "Archivos más grandes se omiten automáticamente para mantener velocidad y baja memoria",
            footer: "Editar",
            category: "Memoria y Retención",
            value: "maxFileSizeMB",
          },
          {
            title: `Proteger archivos sensibles (.env, claves, credenciales): ${config.excludeSensitiveFiles ? "ACTIVO" : "DESACTIVADO"}`,
            description: "Excluye automáticamente .env, *.pem, *.key, id_rsa y credenciales para evitar fugas",
            footer: config.excludeSensitiveFiles ? "ON" : "OFF",
            category: "Seguridad",
            value: "toggleSensitive",
          },
          {
            title: `Respaldo automático antes de rebobinar: ${config.saveBeforeRewind ? "ACTIVO" : "DESACTIVADO"}`,
            description: "Guarda el estado actual antes de viajar a otro snapshot para poder volver adelante sin perder nada",
            footer: config.saveBeforeRewind ? "ON" : "OFF",
            category: "Seguridad",
            value: "toggleSaveBeforeRewind",
          },
          {
            title: `Captura automática antes de cada acción: ${config.autoCapture ? "ACTIVA" : "PAUSADA"}`,
            description: "Guarda un snapshot automáticamente antes de editar archivos o ejecutar comandos",
            footer: config.autoCapture ? "ON" : "OFF",
            category: "Automatización",
            value: "toggleAutoCapture",
          },
          {
            title: `Capturar antes de cada prompt: ${config.captureBeforePrompt ? "ACTIVA" : "DESACTIVADA"}`,
            description: "Respalda tus cambios manuales previos justo antes de que el agente procese tu solicitud",
            footer: config.captureBeforePrompt ? "ON" : "OFF",
            category: "Automatización",
            value: "toggleCaptureBeforePrompt",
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
            description:
              config.ignore.length > 0
                ? config.ignore.join(", ")
                : "Ninguno configurado (ej: *.log, tmp/, assets/*.mp4)",
            footer: "Editar",
            category: "Filtros",
            value: "editIgnore",
          },
          {
            title: "🗜 Optimizar y recomprimir almacén ahora",
            description: `Recomprime blobs existentes al modo '${config.compression}' y limpia huérfanos`,
            category: "Mantenimiento",
            disabled: stats.snapshotCount === 0,
            value: "optimize",
          },
          {
            title: "🩺 Verificar integridad y seguridad (Doctor)",
            description: "Valida firmas SHA-256 de todos los blobs, manifiestos y permisos del almacén",
            category: "Mantenimiento",
            value: "doctor",
          },
          {
            title: `Vaciar todos los snapshots (${stats.snapshotCount})`,
            description: `Almacenamiento externo: ${stats.storageDir}`,
            category: "Mantenimiento",
            disabled: stats.snapshotCount === 0,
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

        if (!choice || choice === "done") return;

        if (choice === "maxSnapshots") {
          await pickMaxSnapshots(config.maxSnapshots);
        } else if (choice === "maxDiskMB") {
          const raw = await ctx.ui.dialog.prompt({
            title: "Límite Máximo en Disco (MB)",
            description: `Ingresa 0 para sin límite, o un valor entre 1 y ${MAX_DISK_MB} MB:`,
            value: String(config.maxDiskMB),
          });
          if (raw !== undefined) {
            const parsed = Number.parseInt(raw.trim(), 10);
            if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_DISK_MB) {
              const res = (await rpc.updateConfig({ maxDiskMB: parsed }, callOptions())) as unknown as {
                config: TimerTravelConfig;
                evictedCount: number;
              };
              ctx.ui.toast.show({
                title: "Timer Travel",
                message:
                  res.config.maxDiskMB > 0
                    ? `Límite de disco: ${res.config.maxDiskMB} MB${res.evictedCount > 0 ? ` (${res.evictedCount} rotados)` : ""}.`
                    : "Límite de disco desactivado (sin límite).",
                variant: "success",
              });
            } else {
              ctx.ui.toast.show({
                title: "Timer Travel",
                message: `Valor inválido (0 a ${MAX_DISK_MB} MB).`,
                variant: "warning",
              });
            }
          }
        } else if (choice === "compression") {
          const mode = await ctx.ui.dialog.select<CompressionMode>({
            title: `Modo de Compresión (actual: ${config.compression})`,
            placeholder: "Elige el algoritmo de compresión para los blobs...",
            options: [
              {
                title: "auto (Recomendado)",
                description: SUPPORTS_ZSTD
                  ? "Usa Zstd para código/texto y omite archivos ya comprimidos (PNG, ZIP, MP4)"
                  : "Usa Brotli para código/texto y omite archivos ya comprimidos (PNG, ZIP, MP4)",
                footer: config.compression === "auto" ? "ACTUAL" : undefined,
                value: "auto",
              },
              {
                title: "zstd (Máxima velocidad + gran compresión)",
                description: SUPPORTS_ZSTD
                  ? "Disponible nativamente en tu versión de Node.js"
                  : "Fallback automático a Brotli en esta versión de Node.js",
                footer: config.compression === "zstd" ? "ACTUAL" : undefined,
                value: "zstd",
              },
              {
                title: "brotli (Máximo ahorro en código fuente)",
                description: "Excelente ratio de compresión en texto/TypeScript/JSON",
                footer: config.compression === "brotli" ? "ACTUAL" : undefined,
                value: "brotli",
              },
              {
                title: "gzip (Estándar clásico)",
                description: "Compatibilidad universal",
                footer: config.compression === "gzip" ? "ACTUAL" : undefined,
                value: "gzip",
              },
              {
                title: "none (Sin compresión)",
                description: "Máxima velocidad de escritura/lectura usando más disco",
                footer: config.compression === "none" ? "ACTUAL" : undefined,
                value: "none",
              },
            ],
          });
          if (mode) {
            await rpc.updateConfig({ compression: mode }, callOptions());
            ctx.ui.toast.show({
              title: "Timer Travel",
              message: `Compresión actualizada a '${mode}'. Usa 'Optimizar' para recomprimir blobs anteriores.`,
              variant: "success",
            });
          }
        } else if (choice === "toggleSensitive") {
          await rpc.updateConfig({ excludeSensitiveFiles: !config.excludeSensitiveFiles }, callOptions());
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: !config.excludeSensitiveFiles
              ? "Protección de archivos sensibles (.env/claves) ACTIVADA."
              : "Protección de archivos sensibles DESACTIVADA.",
            variant: "info",
          });
        } else if (choice === "toggleAutoCapture") {
          await rpc.updateConfig({ autoCapture: !config.autoCapture }, callOptions());
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: !config.autoCapture ? "Captura automática ACTIVADA." : "Captura automática PAUSADA.",
            variant: "info",
          });
        } else if (choice === "toggleCaptureBeforePrompt") {
          await rpc.updateConfig({ captureBeforePrompt: !config.captureBeforePrompt }, callOptions());
        } else if (choice === "toggleSaveBeforeRewind") {
          await rpc.updateConfig({ saveBeforeRewind: !config.saveBeforeRewind }, callOptions());
        } else if (choice === "toggleRespectGitignore") {
          await rpc.updateConfig({ respectGitignore: !config.respectGitignore }, callOptions());
        } else if (choice === "maxFileSizeMB") {
          const raw = await ctx.ui.dialog.prompt({
            title: "Tamaño Máximo por Archivo (MB)",
            description: `Ingresa un número entre ${MIN_FILE_SIZE_MB} y ${MAX_FILE_SIZE_MB} MB:`,
            value: String(config.maxFileSizeMB),
          });
          if (raw !== undefined) {
            const parsed = Number.parseFloat(raw.trim());
            if (Number.isFinite(parsed) && parsed >= MIN_FILE_SIZE_MB && parsed <= MAX_FILE_SIZE_MB) {
              await rpc.updateConfig({ maxFileSizeMB: parsed }, callOptions());
              ctx.ui.toast.show({
                title: "Timer Travel",
                message: `Límite por archivo actualizado a ${parsed} MB.`,
                variant: "success",
              });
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
            description: "Separados por comas (ejemplo: *.log, tmp/, data/*.csv):",
            value: config.ignore.join(", "),
          });
          if (raw !== undefined) {
            const items = raw
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await rpc.updateConfig({ ignore: items }, callOptions());
            ctx.ui.toast.show({
              title: "Timer Travel",
              message: `Patrones ignorados actualizados (${items.length}).`,
              variant: "success",
            });
          }
        } else if (choice === "optimize") {
          try {
            const res = (await rpc.optimize({}, callOptions())) as unknown as OptimizeResult;
            ctx.ui.toast.show({
              title: "Timer Travel — Optimización",
              message: `${res.blobsRecompressed} recomprimidos, ${res.orphansRemoved} huérfanos borrados. Disco: ${formatBytes(res.bytesBefore)} -> ${formatBytes(res.bytesAfter)} (ahorro: ${formatBytes(res.bytesSaved)}).`,
              variant: "success",
              duration: 5000,
            });
          } catch (err) {
            ctx.ui.toast.show({
              title: "Timer Travel",
              message: `Error al optimizar: ${formatError(err)}`,
              variant: "error",
            });
          }
        } else if (choice === "doctor") {
          try {
            const report = (await rpc.doctor({ repair: false }, callOptions())) as unknown as DoctorReport;
            if (report.healthy && report.orphanedBlobs === 0) {
              await ctx.ui.dialog.alert({
                title: "Timer Travel Doctor — Todo Sano",
                message: `Snapshots revisados: ${report.snapshotsChecked}\nBlobs verificados (SHA-256): ${report.blobsVerified}\nSin corrupción ni blobs huérfanos.`,
              });
            } else {
              const summaryLines = [
                `Snapshots revisados: ${report.snapshotsChecked}`,
                `Blobs verificados: ${report.blobsVerified}`,
                `Blobs faltantes: ${report.missingBlobs} | Corruptos: ${report.corruptBlobs} | Huérfanos: ${report.orphanedBlobs}`,
                "",
                ...report.issues.slice(0, 8).map((i) => `[${i.severity.toUpperCase()}] ${i.message}`),
              ];
              const shouldRepair = await ctx.ui.dialog.confirm({
                title: "Timer Travel Doctor — Hallazgos",
                message: summaryLines.join("\n") + "\n\n¿Deseas reparar y limpiar el almacén ahora?",
                label: { confirm: "Reparar ahora", cancel: "Cerrar" },
              });
              if (shouldRepair) {
                const repaired = (await rpc.doctor({ repair: true }, callOptions())) as unknown as DoctorReport;
                ctx.ui.toast.show({
                  title: "Timer Travel Doctor",
                  message: `Reparación completada (${repaired.repairedItems} elemento(s) corregidos).`,
                  variant: "success",
                });
              }
            }
          } catch (err) {
            ctx.ui.toast.show({
              title: "Timer Travel",
              message: `Error ejecutando Doctor: ${formatError(err)}`,
              variant: "error",
            });
          }
        } else if (choice === "clearAll") {
          await confirmAndClearAll(stats.snapshotCount);
        }
      }
    }

    async function openPartialRestoreFlow(snapshot: SnapshotSummary): Promise<boolean> {
      let report: SnapshotDiffReport;
      try {
        report = (await rpc.diff(
          { snapshotId: snapshot.id },
          callOptions(),
        )) as unknown as SnapshotDiffReport;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo leer diferencias: ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }

      if (report.files.length === 0) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No hay archivos distintos entre #${snapshot.seq} y la versión actual.`,
          variant: "info",
        });
        return false;
      }

      const filePath = await ctx.ui.dialog.select<string>({
        title: `Restaurar archivo específico desde #${snapshot.seq}`,
        placeholder: "Elige el archivo que deseas restaurar sin tocar el resto...",
        options: report.files.map((f) => ({
          title: f.path,
          description:
            f.status === "added"
              ? "Existe en actual pero no en este snapshot (se eliminaría)"
              : f.status === "deleted"
                ? "Falta en actual (se recrearía desde el snapshot)"
                : "Modificado (se restauraría la versión del snapshot)",
          footer: f.status.toUpperCase(),
          value: f.path,
        })),
      });

      if (!filePath) return false;

      const ok = await ctx.ui.dialog.confirm({
        title: `Restaurar solo "${filePath}"`,
        message: `¿Restaurar únicamente "${filePath}" al estado del snapshot #${snapshot.seq}?\nEl resto de los archivos del proyecto no se tocarán.`,
        label: { confirm: "Restaurar archivo", cancel: "Cancelar" },
      });
      if (!ok) return false;

      try {
        await rpc.restore({ snapshotId: snapshot.id, files: [filePath] }, callOptions());
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `Archivo "${filePath}" restaurado desde #${snapshot.seq}.`,
          variant: "success",
        });
        return true;
      } catch (err) {
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: `No se pudo restaurar "${filePath}": ${formatError(err)}`,
          variant: "error",
        });
        return false;
      }
    }

    async function openSnapshotActions(
      snapshot: SnapshotSummary,
      config: TimerTravelConfig,
    ): Promise<"done" | "refresh"> {
      const action = await ctx.ui.dialog.select<SnapshotActionChoice>({
        title: `Snapshot #${snapshot.seq}${snapshot.pinned ? " 📌" : ""} — ${snapshot.label}`,
        placeholder: "¿Qué deseas hacer con este snapshot?",
        options: [
          {
            title: `⏪ Rebobinar todo el workspace a #${snapshot.seq}`,
            description: config.saveBeforeRewind
              ? "Restaura los archivos a esta versión (guarda respaldo automático del estado actual)"
              : "Restaura los archivos exactamente a esta versión",
            value: "rewind",
          },
          {
            title: `📄 Restaurar solo un archivo específico de #${snapshot.seq}`,
            description: "Recupera un archivo puntual sin alterar el resto del proyecto",
            value: "partial",
          },
          {
            title: snapshot.pinned
              ? "📌 Desfijar snapshot (permitir rotación automática)"
              : "📌 Fijar snapshot (proteger contra eliminación por límite)",
            description: "Los snapshots fijados nunca se borran al alcanzar maxSnapshots o maxDiskMB",
            value: "pin",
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

      if (!action || action === "back") return "refresh";
      if (action === "rewind") {
        const didRewind = await confirmAndRewind(snapshot, config);
        return didRewind ? "done" : "refresh";
      }
      if (action === "partial") {
        await openPartialRestoreFlow(snapshot);
        return "refresh";
      }
      if (action === "pin") {
        const nextPinned = !snapshot.pinned;
        await rpc.pinSnapshot({ snapshotId: snapshot.id, pinned: nextPinned }, callOptions());
        ctx.ui.toast.show({
          title: "Timer Travel",
          message: nextPinned
            ? `Snapshot #${snapshot.seq} fijado (protegido contra rotación).`
            : `Snapshot #${snapshot.seq} desfijado.`,
          variant: "info",
        });
        return "refresh";
      }
      if (action === "diff") {
        await showSnapshotDiff(snapshot);
        return openSnapshotActions(snapshot, config);
      }
      if (action === "delete") {
        await confirmAndDeleteSnapshot(snapshot);
        return "refresh";
      }
      return "refresh";
    }

    async function openTimeline(): Promise<void> {
      while (true) {
        let status: TimelineStatus;
        try {
          status = await fetchStatus();
        } catch (err) {
          ctx.ui.toast.show({
            title: "Timer Travel",
            message: `No se pudo conectar con el motor de snapshots: ${formatError(err)}`,
            variant: "error",
          });
          return;
        }

        const liveTitle = status.liveDirty
          ? `● VERSIÓN ACTUAL (modificada: ${formatDiffBadge(status.liveChanges)})`
          : status.activeSnapshotSeq
            ? `● VERSIÓN ACTUAL (sincronizada con #${status.activeSnapshotSeq})`
            : "● VERSIÓN ACTUAL (sin snapshots aún)";

        const notices: string[] = [];
        if (status.skippedLargeFiles > 0) {
          notices.push(`⚠ ${status.skippedLargeFiles} >${status.config.maxFileSizeMB}MB omitido(s)`);
        }
        if (status.skippedSensitiveFiles > 0) {
          notices.push(`🔒 ${status.skippedSensitiveFiles} sensible(s) protegido(s)`);
        }
        const skippedNotice = notices.length > 0 ? ` • ${notices.join(" • ")}` : "";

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
            title: `${isActive ? "▶ " : "  "}#${snap.seq}${snap.pinned ? " 📌" : ""}  ${snap.label}`,
            description: `[${formatTriggerBadge(snap.trigger)}] ${formatClockTime(snap.createdAt)} (${formatRelativeTime(snap.createdAt)}) • ${snap.fileCount} archivos • ${formatDiffBadge(snap.diffFromPrevious)}`,
            footer: isActive ? "ACTIVO" : snap.pinned ? "FIJADO" : formatBytes(snap.totalBytes),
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
            description: "Ajusta cuántos snapshots guardar según tu memoria, auto-captura y filtros",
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

        let deferredAction: (() => Promise<void>) | null = null;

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
                  deferredAction = () => showSnapshotDiff(value.snapshot);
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
                deferredAction = async () => {
                  await createSnapshotFlow();
                };
                ctx.ui.dialog.clear();
              },
            },
            {
              bind: "ctrl+g",
              title: "Config",
              side: "right",
              selection: "none",
              onTrigger: () => {
                deferredAction = () => openConfigDialog();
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
                  deferredAction = async () => {
                    await confirmAndDeleteSnapshot(value.snapshot);
                  };
                  ctx.ui.dialog.clear();
                }
              },
            },
          ],
        });

        if (deferredAction) {
          const actionToRun: () => Promise<void> = deferredAction;
          deferredAction = null;
          await actionToRun();
          continue;
        }

        if (!selected) return;

        if (selected.kind === "live" || selected.kind === "create") {
          await createSnapshotFlow();
          continue;
        }
        if (selected.kind === "config") {
          await openConfigDialog();
          continue;
        }
        if (selected.kind === "clear") {
          await confirmAndClearAll(status.stats.snapshotCount);
          continue;
        }
        if (selected.kind === "snapshot") {
          const outcome = await openSnapshotActions(selected.snapshot, status.config);
          if (outcome === "done") return;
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
          run: () => openTimeline(),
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
          run: (input) => {
            void createSnapshotFlow(input);
          },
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
          run: () => quickUndoFlow(),
        },
        {
          id: "timer-travel.config",
          title: "Timer Travel: Configurar Límite y Opciones",
          description: "Configura cuántos snapshots guardar según tu memoria, auto-captura y filtros",
          group: "Timer Travel",
          palette: true,
          bind: false,
          slash: {
            name: "timer-config",
            aliases: ["tt-config", "tt-settings"],
          },
          run: () => openConfigDialog(),
        },
      ],
    }));

    // Warm up initial snapshot count quietly
    void fetchStatus().catch(() => {});

    return () => {
      unsubscribeEvents();
    };
  },
};

export default plugin;
