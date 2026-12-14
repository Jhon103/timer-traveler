import { realpathSync } from "node:fs";
import path from "node:path";
import { sanitizeTerminalText } from "./format.js";

const SELF_TOOL_PATTERN = /^(?:mcp__)?timer[_-]travel(?:$|[_./:\s-])/;

const MUTATING_TOOL_PATTERN =
  /(^|[._/:\s-])(edit|multiedit|write|patch|apply|bash|shell|exec|execute|run|terminal|pty|delete|remove|rm|move|mv|rename|create|mkdir|replace|notebook|format|fix|install|codemode|save|update|insert|modify|unlink|chmod|copy|cp)($|[._/:\s-])/;

const BEARER_TOKEN_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const API_KEY_PREFIX_RE =
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const URL_CREDENTIALS_RE = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/g;
const SECRET_ASSIGNMENT_RE =
  /(\b[A-Za-z0-9_.-]*(?:password|passwd|pwd|token|secret|api[_-]?key|auth(?:_?token)?|access[_-]?key|private[_-]?key|client[_-]?secret)[A-Za-z0-9_.-]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s;,&|]+)/gi;
const CLI_SECRET_FLAG_RE =
  /((?:^|\s)--?(?:token|password|passwd|secret|api-key|auth-token|auth)(?:\s+|=))(?:"[^"]*"|'[^']*'|[^\s;,&|]+)/gi;

/**
 * Redacts common credentials, API keys, Bearer tokens, URL passwords, and
 * secret environment/CLI assignments from free-form text before persisting or displaying it.
 */
export function redactSensitiveText(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return text
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]$3")
    .replace(BEARER_TOKEN_RE, "$1[REDACTED]")
    .replace(API_KEY_PREFIX_RE, "[REDACTED]")
    .replace(SECRET_ASSIGNMENT_RE, "$1[REDACTED]")
    .replace(CLI_SECRET_FLAG_RE, "$1[REDACTED]");
}

function cleanSingleLine(text: string, maxLen: number): string {
  return redactSensitiveText(sanitizeTerminalText(text))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function isMutatingTool(toolName: string): boolean {
  const trimmed = toolName.trim();
  if (!trimmed) return false;

  const lower = trimmed.toLowerCase();
  if (SELF_TOOL_PATTERN.test(lower)) {
    return false;
  }

  // Split CamelCase boundaries (e.g. multiReplaceFileContent -> multi_replace_file_content)
  const normalized = trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();

  return MUTATING_TOOL_PATTERN.test(normalized);
}

function resolveRealPath(p: string): string {
  return typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
}

function canonicalizePathForRelative(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return resolveRealPath(resolved);
  } catch {
    // Walk up to the nearest existing ancestor so symlinked roots (e.g. macOS /var -> /private/var)
    // and Windows 8.3 short paths (e.g. RUNNER~1 -> runneradmin) still match for not-yet-created files.
    const trailing: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailing.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(resolveRealPath(current), ...trailing);
      } catch {
        // Keep walking up
      }
    }
  }
}

export function summarizeToolTarget(
  toolName: string,
  input: unknown,
  workspaceDir: string,
): string {
  const safeTool = cleanSingleLine(toolName, 40) || "tool";
  if (!input || typeof input !== "object") {
    return `Antes de ${safeTool}`;
  }
  const record = input as Record<string, unknown>;
  const pathKeys = [
    "filePath",
    "file_path",
    "TargetFile",
    "Path",
    "path",
    "target",
    "file",
    "filename",
    "notebook_path",
  ];
  for (const key of pathKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const rel = path.isAbsolute(val)
        ? path.relative(
            canonicalizePathForRelative(workspaceDir),
            canonicalizePathForRelative(val),
          )
        : val;
      const clean = cleanSingleLine(rel.replaceAll("\\", "/"), 60);
      if (clean) {
        return `Antes de ${safeTool}: ${clean}`;
      }
    }
  }
  const cmdKeys = ["command", "CommandLine", "cmd", "script"];
  for (const key of cmdKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const singleLine = cleanSingleLine(val, 48);
      if (singleLine) {
        return `Antes de ${safeTool}: ${singleLine}`;
      }
    }
  }
  return `Antes de ${safeTool}`;
}

export function extractPromptPreview(prompt: unknown): string {
  if (typeof prompt === "string" && prompt.trim()) {
    const clean = cleanSingleLine(prompt, 52);
    return clean ? `Antes del prompt: "${clean}"` : "Antes del prompt";
  }
  if (!prompt || typeof prompt !== "object") return "Antes del prompt";
  const record = prompt as Record<string, unknown>;
  for (const key of ["text", "prompt", "user_prompt", "message", "content"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const clean = cleanSingleLine(val, 52);
      if (clean) {
        return `Antes del prompt: "${clean}"`;
      }
    }
  }
  const parts = record.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) {
          const clean = cleanSingleLine(text, 52);
          if (clean) {
            return `Antes del prompt: "${clean}"`;
          }
        }
      }
    }
  }
  return "Antes del prompt";
}
