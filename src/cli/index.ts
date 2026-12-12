#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  MAX_SNAPSHOTS,
  MIN_SNAPSHOTS,
  SNAPSHOT_PRESETS,
  SnapshotEngine,
  formatBytes,
  formatClockTime,
  formatDiffBadge,
  formatRelativeTime,
  formatTriggerBadge,
  type CompressionMode,
  type TimerTravelConfigPatch,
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

function printHelp(): void {
  console.log(`
timer-travel — Snapshots automáticos y rebobinado instantáneo sin ensuciar Git

Uso:
  timer-travel                                  Abre el Timeline interactivo en el directorio actual
  timer-travel install [entorno] [--project]    Instala automáticamente en OpenCode, Claude Code, Codex, Gemini o Cursor
  timer-travel uninstall <entorno> [--project]  Desinstala de un entorno específico (o 'all')
  timer-travel list                             Muestra la versión actual y todos los snapshots
  timer-travel save [nota]                      Guarda un snapshot manual del estado actual
  timer-travel rewind <#num | id> [--files a,b] Rebobina todo el workspace o solo archivos específicos
  timer-travel undo                             Vuelve rápidamente al snapshot anterior
  timer-travel pin <#num | id>                  Fija un snapshot para protegerlo de la rotación automática
  timer-travel unpin <#num | id>                Quita la protección de un snapshot fijado
  timer-travel diff <#num | id>                 Muestra diferencias del snapshot vs versión actual
  timer-travel optimize [--codec auto|zstd|brotli|gzip|none] Recomprime blobs y limpia huérfanos
  timer-travel doctor [--repair]                Audita integridad SHA-256 del almacén (y repara con --repair)
  timer-travel config [--max N] [--max-disk-mb N] [--compression M] Muestra o ajusta la configuración
  timer-travel watch [--interval ms]            Vigila cambios en segundo plano (para editores sin hooks)
  timer-travel mcp                              Inicia el servidor MCP universal (stdio)
  timer-travel hook [--event pre-tool|pre-prompt] Ejecuta el capturador de hook desde stdin
  timer-travel clear                            Elimina todos los snapshots de este proyecto
  timer-travel --help                           Muestra esta ayuda

Entornos soportados en install/uninstall:
  opencode | claude-code | codex | gemini | cursor | all
`.trim());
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

async function resolveSnapshotRef(engine: SnapshotEngine, ref: string): Promise<string> {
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

async function printTimeline(engine: SnapshotEngine): Promise<void> {
  const status = await engine.getStatus();
  console.log(`\n⏱ Timer Travel — ${status.workspaceDir}`);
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
  if (status.skippedSensitiveFiles > 0) {
    console.log(
      `   🔒 ${status.skippedSensitiveFiles} archivo(s) sensible(s) (.env/claves) excluido(s) por seguridad`,
    );
  }
  console.log("");

  if (status.snapshots.length === 0) {
    console.log("   (No hay snapshots guardados todavía. Usa 'timer-travel save' para crear uno.)\n");
    return;
  }

  for (const s of status.snapshots) {
    const marker = s.id === status.activeSnapshotId ? "▶" : " ";
    const pinIcon = s.pinned ? "📌 " : "";
    console.log(
      `   ${marker} #${String(s.seq).padEnd(3)} [${formatTriggerBadge(s.trigger).padEnd(6)}] ${formatClockTime(s.createdAt)} (${formatRelativeTime(s.createdAt).padEnd(11)})  ${pinIcon}${s.label}  [${formatDiffBadge(s.diffFromPrevious)}]`,
    );
  }
  console.log("");
}

async function runInstallCommand(args: readonly string[], mode: "install" | "uninstall"): Promise<void> {
  const scope = args.includes("--project") ? "project" : "global";
  const targetArg = args.find((a) => !a.startsWith("-"));

  let targets: HarnessTarget[] = [];

  if (targetArg) {
    const parsed = parseHarnessArg(targetArg);
    if (!parsed) {
      console.error(
        `Entorno desconocido: "${targetArg}". Usa: opencode, claude-code, codex, gemini, cursor o all.`,
      );
      process.exitCode = 1;
      return;
    }
    targets = parsed === "all" ? [...ALL_HARNESSES] : [parsed];
  } else {
    const detected = detectInstalledHarnesses();
    console.log(`\n⏱ Timer Travel — Asistente de ${mode === "install" ? "Instalación" : "Desinstalación"} (${scope})\n`);
    detected.forEach((item, idx) => {
      const badge = item.detected ? "[detectado]" : "[no detectado]";
      console.log(`  ${idx + 1}. ${item.target.padEnd(12)} ${badge.padEnd(15)} ${item.label}`);
    });
    console.log(`  ${detected.length + 1}. all          Instalar en todos los entornos detectados\n`);

    const rl = createInterface({ input, output });
    try {
      const answer = (
        await rl.question("Elige número(s) separados por coma (ej: 1,3) o Enter para todos los detectados: ")
      ).trim();

      if (!answer) {
        targets = detected.filter((d) => d.detected).map((d) => d.target);
        if (targets.length === 0) {
          console.log("No se detectó ningún entorno automáticamente. Especifica uno (ej: timer-travel install opencode).");
          return;
        }
      } else if (answer === String(detected.length + 1) || answer.toLowerCase() === "all") {
        targets = detected.filter((d) => d.detected).map((d) => d.target);
        if (targets.length === 0) targets = [...ALL_HARNESSES];
      } else {
        for (const token of answer.split(",")) {
          const num = Number.parseInt(token.trim(), 10);
          if (num >= 1 && num <= detected.length) {
            targets.push(detected[num - 1]!.target);
          } else {
            const byName = parseHarnessArg(token);
            if (byName && byName !== "all") targets.push(byName);
          }
        }
      }
    } finally {
      rl.close();
    }
  }

  targets = Array.from(new Set(targets));
  if (targets.length === 0) {
    console.log("No se seleccionó ningún entorno.");
    return;
  }

  for (const target of targets) {
    const res =
      mode === "install"
        ? await installForHarness(target, { scope, projectDir: process.cwd() })
        : await uninstallForHarness(target, { scope, projectDir: process.cwd() });

    console.log(
      `✓ ${res.target}: ${res.action === "installed" ? "instalado" : "desinstalado"} (${res.modifiedFiles.length} archivo(s))`,
    );
    for (const file of res.modifiedFiles) {
      console.log(`    - ${file}`);
    }
    for (const note of res.notes) {
      console.log(`    → ${note}`);
    }
  }
}

async function runWatchCommand(engine: SnapshotEngine, args: readonly string[]): Promise<void> {
  const intervalIdx = args.indexOf("--interval");
  const rawMs = intervalIdx !== -1 && args[intervalIdx + 1] ? Number.parseInt(args[intervalIdx + 1]!, 10) : 5000;
  const intervalMs = Number.isFinite(rawMs) && rawMs >= 1000 ? rawMs : 5000;

  console.log(
    `⏱ Timer Travel Watch activo en ${engine.workspaceDir} (escaneo cada ${intervalMs} ms, Ctrl+C para salir)...`,
  );

  const init = await engine.capture({
    label: "Watch: estado inicial",
    trigger: "initial",
    action: "watch",
    force: false,
  });
  if (init.created && init.snapshot) {
    console.log(`  [${formatClockTime(init.snapshot.createdAt)}] #${init.snapshot.seq} ${init.snapshot.label}`);
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void engine
      .capture({
        label: "Watch: cambio detectado",
        trigger: "auto-tool",
        action: "watch",
        force: false,
      })
      .then((res) => {
        if (res.created && res.snapshot) {
          console.log(
            `  [${formatClockTime(res.snapshot.createdAt)}] #${res.snapshot.seq} ${res.snapshot.label} (${formatDiffBadge(res.snapshot.diffFromPrevious)})`,
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(timer);
      console.log("\nTimer Travel Watch detenido.");
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function runInteractive(engine: SnapshotEngine): Promise<void> {
  const rl = createInterface({ input, output });
  try {
    while (true) {
      await printTimeline(engine);
      console.log(
        "Acciones: [r] Rebobinar a #  [s] Guardar snapshot  [d] Ver diff  [c] Configurar límite  [u] Undo  [q] Salir",
      );
      const cmd = (await rl.question("> ")).trim().toLowerCase();

      if (!cmd || cmd === "q" || cmd === "exit") {
        break;
      }

      if (cmd === "s" || cmd === "save") {
        const label = (await rl.question("Nota del snapshot (Enter para default): ")).trim();
        const res = await engine.capture({
          label: label || "Checkpoint manual",
          trigger: "manual",
          action: "manual",
          force: true,
        });
        if (res.snapshot) {
          console.log(`✓ Snapshot #${res.snapshot.seq} guardado ("${res.snapshot.label}").`);
        }
        continue;
      }

      if (cmd === "u" || cmd === "undo") {
        try {
          const res = await engine.undo();
          console.log(
            `✓ Rebobinado a #${res.targetSnapshot.seq} ("${res.targetSnapshot.label}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados.`,
          );
        } catch (err) {
          console.log(`! ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      if (cmd === "r" || cmd === "rewind") {
        const ref = (await rl.question("Número de snapshot (ej: #2 o 2): ")).trim();
        if (!ref) continue;
        try {
          const id = await resolveSnapshotRef(engine, ref);
          const diff = await engine.diffAgainstLive(id);
          console.log(
            `Resumen vs actual: ${diff.counts.modified} restaurados, ${diff.counts.deleted} recreados, ${diff.counts.added} eliminados.`,
          );
          const confirm = (await rl.question("¿Confirmar rebobinado? [s/N]: ")).trim().toLowerCase();
          if (confirm === "s" || confirm === "y" || confirm === "si") {
            const res = await engine.restore(id);
            const backup = res.safetySnapshot ? ` (respaldo #${res.safetySnapshot.seq} guardado)` : "";
            console.log(`✓ Rebobinado a #${res.targetSnapshot.seq}${backup}.`);
          }
        } catch (err) {
          console.log(`! ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      if (cmd === "d" || cmd === "diff") {
        const ref = (await rl.question("Número de snapshot para comparar vs actual: ")).trim();
        if (!ref) continue;
        try {
          const id = await resolveSnapshotRef(engine, ref);
          const report = await engine.diffAgainstLive(id);
          console.log(`\n${report.baseLabel}  ->  ${report.targetLabel}`);
          console.log(`Cambios: ${formatDiffBadge(report.counts)}\n`);
          for (const f of report.files) {
            console.log(`[${f.status.toUpperCase()}] ${f.path}`);
            if (f.preview) console.log(f.preview);
            console.log("");
          }
        } catch (err) {
          console.log(`! ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      if (cmd === "c" || cmd === "config") {
        const cfg = await engine.getConfig();
        console.log(`\nLímite actual: ${cfg.maxSnapshots} snapshots (rango ${MIN_SNAPSHOTS}-${MAX_SNAPSHOTS})`);
        console.log("Perfiles sugeridos:");
        for (const p of SNAPSHOT_PRESETS) {
          console.log(`  - ${p.maxSnapshots}: ${p.label}`);
        }
        const raw = (await rl.question(`Nuevo límite máximo (Enter para mantener ${cfg.maxSnapshots}): `)).trim();
        if (raw) {
          const num = Number.parseInt(raw, 10);
          if (Number.isFinite(num) && num >= MIN_SNAPSHOTS && num <= MAX_SNAPSHOTS) {
            const updated = await engine.updateConfig({ maxSnapshots: num });
            console.log(
              `✓ Límite actualizado a ${updated.config.maxSnapshots}${updated.evictedCount > 0 ? ` (${updated.evictedCount} antiguos eliminados)` : ""}.`,
            );
          } else {
            console.log(`! Ingresa un número válido entre ${MIN_SNAPSHOTS} y ${MAX_SNAPSHOTS}.`);
          }
        }
        continue;
      }

      console.log("Opción no reconocida.");
    }
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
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
    case "ls":
    case "status":
      await printTimeline(engine);
      return;

    case "save":
    case "snapshot": {
      const label = args.slice(1).join(" ").trim() || "Checkpoint manual";
      const res = await engine.capture({
        label,
        trigger: "manual",
        action: "manual",
        force: true,
      });
      if (res.snapshot) {
        console.log(
          `Snapshot #${res.snapshot.seq} guardado: "${res.snapshot.label}" (${res.snapshot.fileCount} archivos).`,
        );
      }
      return;
    }

    case "rewind":
    case "restore": {
      const ref = args[1];
      if (!ref) {
        console.error(
          "Error: indica el número o ID del snapshot. Ejemplo: timer-travel rewind #2 [--files src/app.ts]",
        );
        process.exitCode = 1;
        return;
      }
      const filesFlagIdx = args.indexOf("--files");
      const files =
        filesFlagIdx !== -1 && args[filesFlagIdx + 1]
          ? args[filesFlagIdx + 1]!
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const id = await resolveSnapshotRef(engine, ref);
      const res = await engine.restore(id, { files });
      const backup = res.safetySnapshot ? ` (respaldo automático #${res.safetySnapshot.seq})` : "";
      const prefix = res.partial ? "Restauración selectiva desde" : "Rebobinado a";
      console.log(
        `${prefix} #${res.targetSnapshot.seq} ("${res.targetSnapshot.label}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados${backup}.`,
      );
      return;
    }

    case "pin":
    case "unpin": {
      const ref = args[1];
      if (!ref) {
        console.error(`Error: indica el número o ID del snapshot. Ejemplo: timer-travel ${cmd} #2`);
        process.exitCode = 1;
        return;
      }
      const id = await resolveSnapshotRef(engine, ref);
      const pinned = cmd === "pin";
      const res = await engine.pinSnapshot(id, pinned);
      console.log(
        pinned
          ? `📌 Snapshot #${res.snapshot.seq} fijado (protegido contra rotación automática).`
          : `Snapshot #${res.snapshot.seq} desfijado.`,
      );
      return;
    }

    case "optimize": {
      const codecIdx = args.indexOf("--codec");
      const codec =
        codecIdx !== -1 && args[codecIdx + 1]
          ? (args[codecIdx + 1] as CompressionMode)
          : undefined;
      const res = await engine.optimize(codec);
      console.log(
        `✓ Almacén optimizado (modo '${res.compression}'): ${res.blobsProcessed} blobs revisados, ${res.blobsRecompressed} recomprimidos, ${res.orphansRemoved} huérfanos borrados. Disco: ${formatBytes(res.bytesBefore)} -> ${formatBytes(res.bytesAfter)} (ahorro: ${formatBytes(res.bytesSaved)}).`,
      );
      return;
    }

    case "doctor": {
      const repair = args.includes("--repair");
      const report = await engine.doctor({ repair });
      console.log(JSON.stringify(report, null, 2));
      if (!report.healthy) {
        process.exitCode = 1;
      }
      return;
    }

    case "undo": {
      const res = await engine.undo();
      console.log(
        `Rebobinado a #${res.targetSnapshot.seq} ("${res.targetSnapshot.label}"): ${res.restoredCount} restaurados, ${res.createdCount} recreados, ${res.deletedCount} eliminados.`,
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
      const id = await resolveSnapshotRef(engine, ref);
      const report = await engine.diffAgainstLive(id);
      console.log(`${report.baseLabel}  ->  ${report.targetLabel}`);
      console.log(`Cambios: ${formatDiffBadge(report.counts)}\n`);
      for (const f of report.files) {
        console.log(`[${f.status.toUpperCase()}] ${f.path}`);
        if (f.preview) console.log(f.preview);
        console.log("");
      }
      return;
    }

    case "config": {
      const patch: TimerTravelConfigPatch = {};
      const maxFlagIdx = args.indexOf("--max");
      if (maxFlagIdx !== -1 && args[maxFlagIdx + 1]) {
        (patch as { maxSnapshots?: number }).maxSnapshots = Number.parseInt(
          args[maxFlagIdx + 1]!,
          10,
        );
      }
      const diskFlagIdx = args.indexOf("--max-disk-mb");
      if (diskFlagIdx !== -1 && args[diskFlagIdx + 1]) {
        (patch as { maxDiskMB?: number }).maxDiskMB = Number.parseInt(
          args[diskFlagIdx + 1]!,
          10,
        );
      }
      const compFlagIdx = args.indexOf("--compression");
      if (compFlagIdx !== -1 && args[compFlagIdx + 1]) {
        (patch as { compression?: CompressionMode }).compression = args[
          compFlagIdx + 1
        ] as CompressionMode;
      }
      if (Object.keys(patch).length > 0) {
        const res = await engine.updateConfig(patch);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      const status = await engine.getStatus();
      console.log(JSON.stringify({ config: status.config, stats: status.stats }, null, 2));
      return;
    }

    case "watch":
      await runWatchCommand(engine, args.slice(1));
      return;

    case "clear": {
      const res = await engine.clearAll();
      console.log(`Historial vaciado (${res.clearedCount} snapshots eliminados).`);
      return;
    }

    default:
      console.error(`Comando desconocido: ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
