import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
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
const BACKUP_SUFFIX = ".timer-travel.bak";
const RETRYABLE_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);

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
  readonly opencodeServerPath: string;
  readonly opencodeTuiPath: string;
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
    opencodeServerPath: path.join(packageRoot, "dist", "adapters", "opencode", "server.js"),
    opencodeTuiPath: path.join(packageRoot, "dist", "adapters", "opencode", "tui.js"),
    skillSourcePath: path.join(packageRoot, "skills", "timer-travel", "SKILL.md"),
  };
}

function validateBuiltArtifacts(
  target: HarnessTarget,
  ctx: ReturnType<typeof resolvePaths>,
): void {
  const required =
    target === "opencode"
      ? ctx.scope === "global"
        ? [ctx.opencodeServerPath, ctx.opencodeTuiPath]
        : [ctx.opencodeServerPath]
      : [ctx.hookRunnerPath, ctx.mcpServerPath];

  const missing = required.filter((artifactPath) => !existsSync(artifactPath));
  if (missing.length > 0) {
    throw new Error(
      `No se encontraron los archivos compilados requeridos para ${target}: ${missing.join(", ")}. Ejecuta "npm run build" o reinstala el paquete antes de instalar.`,
    );
  }
}

function isEphemeralNpxPath(packageRoot: string): boolean {
  const normalized = packageRoot.replaceAll("\\", "/");
  return /(?:^|\/)_npx(?:\/|$)/i.test(normalized);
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

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function renameWithRetry(src: string, dest: string, maxAttempts = 5): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await rename(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !RETRYABLE_RENAME_ERRORS.has(code) || attempt === maxAttempts) {
        throw err;
      }
      await sleep(25 * attempt);
    }
  }
  throw lastErr;
}

async function atomicWriteRaw(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`,
  );
  let fh: Awaited<ReturnType<typeof open>> | null = null;
  try {
    fh = await open(tmpPath, "wx", mode);
    await fh.writeFile(content, "utf8");
    await fh.sync();
    await fh.close();
    fh = null;
    await renameWithRetry(tmpPath, filePath);
  } catch (err) {
    if (fh) {
      await fh.close().catch(() => {});
    }
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function atomicWriteText(
  filePath: string,
  content: string,
  options?: { readonly createBackup?: boolean; readonly mode?: number },
): Promise<void> {
  const mode = options?.mode ?? 0o600;
  if (options?.createBackup && existsSync(filePath)) {
    const existing = await readFile(filePath, "utf8");
    if (existing !== content) {
      await atomicWriteRaw(`${filePath}${BACKUP_SUFFIX}`, existing, 0o600);
    }
  }
  await atomicWriteRaw(filePath, content, mode);
}

/**
 * Strips single-line (//), block (/* *\/) comments, and trailing commas strictly outside
 * JSON string literals so JSONC files parse cleanly without corrupting string values.
 */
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
      if (i < input.length) i += 2;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < input.length) {
        const c = input[j]!;
        const n = input[j + 1];
        if (c === " " || c === "\t" || c === "\r" || c === "\n") {
          j++;
          continue;
        }
        if (c === "/" && n === "/") {
          j += 2;
          while (j < input.length && input[j] !== "\n") j++;
          continue;
        }
        if (c === "/" && n === "*") {
          j += 2;
          while (j < input.length && !(input[j] === "*" && input[j + 1] === "/")) j++;
          if (j < input.length) j += 2;
          continue;
        }
        break;
      }
      if (input[j] === "}" || input[j] === "]") {
        i++;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

async function readJsonObject(filePath: string): Promise<Record<string, unknown>> {
  if (!existsSync(filePath)) return {};
  const raw = (await readFile(filePath, "utf8")).replace(/^\uFEFF/, "");
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as unknown;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `El archivo de configuración "${filePath}" contiene JSON inválido y no fue modificado para evitar pérdida de datos (${detail}). Corrígelo manualmente y vuelve a intentar.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `El archivo de configuración "${filePath}" debe contener un objeto JSON en la raíz y no fue modificado para evitar pérdida de datos.`,
    );
  }
  return parsed as Record<string, unknown>;
}

async function writeJsonObject(filePath: string, data: Record<string, unknown>): Promise<void> {
  await atomicWriteText(filePath, JSON.stringify(data, null, 2) + "\n", {
    createBackup: true,
    mode: 0o600,
  });
}

