#!/usr/bin/env node
import { realpathSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  DEFAULT_IGNORE_NAMES,
  MAX_SNAPSHOTS,
  MIN_SNAPSHOTS,
  SNAPSHOT_PRESETS,
  SnapshotEngine,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
  redactSensitiveText,
  sanitizeTerminalText,
  type SnapshotDiffReport,
} from "../core/index.js";
import { runHookCli } from "../adapters/hooks/runner.js";
import {
  ALL_HARNESSES,
  detectInstalledHarnesses,
  installForHarness,
  uninstallForHarness,
  type HarnessTarget,
} from "../adapters/installer/index.js";
import { startMcpStdioServer } from "../adapters/mcp/server.js";

const STRICT_INT_RE = /^\d+$/;
const MAX_LABEL_LENGTH = 200;
const MAX_PREVIEW_LINE_LENGTH = 240;
const DEFAULT_LIST_LIMIT = 50;
const MIN_WATCH_INTERVAL_MS = 1000;
const MAX_WATCH_INTERVAL_MS = 3_600_000;
const WATCH_ERROR_THROTTLE_MS = 30_000;

function printHelp(): void {
  console.log(`
timer-travel — Snapshots automáticos y rebobinado instantáneo sin ensuciar Git

Uso:
  timer-travel                                           Abre el Timeline interactivo en el directorio actual
  timer-travel install [entorno] [--project]             Instala automáticamente en OpenCode, Claude Code, Codex, Gemini o Cursor
  timer-travel uninstall <entorno> [--project]           Desinstala de un entorno específico (o 'all')
  timer-travel list [--limit N] [--offset N]             Lista los snapshots guardados (rápido, sin escanear archivos)
  timer-travel status [--limit N] [--offset N]           Muestra la versión actual en vivo, uso en disco y snapshots
  timer-travel save [nota]                               Guarda un snapshot manual del estado actual
  timer-travel rewind <#num | id>                        Rebobina el workspace al snapshot indicado
  timer-travel undo                                      Vuelve rápidamente al snapshot anterior
  timer-travel diff <#num | id>                          Muestra diferencias del snapshot vs versión actual
  timer-travel delete <#num | id>                        Elimina un snapshot del historial sin tocar archivos
  timer-travel config [--max N]                          Muestra o ajusta la configuración (límite de snapshots)
  timer-travel watch [--interval ms]                     Vigila cambios en segundo plano (para editores sin hooks)
  timer-travel mcp                                       Inicia el servidor MCP universal (stdio)
  timer-travel hook [--event pre-tool|pre-prompt]        Ejecuta el capturador de hook desde stdin
  timer-travel clear [--yes]                             Elimina todos los snapshots de este proyecto
  timer-travel --help                                    Muestra esta ayuda

Entornos soportados en install/uninstall:
  opencode | claude-code | codex | gemini | cursor | all
`.trim());
}

function cleanSingleLine(text: string, maxLen = MAX_LABEL_LENGTH): string {
  const clean = sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function sanitizeSaveLabel(raw: string): string {
  const clean = redactSensitiveText(sanitizeTerminalText(raw))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
  return clean || "Checkpoint manual";
}

function formatSafePreview(preview: string): string {
  return sanitizeTerminalText(preview)
    .split("\n")
    .map((line) =>
      line.length > MAX_PREVIEW_LINE_LENGTH
        ? `${line.slice(0, MAX_PREVIEW_LINE_LENGTH)}…`
        : line,
    )
    .join("\n");
}

function printDiffReport(report: SnapshotDiffReport): void {
  console.log(
    `${cleanSingleLine(report.baseLabel)}  ->  ${cleanSingleLine(report.targetLabel)}`,
  );
  console.log(`Cambios: ${formatDiffBadge(report.counts)}\n`);
  for (const f of report.files) {
    console.log(`[${f.status.toUpperCase()}] ${cleanSingleLine(f.path, 300)}`);
    if (f.preview) console.log(formatSafePreview(f.preview));
    console.log("");
  }
  const remaining = Math.max(0, report.counts.total - report.files.length);
  if (remaining > 0) {
    console.log(`... y ${remaining} archivo(s) más.`);
  }
}

function isReadlineAbort(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string };
  return (
    e.name === "AbortError" ||
    e.code === "ABORT_ERR" ||
    e.code === "ERR_USE_AFTER_CLOSE"
  );
}

