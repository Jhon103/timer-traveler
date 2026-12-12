import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type HarnessTarget = "opencode" | "claude-code" | "codex" | "gemini" | "cursor";

export const ALL_HARNESSES: readonly HarnessTarget[] = [
  "opencode",
  "claude-code",
  "codex",
  "gemini",
  "cursor",
];

export interface InstallOptions {
  readonly scope?: "global" | "project";
  readonly projectDir?: string;
  readonly homeDir?: string;
  readonly packageRoot?: string;
}

export interface InstallResult {
  readonly target: HarnessTarget;
  readonly action: "installed" | "uninstalled";
  readonly modifiedFiles: readonly string[];
  readonly notes: readonly string[];
}

export interface DetectedHarness {
  readonly target: HarnessTarget;
  readonly label: string;
  readonly detected: boolean;
  readonly configDir: string;
}

const TOML_BEGIN = "# >>> timer-travel >>>";
const TOML_END = "# <<< timer-travel <<<";

const SLASH_COMMAND_MD = `---
description: Abrir el Timeline interactivo de Timer Travel para inspeccionar snapshots, ver diffs, rebobinar o configurar maxSnapshots
---

Usa la herramienta MCP \`timer_travel_list\` para mostrar de forma clara la versión actual del proyecto (\`● VERSIÓN ACTUAL\`), el uso de almacenamiento y todos los snapshots guardados.

Luego pregúntame qué acción deseo realizar:
1. Rebobinar a un snapshot específico (\`#N\`), mostrando primero \`timer_travel_diff\` y pidiendo confirmación antes de llamar a \`timer_travel_restore\`.
2. Guardar un checkpoint manual (\`timer_travel_snapshot\`).
3. Deshacer el último cambio (\`timer_travel_undo\`).
4. Configurar el límite máximo de snapshots o la captura automática (\`timer_travel_config\`).
`;

export function resolvePackageRoot(customRoot?: string): string {
  if (customRoot) return path.resolve(customRoot);
  const currentFile = fileURLToPath(import.meta.url);
  // dist/adapters/installer/index.js -> package root is 3 levels up
  return path.resolve(path.dirname(currentFile), "..", "..", "..");
}

function resolvePaths(options?: InstallOptions): {
  readonly homeDir: string;
  readonly projectDir: string;
  readonly packageRoot: string;
  readonly scope: "global" | "project";
  readonly hookRunnerPath: string;
  readonly mcpServerPath: string;
  readonly skillSourcePath: string;
} {
  const homeDir = path.resolve(options?.homeDir ?? os.homedir());
  const projectDir = path.resolve(options?.projectDir ?? process.cwd());
  const packageRoot = resolvePackageRoot(options?.packageRoot);
  const scope = options?.scope ?? "global";
  return {
    homeDir,
    projectDir,
    packageRoot,
    scope,
    hookRunnerPath: path.join(packageRoot, "dist", "adapters", "hooks", "runner.js"),
    mcpServerPath: path.join(packageRoot, "dist", "adapters", "mcp", "server.js"),
    skillSourcePath: path.join(packageRoot, "skills", "timer-travel", "SKILL.md"),
  };
}

export function detectInstalledHarnesses(homeDir = os.homedir()): readonly DetectedHarness[] {
  const home = path.resolve(homeDir);
  return [
    {
      target: "opencode",
      label: "OpenCode v2 (Plugin servidor + TUI interactiva)",
      detected:
        existsSync(path.join(home, ".config", "opencode")) ||
        existsSync(path.join(home, ".opencode")),
      configDir: path.join(home, ".config", "opencode"),
    },
    {
      target: "claude-code",
      label: "Claude Code (Hooks automáticos + MCP + /timer-travel)",
      detected:
        existsSync(path.join(home, ".claude")) || existsSync(path.join(home, ".claude.json")),
      configDir: path.join(home, ".claude"),
    },
    {
      target: "codex",
      label: "OpenAI Codex CLI (Hooks automáticos + MCP + Skill)",
      detected: existsSync(path.join(home, ".codex")),
      configDir: path.join(home, ".codex"),
    },
    {
      target: "gemini",
      label: "Gemini CLI (Hooks BeforeTool/BeforeAgent + MCP)",
      detected: existsSync(path.join(home, ".gemini")),
      configDir: path.join(home, ".gemini"),
    },
    {
      target: "cursor",
      label: "Cursor (MCP + Hooks)",
      detected: existsSync(path.join(home, ".cursor")),
      configDir: path.join(home, ".cursor"),
    },
  ];
}