function isTimerTravelHookCommand(command: string): boolean {
  const normalized = command.replaceAll("\\", "/").replace(/\/+/g, "/");
  if (/(?:^|[\s"'/])dist\/adapters\/hooks\/runner\.js(?:[\s"']|$)/i.test(normalized)) {
    return true;
  }
  if (
    /(?:^|[\s"'/])adapters\/hooks\/runner\.js(?:[\s"']|$)/i.test(normalized) &&
    /--event\s+(?:pre-tool|pre-prompt|auto)\b/i.test(normalized)
  ) {
    return true;
  }
  if (/(?:^|[\s"'])timer-travel(?:\.cmd|\.exe)?\s+hook\b/i.test(normalized)) {
    return true;
  }
  return false;
}

function isTimerTravelHookItem(item: unknown): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  if (
    typeof record.name === "string" &&
    (record.name === "timer-travel-pre-prompt" || record.name === "timer-travel-pre-tool")
  ) {
    return true;
  }
  if (typeof record.command === "string" && isTimerTravelHookCommand(record.command)) {
    return true;
  }
  return false;
}

export function isTimerTravelHookEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (isTimerTravelHookItem(entry)) return true;
  const hooks = (entry as { hooks?: unknown }).hooks;
  if (Array.isArray(hooks) && hooks.length > 0) {
    return hooks.every((item) => isTimerTravelHookItem(item));
  }
  return false;
}

function normalizePathForCompare(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isTimerTravelPackageRef(raw: string, packageRoot?: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const normalized = trimmed.replaceAll("\\", "/").replace(/\/+/g, "/").replace(/\/+$/, "");

  // Exact npm package name, optional @version, optional subpath export (e.g. timer-travel/tui)
  if (/^timer-travel(?:@[^/]+)?(?:\/(?:server|tui|rpc|core|mcp|hooks|installer))?$/.test(normalized)) {
    return true;
  }

  // Exact path match against the resolved packageRoot (handles arbitrary install folder names)
  if (packageRoot && normalizePathForCompare(normalized) === normalizePathForCompare(packageRoot)) {
    return true;
  }

  // Local path whose final package directory name is specifically timer-travel or timer-traveler
  // (exclude scoped npm packages like "@other-org/timer-travel")
  if (!normalized.startsWith("@")) {
    const lastSlash = normalized.lastIndexOf("/");
    if (lastSlash >= 0) {
      const baseName = normalized.slice(lastSlash + 1);
      if (baseName === "timer-travel" || baseName === "timer-traveler") {
        return true;
      }
    }
  }

  return false;
}

export function isTimerTravelPluginEntry(entry: unknown, packageRoot?: string): boolean {
  if (typeof entry === "string") {
    return isTimerTravelPackageRef(entry, packageRoot);
  }
  if (entry && typeof entry === "object" && !Array.isArray(entry) && "package" in entry) {
    const pkg = (entry as { package: unknown }).package;
    if (typeof pkg === "string") {
      return isTimerTravelPackageRef(pkg, packageRoot);
    }
  }
  return false;
}

function filterOutTimerTravelHooks(entries: readonly unknown[]): {
  readonly filtered: unknown[];
  readonly removed: boolean;
} {
  let removed = false;
  const filtered: unknown[] = [];

  for (const item of entries) {
    if (isTimerTravelHookItem(item)) {
      removed = true;
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const record = item as Record<string, unknown>;
      if (Array.isArray(record.hooks)) {
        const remainingHooks = record.hooks.filter((sub) => !isTimerTravelHookItem(sub));
        if (remainingHooks.length !== record.hooks.length) {
          removed = true;
          if (remainingHooks.length > 0) {
            filtered.push({ ...record, hooks: remainingHooks });
          }
          continue;
        }
      }
    }
    filtered.push(item);
  }

  return { filtered, removed };
}

function mergeHookEventList(
  hooksObj: Record<string, unknown>,
  eventName: string,
  newEntry: Record<string, unknown>,
): void {
  const existing = Array.isArray(hooksObj[eventName]) ? (hooksObj[eventName] as unknown[]) : [];
  const { filtered } = filterOutTimerTravelHooks(existing);
  filtered.push(newEntry);
  hooksObj[eventName] = filtered;
}

function removeHookEventEntries(
  hooksObj: Record<string, unknown>,
  eventNames: readonly string[],
): boolean {
  let changed = false;
  for (const eventName of eventNames) {
    if (!Array.isArray(hooksObj[eventName])) continue;
    const { filtered, removed } = filterOutTimerTravelHooks(hooksObj[eventName] as unknown[]);
    if (!removed) continue;
    changed = true;
    if (filtered.length === 0) {
      delete hooksObj[eventName];
    } else {
      hooksObj[eventName] = filtered;
    }
  }
  return changed;
}

export function quoteShellArg(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error(
      "Ruta inválida para comando de hook: contiene caracteres de control no permitidos (\\r, \\n o \\0).",
    );
  }
  if (platform === "win32") {
    if (arg.includes('"') || arg.includes("%")) {
      throw new Error(
        'Ruta inválida para comando de hook en Windows: contiene caracteres peligrosos (" o %).',
      );
    }
    const safe = arg.replace(/(\\+)$/, "$1$1");
    return `"${safe}"`;
  }
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function buildHookCommand(
  hookRunnerPath: string,
  event: "pre-tool" | "pre-prompt",
  options?: { readonly platform?: NodeJS.Platform; readonly nodeExecutable?: string },
): string {
  const platform = options?.platform ?? process.platform;
  const nodeBin = options?.nodeExecutable ?? resolveNodeExecutable();
  return `${quoteShellArg(nodeBin, platform)} ${quoteShellArg(hookRunnerPath, platform)} --event ${event}`;
}

export function escapeTomlString(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    const code = ch.charCodeAt(0);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === '"') {
      out += '\\"';
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function updateTomlMultilineState(
  line: string,
  currentDelim: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let delim = currentDelim;
  let i = 0;
  let inSingleLineBasic = false;
  let inSingleLineLiteral = false;

  while (i < line.length) {
    if (delim === '"""') {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        delim = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (delim === "'''") {
      if (line.startsWith("'''", i)) {
        delim = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (inSingleLineBasic) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        inSingleLineBasic = false;
      }
      i++;
      continue;
    }

    if (inSingleLineLiteral) {
      if (line[i] === "'") {
        inSingleLineLiteral = false;
      }
      i++;
      continue;
    }

    if (line[i] === "#") {
      break;
    }
    if (line.startsWith('"""', i)) {
      delim = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      delim = "'''";
      i += 3;
      continue;
    }
    if (line[i] === '"') {
      inSingleLineBasic = true;
      i++;
      continue;
    }
    if (line[i] === "'") {
      inSingleLineLiteral = true;
      i++;
      continue;
    }
    i++;
  }

  return delim;
}

function parseTomlTableHeader(trimmedLine: string): string | null {
  const match = trimmedLine.match(/^\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/);
  return match ? match[1]!.trim() : null;
}

function isTimerTravelTomlTable(tableName: string): boolean {
  return /^mcp_servers\s*\.\s*(?:"timer-travel"|'timer-travel'|timer-travel)(?:\s*\.|$)/.test(
    tableName,
  );
}

function stripTimerTravelTomlSections(
  lfContent: string,
  options: { readonly stripMarkers: boolean },
): { readonly content: string; readonly changed: boolean } {
  const lines = lfContent.split("\n");
  const out: string[] = [];
  let multilineDelim: '"""' | "'''" | null = null;
  let inMarkerBlock = false;
  let inTimerTravelTable = false;
  let changed = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (multilineDelim === null && trimmed === TOML_BEGIN) {
      inMarkerBlock = true;
      if (options.stripMarkers) {
        changed = true;
        continue;
      }
      inTimerTravelTable = false;
      out.push(line);
      continue;
    }

    if (inMarkerBlock) {
      if (multilineDelim === null && trimmed === TOML_END) {
        inMarkerBlock = false;
      }
      if (options.stripMarkers) {
        changed = true;
        continue;
      }
      out.push(line);
      continue;
    }

    if (multilineDelim === null) {
      const tableName = parseTomlTableHeader(trimmed);
      if (tableName !== null) {
        if (isTimerTravelTomlTable(tableName)) {
          inTimerTravelTable = true;
          changed = true;
          continue;
        }
        inTimerTravelTable = false;
      }
    }

    multilineDelim = updateTomlMultilineState(line, multilineDelim);

    if (inTimerTravelTable) {
      changed = true;
      continue;
    }

    out.push(line);
  }

  return { content: out.join("\n"), changed };
}

export function upsertTomlMcpBlock(
  existingContent: string,
  mcpServerPath: string,
  nodeExecutable?: string,
): string {
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const lf = existingContent.replaceAll("\r\n", "\n");
  const nodeBin = nodeExecutable ?? resolveNodeExecutable();
  const blockLf = [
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

  let nextLf: string;
  if (markerRegex.test(lf)) {
    const withoutExtraTables = stripTimerTravelTomlSections(lf, { stripMarkers: false }).content;
    nextLf = withoutExtraTables.replace(markerRegex, () => blockLf);
    if (!nextLf.endsWith("\n")) {
      nextLf += "\n";
    }
  } else {
    const cleaned = stripTimerTravelTomlSections(lf, { stripMarkers: true })
      .content.replace(/\n{3,}/g, "\n\n")
      .trimEnd();
    const sep = cleaned.trim().length > 0 ? "\n\n" : "";
    nextLf = `${cleaned}${sep}${blockLf}\n`;
  }

  return eol === "\r\n" ? nextLf.replaceAll("\n", "\r\n") : nextLf;
}

export function removeTomlMcpBlock(existingContent: string): string {
  const eol = existingContent.includes("\r\n") ? "\r\n" : "\n";
  const lf = existingContent.replaceAll("\r\n", "\n");
  const { content, changed } = stripTimerTravelTomlSections(lf, { stripMarkers: true });
  if (!changed) {
    return existingContent;
  }

  const normalized = content
    .replace(/^\n+/, "")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();
  if (!normalized) {
    return "";
  }
  const resultLf = `${normalized}\n`;
  return eol === "\r\n" ? resultLf.replaceAll("\n", "\r\n") : resultLf;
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
  validateBuiltArtifacts(target, ctx);

  const modifiedFiles: string[] = [];
  const notes: string[] = [];

  if (isEphemeralNpxPath(ctx.packageRoot)) {
    notes.push(
      `Aviso: timer-travel se instaló desde una caché temporal de npx (${ctx.packageRoot}). Si se limpia esa caché, los hooks y el servidor MCP dejarán de funcionar; se recomienda instalar globalmente con "npm i -g timer-travel".`,
    );
  }

  switch (target) {
    case "opencode": {
      const serverConfigPath =
        ctx.scope === "project"
          ? path.join(ctx.projectDir, "opencode.json")
          : path.join(ctx.homeDir, ".config", "opencode", "opencode.json");

      const serverCfg = await readJsonObject(serverConfigPath);
      const serverPlugins = Array.isArray(serverCfg.plugins)
        ? (serverCfg.plugins as unknown[]).filter(
            (p) => !isTimerTravelPluginEntry(p, ctx.packageRoot),
          )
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

      if (ctx.scope === "global") {
        const cliConfigPath = path.join(ctx.homeDir, ".config", "opencode", "cli.json");
        const cliCfg = await readJsonObject(cliConfigPath);
        if (!cliCfg.$schema) {
          cliCfg.$schema = "https://opencode.ai/v2/cli.json";
        }
        const cliPlugins = Array.isArray(cliCfg.plugins)
          ? (cliCfg.plugins as unknown[]).filter(
              (p) => !isTimerTravelPluginEntry(p, ctx.packageRoot),
            )
          : [];
        cliPlugins.push(ctx.packageRoot);
        cliCfg.plugins = cliPlugins;
        await writeJsonObject(cliConfigPath, cliCfg);
        modifiedFiles.push(cliConfigPath);
        notes.push("Reinicia OpenCode y usa /timer-travel, /tt o Alt+T.");
      } else {
        notes.push(
          "Modo --project: solo se configuró opencode.json en el proyecto; ~/.config/opencode/cli.json global no fue modificado. Si también deseas la TUI global (/tt, Alt+T), ejecuta la instalación global.",
        );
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
      await atomicWriteText(commandPath, SLASH_COMMAND_MD, {
        createBackup: false,
        mode: 0o644,
      });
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
      const existingToml = existsSync(configTomlPath)
        ? await readFile(configTomlPath, "utf8")
        : "";
      const nextToml = upsertTomlMcpBlock(existingToml, ctx.mcpServerPath);
      await atomicWriteText(configTomlPath, nextToml, {
        createBackup: true,
        mode: 0o600,
      });
      modifiedFiles.push(configTomlPath);

      // 3. Skill for interactive timeline usage
      await atomicWriteText(skillPath, await readSkillContent(ctx.skillSourcePath), {
        createBackup: false,
        mode: 0o644,
      });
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
      const files =
        ctx.scope === "project"
          ? [path.join(ctx.projectDir, "opencode.json")]
          : [
              path.join(ctx.homeDir, ".config", "opencode", "opencode.json"),
              path.join(ctx.homeDir, ".config", "opencode", "cli.json"),
            ];

      for (const file of files) {
        if (!existsSync(file)) continue;
        const cfg = await readJsonObject(file);
        if (Array.isArray(cfg.plugins)) {
          const prev = cfg.plugins as unknown[];
          const next = prev.filter((p) => !isTimerTravelPluginEntry(p, ctx.packageRoot));
          if (next.length !== prev.length) {
            cfg.plugins = next;
            await writeJsonObject(file, cfg);
            modifiedFiles.push(file);
          }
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
          const changed = removeHookEventEntries(settings.hooks as Record<string, unknown>, [
            "UserPromptSubmit",
            "PreToolUse",
          ]);
          if (changed) {
            await writeJsonObject(settingsPath, settings);
            modifiedFiles.push(settingsPath);
          }
        }
      }
      if (existsSync(mcpConfigPath)) {
        const mcpCfg = await readJsonObject(mcpConfigPath);
        if (
          mcpCfg.mcpServers &&
          typeof mcpCfg.mcpServers === "object" &&
          !Array.isArray(mcpCfg.mcpServers)
        ) {
          const servers = mcpCfg.mcpServers as Record<string, unknown>;
          if (Object.prototype.hasOwnProperty.call(servers, "timer-travel")) {
            delete servers["timer-travel"];
            await writeJsonObject(mcpConfigPath, mcpCfg);
            modifiedFiles.push(mcpConfigPath);
          }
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
          const changed = removeHookEventEntries(hooksDoc.hooks as Record<string, unknown>, [
            "UserPromptSubmit",
            "PreToolUse",
          ]);
          if (changed) {
            await writeJsonObject(hooksPath, hooksDoc);
            modifiedFiles.push(hooksPath);
          }
        }
      }
      if (existsSync(configTomlPath)) {
        const current = await readFile(configTomlPath, "utf8");
        const cleaned = removeTomlMcpBlock(current);
        if (cleaned !== current) {
          await atomicWriteText(configTomlPath, cleaned, {
            createBackup: true,
            mode: 0o600,
          });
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
        let changed = false;
        if (
          settings.mcpServers &&
          typeof settings.mcpServers === "object" &&
          !Array.isArray(settings.mcpServers)
        ) {
          const servers = settings.mcpServers as Record<string, unknown>;
          if (Object.prototype.hasOwnProperty.call(servers, "timer-travel")) {
            delete servers["timer-travel"];
            changed = true;
          }
        }
        if (settings.hooks && typeof settings.hooks === "object" && !Array.isArray(settings.hooks)) {
          if (
            removeHookEventEntries(settings.hooks as Record<string, unknown>, [
              "BeforeAgent",
              "BeforeTool",
            ])
          ) {
            changed = true;
          }
        }
        if (changed) {
          await writeJsonObject(settingsPath, settings);
          modifiedFiles.push(settingsPath);
        }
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
          const servers = mcpDoc.mcpServers as Record<string, unknown>;
          if (Object.prototype.hasOwnProperty.call(servers, "timer-travel")) {
            delete servers["timer-travel"];
            await writeJsonObject(mcpPath, mcpDoc);
            modifiedFiles.push(mcpPath);
          }
        }
      }
      if (existsSync(hooksPath)) {
        const hooksDoc = await readJsonObject(hooksPath);
        if (hooksDoc.hooks && typeof hooksDoc.hooks === "object" && !Array.isArray(hooksDoc.hooks)) {
          const changed = removeHookEventEntries(hooksDoc.hooks as Record<string, unknown>, [
            "beforeSubmitPrompt",
            "beforeShellExecution",
          ]);
          if (changed) {
            await writeJsonObject(hooksPath, hooksDoc);
            modifiedFiles.push(hooksPath);
          }
        }
      }
      break;
    }
  }

  return { target, action: "uninstalled", modifiedFiles, notes: [] };
}