function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_INT_RE.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseIntFlag(
  args: readonly string[],
  flag: string,
  opts: { readonly min: number; readonly max: number; readonly defaultValue: number },
): { readonly ok: true; readonly value: number; readonly provided: boolean } | { readonly ok: false; readonly error: string } {
  const idx = args.indexOf(flag);
  if (idx === -1) {
    return { ok: true, value: opts.defaultValue, provided: false };
  }
  const raw = args[idx + 1];
  if (raw === undefined || raw.startsWith("-")) {
    return {
      ok: false,
      error: `Error: falta el valor numérico para ${flag} (rango válido: ${opts.min}-${opts.max}).`,
    };
  }
  const parsed = parseStrictInt(raw);
  if (parsed === null || parsed < opts.min || parsed > opts.max) {
    return {
      ok: false,
      error: `Error: valor inválido para ${flag} ("${sanitizeTerminalText(raw)}"). Usa un entero entre ${opts.min} y ${opts.max}.`,
    };
  }
  return { ok: true, value: parsed, provided: true };
}

function parseHarnessArg(raw: string): HarnessTarget | "all" | null {
  const norm = raw.trim().toLowerCase();
  if (norm === "all" || norm === "todos") return "all";
  if (norm === "opencode") return "opencode";
  if (norm === "claude" || norm === "claude-code") return "claude-code";
  if (norm === "codex" || norm === "codex-cli") return "codex";
  if (norm === "gemini" || norm === "gemini-cli") return "gemini";
  if (norm === "cursor") return "cursor";
  return null;
}

async function printListMetadata(
  engine: SnapshotEngine,
  limit = DEFAULT_LIST_LIMIT,
  offset = 0,
): Promise<void> {
  const [meta, page] = await Promise.all([
    engine.getMetadataStatus(),
    engine.listSnapshots({ limit, offset }),
  ]);

  console.log(`\n⏱ Timer Travel — ${cleanSingleLine(meta.workspaceDir, 300)}`);
  console.log(
    `   Capacidad: ${page.total}/${meta.config.maxSnapshots} snapshots | Auto-captura: ${meta.config.autoCapture ? "ON" : "OFF"}`,
  );
  console.log("");

  if (page.total === 0) {
    console.log("   (No hay snapshots guardados todavía. Usa 'timer-travel save' para crear uno.)\n");
    return;
  }

  if (page.snapshots.length === 0) {
    console.log(`   (Sin snapshots en offset=${offset}. Total guardados: ${page.total}.)\n`);
    return;
  }

  for (const s of page.snapshots) {
    const marker = s.id === page.activeSnapshotId ? "▶" : " ";
    console.log(
      `   ${marker} #${String(s.seq).padEnd(3)} [${formatTriggerBadge(s.trigger).padEnd(6)}] ${formatClockTime(s.createdAt)} (${formatRelativeTime(s.createdAt).padEnd(11)})  ${cleanSingleLine(s.label)}  [${formatDiffBadge(s.diffFromPrevious)}]`,
    );
  }

  if (page.total > offset + page.snapshots.length || offset > 0) {
    const start = offset + 1;
    const end = offset + page.snapshots.length;
    console.log(
      `\n   Mostrando ${start}-${end} de ${page.total} snapshots (usa --limit y --offset para paginar).`,
    );
  }
  console.log("");
}