function resolveNodeExecutable(): string {
  // Prefer the exact Node binary path so GUI apps (Cursor, Electron, nvm setups) find it reliably
  if (process.execPath && path.basename(process.execPath).toLowerCase().startsWith("node")) {
    return process.execPath;
  }
  return "node";
}

/** Strips single-line (//), block (/* *\/) comments, and trailing commas so JSONC files parse cleanly. */
export function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }

    out += ch;
    i++;
  }

  // Remove trailing commas before closing } or ]
  return out.replace(/,\s*([}\]])/g, "$1");
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  if (!existsSync(filePath)) return {};
  const raw = await readFile(filePath, "utf8");
  if (!raw.trim()) return {};
  const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

async function writeJsonObject(filePath: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function isTimerTravelHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const serialized = JSON.stringify(entry);
  return (
    serialized.includes("timer-travel") ||
    serialized.includes("adapters/hooks/runner.js") ||
    serialized.includes("adapters\\\\hooks\\\\runner.js")
  );
}

function isTimerTravelPluginEntry(entry: unknown): boolean {
  if (typeof entry === "string") {
    return entry === "timer-travel" || entry.includes("timer-travel");
  }
  if (entry && typeof entry === "object" && "package" in entry) {
    const pkg = String((entry as { package: unknown }).package);
    return pkg === "timer-travel" || pkg.includes("timer-travel");
  }
  return false;
}

function mergeHookEventList(
  hooksObj: Record<string, unknown>,
  eventName: string,
  newEntry: Record<string, unknown>,
): void {
  const existing = Array.isArray(hooksObj[eventName]) ? (hooksObj[eventName] as unknown[]) : [];
  const filtered = existing.filter((item) => !isTimerTravelHookEntry(item));
  filtered.push(newEntry);
  hooksObj[eventName] = filtered;
}

function removeHookEventEntries(hooksObj: Record<string, unknown>, eventNames: readonly string[]): void {
  for (const eventName of eventNames) {
    if (!Array.isArray(hooksObj[eventName])) continue;
    const filtered = (hooksObj[eventName] as unknown[]).filter(
      (item) => !isTimerTravelHookEntry(item),
    );
    if (filtered.length === 0) {
      delete hooksObj[eventName];
    } else {
      hooksObj[eventName] = filtered;
    }
  }
}

function buildHookCommand(hookRunnerPath: string, event: "pre-tool" | "pre-prompt"): string {
  return `${JSON.stringify(resolveNodeExecutable())} ${JSON.stringify(hookRunnerPath)} --event ${event}`;
}