async function printTimeline(
  engine: SnapshotEngine,
  limit = DEFAULT_LIST_LIMIT,
  offset = 0,
): Promise<void> {
  const status = await engine.getStatus();
  console.log(`\n⏱ Timer Travel — ${cleanSingleLine(status.workspaceDir, 300)}`);
  console.log(
    `   Capacidad: ${status.stats.snapshotCount}/${status.config.maxSnapshots} snapshots | Disco: ${formatBytes(status.stats.diskBytes)} (${status.stats.blobCount} blobs únicos) | Auto-captura: ${status.config.autoCapture ? "ON" : "OFF"}`,
  );
  const liveState = status.liveDirty
    ? `MODIFICADA (${formatDiffBadge(status.liveChanges)})`
    : status.activeSnapshotSeq
      ? `sincronizada con #${status.activeSnapshotSeq}`
      : "sin snapshots aún";
  console.log(`   ● VERSIÓN ACTUAL: ${liveState}`);
  if (status.skippedLargeFiles > 0) {
    console.log(
      `   ⚠ ${status.skippedLargeFiles} archivo(s) > ${status.config.maxFileSizeMB} MB omitido(s) del respaldo`,
    );
  }
  console.log("");

  if (status.snapshots.length === 0) {
    console.log("   (No hay snapshots guardados todavía. Usa 'timer-travel save' para crear uno.)\n");
    return;
  }

  const page = status.snapshots.slice(offset, offset + limit);
  if (page.length === 0) {
    console.log(`   (Sin snapshots en offset=${offset}. Total guardados: ${status.snapshots.length}.)\n`);
    return;
  }

  for (const s of page) {
    const marker = s.id === status.activeSnapshotId ? "▶" : " ";
    console.log(
      `   ${marker} #${String(s.seq).padEnd(3)} [${formatTriggerBadge(s.trigger).padEnd(6)}] ${formatClockTime(s.createdAt)} (${formatRelativeTime(s.createdAt).padEnd(11)})  ${cleanSingleLine(s.label)}  [${formatDiffBadge(s.diffFromPrevious)}]`,
    );
  }

  if (status.snapshots.length > offset + page.length || offset > 0) {
    const start = offset + 1;
    const end = offset + page.length;
    console.log(
      `\n   Mostrando ${start}-${end} de ${status.snapshots.length} snapshots (usa --limit y --offset para paginar).`,
    );
  }
  console.log("");
}

export async function runInstallCommand(
  args: readonly string[],
  mode: "install" | "uninstall",
  deps?: {
    readonly installFn?: typeof installForHarness;
    readonly uninstallFn?: typeof uninstallForHarness;
    readonly detectFn?: typeof detectInstalledHarnesses;
    readonly isTTY?: boolean;
  },
): Promise<void> {
  const scope = args.includes("--project") ? "project" : "global";
  const targetArg = args.find((a) => !a.startsWith("-"));
  const installFn = deps?.installFn ?? installForHarness;
  const uninstallFn = deps?.uninstallFn ?? uninstallForHarness;
  const detectFn = deps?.detectFn ?? detectInstalledHarnesses;
  const isTTY = deps?.isTTY ?? Boolean(input.isTTY);

  let targets: HarnessTarget[] = [];

  if (targetArg) {
    const parsed = parseHarnessArg(targetArg);
    if (!parsed) {
      console.error(
        `Entorno desconocido: "${sanitizeTerminalText(targetArg)}". Usa: opencode, claude-code, codex, gemini, cursor o all.`,
      );
      process.exitCode = 1;
      return;
    }
    targets = parsed === "all" ? [...ALL_HARNESSES] : [parsed];
  } else {
    const detected = detectFn();
    const actionTitle = mode === "install" ? "Instalación" : "Desinstalación";
    const allActionLabel =
      mode === "install"
        ? "Instalar en todos los entornos detectados"
        : "Desinstalar de todos los entornos detectados";

    console.log(`\n⏱ Timer Travel — Asistente de ${actionTitle} (${scope})\n`);
    detected.forEach((item, idx) => {
      const badge = item.detected ? "[detectado]" : "[no detectado]";
      console.log(`  ${idx + 1}. ${item.target.padEnd(12)} ${badge.padEnd(15)} ${item.label}`);
    });
    console.log(`  ${detected.length + 1}. all          ${allActionLabel}\n`);

    if (!isTTY) {
      console.error(
        `Error: modo no interactivo detectado. Especifica el entorno explícitamente (ej: timer-travel ${mode} opencode).`,
      );
      process.exitCode = 1;
      return;
    }

    const rl = createInterface({ input, output });
    try {
      const answer = (
        await rl.question(
          "Elige número(s) separados por coma (ej: 1,3) o Enter para todos los detectados: ",
        )
      ).trim();

      if (!answer) {
        targets = detected.filter((d) => d.detected).map((d) => d.target);
        if (targets.length === 0) {
          console.log(
            `No se detectó ningún entorno automáticamente. Especifica uno (ej: timer-travel ${mode} opencode).`,
          );
          return;
        }
      } else if (answer === String(detected.length + 1) || answer.toLowerCase() === "all") {
        targets = detected.filter((d) => d.detected).map((d) => d.target);
        if (targets.length === 0) targets = [...ALL_HARNESSES];
      } else {
        for (const token of answer.split(",")) {
          const num = parseStrictInt(token);
          if (num !== null && num >= 1 && num <= detected.length) {
            targets.push(detected[num - 1]!.target);
          } else {
            const byName = parseHarnessArg(token);
            if (byName && byName !== "all") targets.push(byName);
          }
        }
      }
    } catch (err) {
      if (isReadlineAbort(err)) {
        console.log("\nOperación cancelada.");
        return;
      }
      throw err;
    } finally {
      rl.close();
    }
  }

  targets = Array.from(new Set(targets));
  if (targets.length === 0) {
    console.log("No se seleccionó ningún entorno.");
    return;
  }

  let hasFailures = false;
  for (const target of targets) {
    try {
      const res =
        mode === "install"
          ? await installFn(target, { scope, projectDir: process.cwd() })
          : await uninstallFn(target, { scope, projectDir: process.cwd() });

      console.log(
        `✓ ${res.target}: ${res.action === "installed" ? "instalado" : "desinstalado"} (${res.modifiedFiles.length} archivo(s))`,
      );
      for (const file of res.modifiedFiles) {
        console.log(`    - ${cleanSingleLine(file, 300)}`);
      }
      for (const note of res.notes) {
        console.log(`    → ${cleanSingleLine(note, 300)}`);
      }
    } catch (err) {
      hasFailures = true;
      const msg = sanitizeTerminalText(err instanceof Error ? err.message : String(err));
      console.error(`✗ ${target}: error al ${mode === "install" ? "instalar" : "desinstalar"}: ${msg}`);
    }
  }

  if (hasFailures) {
    process.exitCode = 1;
  }
}

function isIgnoredWatchFilename(filename: string | Buffer | null): boolean {
  if (!filename) return false;
  const str = typeof filename === "string" ? filename : filename.toString("utf8");
  const segments = str.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    if (DEFAULT_IGNORE_NAMES.has(seg)) return true;
  }
  return false;
}

async function runWatchCommand(engine: SnapshotEngine, args: readonly string[]): Promise<void> {
  const intervalParsed = parseIntFlag(args, "--interval", {
    min: MIN_WATCH_INTERVAL_MS,
    max: MAX_WATCH_INTERVAL_MS,
    defaultValue: 5000,
  });
  if (!intervalParsed.ok) {
    console.error(intervalParsed.error);
    process.exitCode = 1;
    return;
  }
  const intervalMs = intervalParsed.value;
  const debounceMs = Math.min(1000, Math.max(250, Math.floor(intervalMs / 5)));

  let lastErrorKey = "";
  let lastErrorTime = 0;
  const logWatchError = (err: unknown): void => {
    const msg = sanitizeTerminalText(err instanceof Error ? err.message : String(err));
    const now = Date.now();
    if (msg !== lastErrorKey || now - lastErrorTime >= WATCH_ERROR_THROTTLE_MS) {
      lastErrorKey = msg;
      lastErrorTime = now;
      console.error(`[timer-travel watch] Error: ${msg}`);
    }
  };

  let stopping = false;
  let inFlight: Promise<void> | null = null;
  let pendingTrigger = false;

  const triggerCapture = (label: string, trigger: "initial" | "auto-tool"): void => {
    if (stopping) return;
    if (inFlight) {
      pendingTrigger = true;
      return;
    }
    inFlight = engine
      .capture({
        label,
        trigger,
        action: "watch",
        force: false,
      })
      .then((res) => {
        if (res.created && res.snapshot) {
          console.log(
            `  [${formatClockTime(res.snapshot.createdAt)}] #${res.snapshot.seq} ${cleanSingleLine(res.snapshot.label)} (${formatDiffBadge(res.snapshot.diffFromPrevious)})`,
          );
        }
      })
      .catch((err) => {
        logWatchError(err);
      })
      .finally(() => {
        inFlight = null;
        if (pendingTrigger && !stopping) {
          pendingTrigger = false;
          triggerCapture("Watch: cambio detectado", "auto-tool");
        }
      });
  };

  let watcher: FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setInterval> | null = null;

  const scheduleDebouncedCapture = (): void => {
    if (stopping) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      triggerCapture("Watch: cambio detectado", "auto-tool");
    }, debounceMs);
  };

  const startPollingFallback = (pollMs: number): void => {
    if (fallbackTimer) clearInterval(fallbackTimer);
    fallbackTimer = setInterval(() => {
      triggerCapture("Watch: cambio detectado", "auto-tool");
    }, pollMs);
  };

  let modeLabel = `polling cada ${intervalMs} ms`;
  try {
    watcher = watch(engine.workspaceDir, { recursive: true }, (_eventType, filename) => {
      if (isIgnoredWatchFilename(filename)) return;
      scheduleDebouncedCapture();
    });
    watcher.on("error", (err) => {
      logWatchError(err);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        watcher = null;
      }
      if (!stopping) {
        startPollingFallback(intervalMs);
      }
    });
    const fallbackPollMs = Math.max(intervalMs * 6, 30_000);
    startPollingFallback(fallbackPollMs);
    modeLabel = `fs.watch + respaldo cada ${fallbackPollMs} ms`;
  } catch {
    watcher = null;
    startPollingFallback(intervalMs);
  }

  console.log(
    `⏱ Timer Travel Watch activo en ${cleanSingleLine(engine.workspaceDir, 300)} (${modeLabel}, Ctrl+C para salir)...`,
  );

  triggerCapture("Watch: estado inicial", "initial");

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (fallbackTimer) {
        clearInterval(fallbackTimer);
        fallbackTimer = null;
      }
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // Ignore close errors
        }
        watcher = null;
      }
      const finish = (): void => {
        console.log("\nTimer Travel Watch detenido.");
        resolve();
      };
      if (inFlight) {
        void inFlight.finally(finish);
      } else {
        finish();
      }
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