function escapeTomlString(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function upsertTomlMcpBlock(existingContent: string, mcpServerPath: string): string {
  const nodeBin = resolveNodeExecutable();
  const block = [
    TOML_BEGIN,
    "[mcp_servers.timer-travel]",
    `command = "${escapeTomlString(nodeBin)}"`,
    `args = ["${escapeTomlString(mcpServerPath)}"]`,
    TOML_END,
  ].join("\n");

  const markerRegex = new RegExp(
    `${TOML_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${TOML_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "m",
  );
  if (markerRegex.test(existingContent)) {
    return existingContent.replace(markerRegex, block);
  }

  // Also strip any previous unmarked [mcp_servers.timer-travel] or [mcp_servers."timer-travel"] section
  const cleaned = existingContent.replace(
    /\n?\[mcp_servers\.(?:"timer-travel"|timer-travel)\][\s\S]*?(?=\n\[|\s*$)/m,
    "",
  );
  const sep = cleaned.trim().length > 0 ? "\n\n" : "";
  return `${cleaned.trimEnd()}${sep}${block}\n`;
}

function removeTomlMcpBlock(existingContent: string): string {
  const markerRegex = new RegExp(
    `\\n*${TOML_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${TOML_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n*`,
    "m",
  );
  let out = existingContent.replace(markerRegex, "\n");
  out = out.replace(/\n?\[mcp_servers\.(?:"timer-travel"|timer-travel)\][\s\S]*?(?=\n\[|\s*$)/m, "");
  return out.trim().length > 0 ? `${out.trimEnd()}\n` : "";
}

async function readSkillContent(skillSourcePath: string): Promise<string> {
  if (existsSync(skillSourcePath)) {
    return readFile(skillSourcePath, "utf8");
  }
  return SLASH_COMMAND_MD;
}

export async function installForHarness(
  target: HarnessTarget,
  options?: InstallOptions,
): Promise<InstallResult> {
  const ctx = resolvePaths(options);
  const modifiedFiles: string[] = [];
  const notes: string[] = [];

  switch (target) {
    case "opencode": {
      const serverConfigPath =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, "opencode.json")
          : path.join(ctx.homeDir, ".config", "opencode", "opencode.json");
      const cliConfigPath = path.join(ctx.homeDir, ".config", "opencode", "cli.json");

      const serverCfg = await readJsonObject(serverConfigPath);
      const serverPlugins = Array.isArray(serverCfg.plugins)
        ? (serverCfg.plugins as unknown[]).filter((p) => !isTimerTravelPluginEntry(p))
        : [];
      serverPlugins.push({
        package: ctx.packageRoot,
        options: {
          maxSnapshots: 20,
          autoCapture: true,
        },
      });
      serverCfg.plugins = serverPlugins;
      await writeJsonObject(serverConfigPath, serverCfg);
      modifiedFiles.push(serverConfigPath);

      const cliCfg = await readJsonObject(cliConfigPath);
      if (!cliCfg.$schema) {
        cliCfg.$schema = "https://opencode.ai/v2/cli.json";
      }
      const cliPlugins = Array.isArray(cliCfg.plugins)
        ? (cliCfg.plugins as unknown[]).filter((p) => !isTimerTravelPluginEntry(p))
        : [];
      cliPlugins.push(ctx.packageRoot);
      cliCfg.plugins = cliPlugins;
      await writeJsonObject(cliConfigPath, cliCfg);
      modifiedFiles.push(cliConfigPath);

      notes.push("Reinicia OpenCode y usa /timer-travel, /tt o Alt+T.");
      break;
    }

    case "claude-code": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".claude")
          : path.join(ctx.homeDir, ".claude");
      const settingsPath = path.join(baseDir, "settings.json");
      const mcpConfigPath =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".mcp.json")
          : path.join(ctx.homeDir, ".claude.json");
      const commandPath = path.join(baseDir, "commands", "timer-travel.md");

      // 1. Pre-action hooks in settings.json
      const settings = await readJsonObject(settingsPath);
      const hooks =
        settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
          ? (settings.hooks as Record<string, unknown>)
          : {};

      mergeHookEventList(hooks, "UserPromptSubmit", {
        matcher: "",
        hooks: [
          {
            type: "command",
            command: buildHookCommand(ctx.hookRunnerPath, "pre-prompt"),
            timeout: 10,
          },
        ],
      });
      mergeHookEventList(hooks, "PreToolUse", {
        matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash",
        hooks: [
          {
            type: "command",
            command: buildHookCommand(ctx.hookRunnerPath, "pre-tool"),
            timeout: 10,
          },
        ],
      });
      settings.hooks = hooks;
      await writeJsonObject(settingsPath, settings);
      modifiedFiles.push(settingsPath);

      // 2. MCP server registration
      const mcpCfg = await readJsonObject(mcpConfigPath);
      const mcpServers =
        mcpCfg.mcpServers &&
        typeof mcpCfg.mcpServers === "object" &&
        !Array.isArray(mcpCfg.mcpServers)
          ? (mcpCfg.mcpServers as Record<string, unknown>)
          : {};
      mcpServers["timer-travel"] = {
        command: resolveNodeExecutable(),
        args: [ctx.mcpServerPath],
      };
      mcpCfg.mcpServers = mcpServers;
      await writeJsonObject(mcpConfigPath, mcpCfg);
      modifiedFiles.push(mcpConfigPath);

      // 3. Slash command /timer-travel
      await mkdir(path.dirname(commandPath), { recursive: true });
      await writeFile(commandPath, SLASH_COMMAND_MD, "utf8");
      modifiedFiles.push(commandPath);

      notes.push("Reinicia Claude Code y usa /timer-travel o las herramientas MCP timer_travel_*.");
      break;
    }

    case "codex": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".codex")
          : path.join(ctx.homeDir, ".codex");
      const hooksPath = path.join(baseDir, "hooks.json");
      const configTomlPath = path.join(baseDir, "config.toml");
      const skillPath = path.join(baseDir, "skills", "timer-travel", "SKILL.md");

      // 1. Pre-action hooks in hooks.json
      const hooksDoc = await readJsonObject(hooksPath);
      const hooks =
        hooksDoc.hooks && typeof hooksDoc.hooks === "object" && !Array.isArray(hooksDoc.hooks)
          ? (hooksDoc.hooks as Record<string, unknown>)
          : {};

      mergeHookEventList(hooks, "UserPromptSubmit", {
        hooks: [
          {
            type: "command",
            command: buildHookCommand(ctx.hookRunnerPath, "pre-prompt"),
          },
        ],
      });
      mergeHookEventList(hooks, "PreToolUse", {
        matcher: "Bash|Shell|Edit|Write|ApplyPatch",
        hooks: [
          {
            type: "command",
            command: buildHookCommand(ctx.hookRunnerPath, "pre-tool"),
          },
        ],
      });
      hooksDoc.hooks = hooks;
      await writeJsonObject(hooksPath, hooksDoc);
      modifiedFiles.push(hooksPath);

      // 2. MCP server block in config.toml
      await mkdir(path.dirname(configTomlPath), { recursive: true });
      const existingToml = existsSync(configTomlPath)
        ? await readFile(configTomlPath, "utf8")
        : "";
      const nextToml = upsertTomlMcpBlock(existingToml, ctx.mcpServerPath);
      await writeFile(configTomlPath, nextToml, "utf8");
      modifiedFiles.push(configTomlPath);

      // 3. Skill for interactive timeline usage
      await mkdir(path.dirname(skillPath), { recursive: true });
      await writeFile(skillPath, await readSkillContent(ctx.skillSourcePath), "utf8");
      modifiedFiles.push(skillPath);

      notes.push("Reinicia Codex CLI; ya cuenta con hooks automáticos, MCP y la skill timer-travel.");
      break;
    }

    case "gemini": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".gemini")
          : path.join(ctx.homeDir, ".gemini");
      const settingsPath = path.join(baseDir, "settings.json");

      const settings = await readJsonObject(settingsPath);
      const mcpServers =
        settings.mcpServers &&
        typeof settings.mcpServers === "object" &&
        !Array.isArray(settings.mcpServers)
          ? (settings.mcpServers as Record<string, unknown>)
          : {};
      mcpServers["timer-travel"] = {
        command: resolveNodeExecutable(),
        args: [ctx.mcpServerPath],
      };
      settings.mcpServers = mcpServers;

      const hooks =
        settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)
          ? (settings.hooks as Record<string, unknown>)
          : {};
      mergeHookEventList(hooks, "BeforeAgent", {
        matcher: "",
        hooks: [
          {
            name: "timer-travel-pre-prompt",
            type: "command",
            command: buildHookCommand(ctx.hookRunnerPath, "pre-prompt"),
            timeout: 10000,
          },
        ],
      });
      mergeHookEventList(hooks, "BeforeTool", {
        matcher: "write_file|replace|edit_file|run_shell_command|bash",
        hooks: [
          {
            name: "timer-travel-pre-tool",
            type: "command",
            command: buildHookCommand(ctx.hookRunnerPath, "pre-tool"),
            timeout: 10000,
          },
        ],
      });
      settings.hooks = hooks;
      await writeJsonObject(settingsPath, settings);
      modifiedFiles.push(settingsPath);

      notes.push("Reinicia Gemini CLI para activar los hooks automáticos y el servidor MCP timer-travel.");
      break;
    }

    case "cursor": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".cursor")
          : path.join(ctx.homeDir, ".cursor");
      const mcpPath = path.join(baseDir, "mcp.json");
      const hooksPath = path.join(baseDir, "hooks.json");

      const mcpDoc = await readJsonObject(mcpPath);
      const mcpServers =
        mcpDoc.mcpServers &&
        typeof mcpDoc.mcpServers === "object" &&
        !Array.isArray(mcpDoc.mcpServers)
          ? (mcpDoc.mcpServers as Record<string, unknown>)
          : {};
      mcpServers["timer-travel"] = {
        command: resolveNodeExecutable(),
        args: [ctx.mcpServerPath],
      };
      mcpDoc.mcpServers = mcpServers;
      await writeJsonObject(mcpPath, mcpDoc);
      modifiedFiles.push(mcpPath);

      const hooksDoc = await readJsonObject(hooksPath);
      if (typeof hooksDoc.version !== "number") {
        hooksDoc.version = 1;
      }
      const hooks =
        hooksDoc.hooks && typeof hooksDoc.hooks === "object" && !Array.isArray(hooksDoc.hooks)
          ? (hooksDoc.hooks as Record<string, unknown>)
          : {};
      mergeHookEventList(hooks, "beforeSubmitPrompt", {
        command: buildHookCommand(ctx.hookRunnerPath, "pre-prompt"),
      });
      mergeHookEventList(hooks, "beforeShellExecution", {
        command: buildHookCommand(ctx.hookRunnerPath, "pre-tool"),
      });
      hooksDoc.hooks = hooks;
      await writeJsonObject(hooksPath, hooksDoc);
      modifiedFiles.push(hooksPath);

      notes.push("Recarga Cursor para habilitar el servidor MCP y los hooks de timer-travel.");
      break;
    }
  }

  return { target, action: "installed", modifiedFiles, notes };
}

export async function uninstallForHarness(
  target: HarnessTarget,
  options?: InstallOptions,
): Promise<InstallResult> {
  const ctx = resolvePaths(options);
  const modifiedFiles: string[] = [];

  switch (target) {
    case "opencode": {
      const serverConfigPath =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, "opencode.json")
          : path.join(ctx.homeDir, ".config", "opencode", "opencode.json");
      const cliConfigPath = path.join(ctx.homeDir, ".config", "opencode", "cli.json");

      for (const file of [serverConfigPath, cliConfigPath]) {
        if (!existsSync(file)) continue;
        const cfg = await readJsonObject(file);
        if (Array.isArray(cfg.plugins)) {
          cfg.plugins = (cfg.plugins as unknown[]).filter((p) => !isTimerTravelPluginEntry(p));
          await writeJsonObject(file, cfg);
          modifiedFiles.push(file);
        }
      }
      break;
    }

    case "claude-code": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".claude")
          : path.join(ctx.homeDir, ".claude");
      const settingsPath = path.join(baseDir, "settings.json");
      const mcpConfigPath =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".mcp.json")
          : path.join(ctx.homeDir, ".claude.json");
      const commandPath = path.join(baseDir, "commands", "timer-travel.md");

      if (existsSync(settingsPath)) {
        const settings = await readJsonObject(settingsPath);
        if (settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)) {
          removeHookEventEntries(settings.hooks as Record<string, unknown>, [
            "UserPromptSubmit",
            "PreToolUse",
          ]);
          await writeJsonObject(settingsPath, settings);
          modifiedFiles.push(settingsPath);
        }
      }
      if (existsSync(mcpConfigPath)) {
        const mcpCfg = await readJsonObject(mcpConfigPath);
        if (
          mcpCfg.mcpServers &&
          typeof mcpCfg.mcpServers === "object" &&
          !Array.isArray(mcpCfg.mcpServers)
        ) {
          delete (mcpCfg.mcpServers as Record<string, unknown>)["timer-travel"];
          await writeJsonObject(mcpConfigPath, mcpCfg);
          modifiedFiles.push(mcpConfigPath);
        }
      }
      if (existsSync(commandPath)) {
        await rm(commandPath, { force: true });
        modifiedFiles.push(commandPath);
      }
      break;
    }

    case "codex": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".codex")
          : path.join(ctx.homeDir, ".codex");
      const hooksPath = path.join(baseDir, "hooks.json");
      const configTomlPath = path.join(baseDir, "config.toml");
      const skillDir = path.join(baseDir, "skills", "timer-travel");

      if (existsSync(hooksPath)) {
        const hooksDoc = await readJsonObject(hooksPath);
        if (hooksDoc.hooks && typeof hooksDoc.hooks === "object" && !Array.isArray(hooksDoc.hooks)) {
          removeHookEventEntries(hooksDoc.hooks as Record<string, unknown>, [
            "UserPromptSubmit",
            "PreToolUse",
          ]);
          await writeJsonObject(hooksPath, hooksDoc);
          modifiedFiles.push(hooksPath);
        }
      }
      if (existsSync(configTomlPath)) {
        const current = await readFile(configTomlPath, "utf8");
        const cleaned = removeTomlMcpBlock(current);
        if (cleaned !== current) {
          await writeFile(configTomlPath, cleaned, "utf8");
          modifiedFiles.push(configTomlPath);
        }
      }
      if (existsSync(skillDir)) {
        await rm(skillDir, { recursive: true, force: true });
        modifiedFiles.push(skillDir);
      }
      break;
    }

    case "gemini": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".gemini")
          : path.join(ctx.homeDir, ".gemini");
      const settingsPath = path.join(baseDir, "settings.json");

      if (existsSync(settingsPath)) {
        const settings = await readJsonObject(settingsPath);
        if (
          settings.mcpServers &&
          typeof settings.mcpServers === "object" &&
          !Array.isArray(settings.mcpServers)
        ) {
          delete (settings.mcpServers as Record<string, unknown>)["timer-travel"];
        }
        if (settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)) {
          removeHookEventEntries(settings.hooks as Record<string, unknown>, [
            "BeforeAgent",
            "BeforeTool",
          ]);
        }
        await writeJsonObject(settingsPath, settings);
        modifiedFiles.push(settingsPath);
      }
      break;
    }

    case "cursor": {
      const baseDir =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, ".cursor")
          : path.join(ctx.homeDir, ".cursor");
      const mcpPath = path.join(baseDir, "mcp.json");
      const hooksPath = path.join(baseDir, "hooks.json");

      if (existsSync(mcpPath)) {
        const mcpDoc = await readJsonObject(mcpPath);
        if (
          mcpDoc.mcpServers &&
          typeof mcpDoc.mcpServers === "object" &&
          !Array.isArray(mcpDoc.mcpServers)
        ) {
          delete (mcpDoc.mcpServers as Record<string, unknown>)["timer-travel"];
          await writeJsonObject(mcpPath, mcpDoc);
          modifiedFiles.push(mcpPath);
        }
      }
      if (existsSync(hooksPath)) {
        const hooksDoc = await readJsonObject(hooksPath);
        if (hooksDoc.hooks && typeof hooksDoc.hooks === "object" && !Array.isArray(hooksDoc.hooks)) {
          removeHookEventEntries(hooksDoc.hooks as Record<string, unknown>, [
            "beforeSubmitPrompt",
            "beforeShellExecution",
          ]);
          await writeJsonObject(hooksPath, hooksDoc);
          modifiedFiles.push(hooksPath);
        }
      }
      break;
    }
  }

  return { target, action: "uninstalled", modifiedFiles, notes: [] };
}