async function runInteractive(engine: SnapshotEngine): Promise<void> {
  if (!input.isTTY) {
    console.error(
      "Error: el modo interactivo requiere una terminal TTY. Usa un subcomando (ej: timer-travel list).",
    );
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input, output });
  try {
    while (true) {
      await printTimeline(engine);
      console.log(
        "Acciones: [r] Rebobinar a #  [s] Guardar snapshot  [d] Ver diff  [c] Configurar límite  [u] Undo  [q] Salir",
      );
      let cmd: string;
      try {
        cmd = (await rl.question("> ")).trim().toLowerCase();
      } catch (err) {
        if (isReadlineAbort(err)) {
          console.log("");
          break;
        }
        throw err;
      }

      if (!cmd || cmd === "q" || cmd === "exit") {
        break;
      }

      if (cmd === "s" || cmd === "save") {
        try {
          const rawLabel = (await rl.question("Nota del snapshot (Enter para default): ")).trim();
          const res = await engine.capture({
            label: sanitizeSaveLabel(rawLabel),
            trigger: "manual",
            action: "manual",
            force: true,
          });
          if (res.snapshot) {
            console.log(
              `✓ Snapshot #${res.snapshot.seq} guardado ("${cleanSingleLine(res.snapshot.label)}").`,
            );
          }
        } catch (err) {
          if (isReadlineAbort(err)) {
            console.log("");
            break;
          }
          console.log(`! ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`);
        }
        continue;
      }

      if (cmd === "u" || cmd === "undo") {
        try {
          const res = await engine.undo();
          console.log(
            `✓ Rebobinado a #${res.targetSnapshot.seq} ("${cleanSingleLine(res.targetSnapshot.label)}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados.`,
          );
        } catch (err) {
          console.log(`! ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`);
        }
        continue;
      }

      if (cmd === "r" || cmd === "rewind") {
        try {
          const ref = (await rl.question("Número de snapshot (ej: #2 o 2): ")).trim();
          if (!ref) continue;
          const resolved = await engine.resolveSnapshotRef(ref);
          const diff = await engine.diffAgainstLive(resolved.id);
          console.log(
            `Resumen vs actual: ${diff.counts.modified} restaurados, ${diff.counts.deleted} recreados, ${diff.counts.added} eliminados.`,
          );
          const confirm = (await rl.question("¿Confirmar rebobinado? [s/N]: ")).trim().toLowerCase();
          if (confirm === "s" || confirm === "y" || confirm === "si" || confirm === "sí") {
            const res = await engine.restore(resolved.id);
            const backup = res.safetySnapshot
              ? ` (respaldo #${res.safetySnapshot.seq} guardado)`
              : "";
            console.log(`✓ Rebobinado a #${res.targetSnapshot.seq}${backup}.`);
          }
        } catch (err) {
          if (isReadlineAbort(err)) {
            console.log("");
            break;
          }
          console.log(`! ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`);
        }
        continue;
      }

      if (cmd === "d" || cmd === "diff") {
        try {
          const ref = (await rl.question("Número de snapshot para comparar vs actual: ")).trim();
          if (!ref) continue;
          const resolved = await engine.resolveSnapshotRef(ref);
          const report = await engine.diffAgainstLive(resolved.id);
          console.log("");
          printDiffReport(report);
        } catch (err) {
          if (isReadlineAbort(err)) {
            console.log("");
            break;
          }
          console.log(`! ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`);
        }
        continue;
      }

      if (cmd === "c" || cmd === "config") {
        try {
          const cfg = await engine.getConfig();
          console.log(
            `\nLímite actual: ${cfg.maxSnapshots} snapshots (rango ${MIN_SNAPSHOTS}-${MAX_SNAPSHOTS})`,
          );
          console.log("Perfiles sugeridos:");
          for (const p of SNAPSHOT_PRESETS) {
            console.log(`  - ${p.maxSnapshots}: ${p.label}`);
          }
          const raw = (
            await rl.question(`Nuevo límite máximo (Enter para mantener ${cfg.maxSnapshots}): `)
          ).trim();
          if (raw) {
            const num = parseStrictInt(raw);
            if (num !== null && num >= MIN_SNAPSHOTS && num <= MAX_SNAPSHOTS) {
              const updated = await engine.updateConfig({ maxSnapshots: num });
              console.log(
                `✓ Límite actualizado a ${updated.config.maxSnapshots}${updated.evictedCount > 0 ? ` (${updated.evictedCount} antiguos eliminados)` : ""}.`,
              );
            } else {
              console.log(
                `! Ingresa un número entero válido entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}.`,
              );
            }
          }
        } catch (err) {
          if (isReadlineAbort(err)) {
            console.log("");
            break;
          }
          console.log(`! ${sanitizeTerminalText(err instanceof Error ? err.message : String(err))}`);
        }
        continue;
      }

      console.log("Opción no reconocida.");
    }
  } finally {
    rl.close();
  }
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const args = argv;
  const cmd = args[0];

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "mcp") {
    startMcpStdioServer(process.cwd());
    return;
  }

  if (cmd === "hook") {
    await runHookCli(args.slice(1));
    return;
  }

  if (cmd === "install") {
    await runInstallCommand(args.slice(1), "install");
    return;
  }

  if (cmd === "uninstall") {
    await runInstallCommand(args.slice(1), "uninstall");
    return;
  }

  const engine = new SnapshotEngine({ workspaceDir: process.cwd() });

  if (!cmd) {
    await runInteractive(engine);
    return;
  }

  switch (cmd) {
    case "list":
    case "ls": {
      const subArgs = args.slice(1);
      const limitParsed = parseIntFlag(subArgs, "--limit", {
        min: 1,
        max: MAX_SNAPSHOTS,
        defaultValue: DEFAULT_LIST_LIMIT,
      });
      if (!limitParsed.ok) {
        console.error(limitParsed.error);
        process.exitCode = 1;
        return;
      }
      const offsetParsed = parseIntFlag(subArgs, "--offset", {
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
        defaultValue: 0,
      });
      if (!offsetParsed.ok) {
        console.error(offsetParsed.error);
        process.exitCode = 1;
        return;
      }
      await printListMetadata(engine, limitParsed.value, offsetParsed.value);
      return;
    }

    case "status": {
      const subArgs = args.slice(1);
      const limitParsed = parseIntFlag(subArgs, "--limit", {
        min: 1,
        max: MAX_SNAPSHOTS,
        defaultValue: DEFAULT_LIST_LIMIT,
      });
      if (!limitParsed.ok) {
        console.error(limitParsed.error);
        process.exitCode = 1;
        return;
      }
      const offsetParsed = parseIntFlag(subArgs, "--offset", {
        min: 0,
        max: Number.MAX_SAFE_INTEGER,
        defaultValue: 0,
      });
      if (!offsetParsed.ok) {
        console.error(offsetParsed.error);
        process.exitCode = 1;
        return;
      }
      await printTimeline(engine, limitParsed.value, offsetParsed.value);
      return;
    }

    case "save":
    case "snapshot": {
      const label = sanitizeSaveLabel(args.slice(1).join(" "));
      const res = await engine.capture({
        label,
        trigger: "manual",
        action: "manual",
        force: true,
      });
      if (res.snapshot) {
        console.log(
          `Snapshot #${res.snapshot.seq} guardado: "${cleanSingleLine(res.snapshot.label)}" (${res.snapshot.fileCount} archivos).`,
        );
      }
      return;
    }

    case "rewind":
    case "restore": {
      const ref = args[1];
      if (!ref) {
        console.error("Error: indica el número o ID del snapshot. Ejemplo: timer-travel rewind #2");
        process.exitCode = 1;
        return;
      }
      const resolved = await engine.resolveSnapshotRef(ref);
      const res = await engine.restore(resolved.id);
      const backup = res.safetySnapshot ? ` (respaldo automático #${res.safetySnapshot.seq})` : "";
      console.log(
        `Rebobinado a #${res.targetSnapshot.seq} ("${cleanSingleLine(res.targetSnapshot.label)}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados${backup}.`,
      );
      return;
    }

    case "undo": {
      const res = await engine.undo();
      console.log(
        `Rebobinado a #${res.targetSnapshot.seq} ("${cleanSingleLine(res.targetSnapshot.label)}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados.`,
      );
      return;
    }

    case "diff": {
      const ref = args[1];
      if (!ref) {
        console.error("Error: indica el número o ID del snapshot. Ejemplo: timer-travel diff #2");
        process.exitCode = 1;
        return;
      }
      const resolved = await engine.resolveSnapshotRef(ref);
      const report = await engine.diffAgainstLive(resolved.id);
      printDiffReport(report);
      return;
    }

    case "delete":
    case "rm": {
      const ref = args[1];
      if (!ref) {
        console.error("Error: indica el número o ID del snapshot. Ejemplo: timer-travel delete #2");
        process.exitCode = 1;
        return;
      }
      const resolved = await engine.resolveSnapshotRef(ref);
      const res = await engine.deleteSnapshot(resolved.id);
      if (res.deleted) {
        console.log(`Snapshot #${resolved.seq} ("${cleanSingleLine(resolved.label)}") eliminado.`);
      } else {
        console.error(`No se pudo eliminar el snapshot "${sanitizeTerminalText(ref)}".`);
        process.exitCode = 1;
      }
      return;
    }

    case "config": {
      const subArgs = args.slice(1);
      const maxParsed = parseIntFlag(subArgs, "--max", {
        min: MIN_SNAPSHOTS,
        max: MAX_SNAPSHOTS,
        defaultValue: 20,
      });
      if (!maxParsed.ok) {
        console.error(maxParsed.error);
        process.exitCode = 1;
        return;
      }
      if (maxParsed.provided) {
        const res = await engine.updateConfig({ maxSnapshots: maxParsed.value });
        console.log(
          `maxSnapshots = ${res.config.maxSnapshots}${res.evictedCount > 0 ? ` (${res.evictedCount} antiguos eliminados)` : ""}`,
        );
        return;
      }
      const meta = await engine.getMetadataStatus();
      console.log(
        JSON.stringify(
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
      );
      return;
    }

    case "watch":
      await runWatchCommand(engine, args.slice(1));
      return;

    case "clear": {
      const subArgs = args.slice(1);
      const autoConfirm = subArgs.includes("--yes") || subArgs.includes("-y");
      if (!autoConfirm) {
        if (!input.isTTY) {
          console.error(
            "Error: 'timer-travel clear' requiere confirmación interactiva o la bandera --yes (-y) en modo no interactivo.",
          );
          process.exitCode = 1;
          return;
        }
        const rl = createInterface({ input, output });
        try {
          const answer = (
            await rl.question(
              "¿Eliminar permanentemente todos los snapshots de este proyecto? [s/N]: ",
            )
          )
            .trim()
            .toLowerCase();
          if (answer !== "s" && answer !== "si" && answer !== "sí" && answer !== "y" && answer !== "yes") {
            console.log("Operación cancelada.");
            return;
          }
        } catch (err) {
          if (isReadlineAbort(err)) {
            console.log("\nOperación cancelada.");
            return;
          }
          throw err;
        } finally {
          rl.close();
        }
      }
      const res = await engine.clearAll();
      console.log(`Historial vaciado (${res.clearedCount} snapshots eliminados).`);
      return;
    }

    default:
      console.error(`Comando desconocido: ${sanitizeTerminalText(cmd)}`);
      printHelp();
      process.exitCode = 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isMainModule()) {
  runCli().catch((err) => {
    console.error(sanitizeTerminalText(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  });
}
