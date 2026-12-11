import path from "node:path";

const READ_ONLY_TOOL_PATTERN =
  /(^|[._-])(read|view|list|ls|glob|grep|search|find|fetch|webfetch|websearch|inspect|stat|status|diff|log|todo|question|ask|lsp|diagnostic|timer_travel)/i;

const MUTATING_TOOL_PATTERN =
  /(^|[._-])(edit|multiedit|write|patch|apply|bash|shell|exec|run|terminal|pty|delete|remove|rm|move|mv|rename|create|mkdir|replace|notebook|format|fix|install|codemode)/i;

export function isMutatingTool(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.startsWith("timer_travel") || normalized.startsWith("mcp__timer-travel")) {
    return false;
  }
  if (READ_ONLY_TOOL_PATTERN.test(normalized) && !MUTATING_TOOL_PATTERN.test(normalized)) {
    return false;
  }
  return MUTATING_TOOL_PATTERN.test(normalized);
}

export function summarizeToolTarget(
  toolName: string,
  input: unknown,
  workspaceDir: string,
): string {
  if (!input || typeof input !== "object") {
    return `Antes de ${toolName}`;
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
      const rel = path.isAbsolute(val) ? path.relative(workspaceDir, val) : val;
      const clean = rel.replaceAll("\\", "/").slice(0, 60);
      return `Antes de ${toolName}: ${clean}`;
    }
  }
  const cmdKeys = ["command", "CommandLine", "cmd", "script"];
  for (const key of cmdKeys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const singleLine = val.trim().replace(/\s+/g, " ").slice(0, 48);
      return `Antes de ${toolName}: ${singleLine}`;
    }
  }
  return `Antes de ${toolName}`;
}

export function extractPromptPreview(prompt: unknown): string {
  if (typeof prompt === "string" && prompt.trim()) {
    const clean = prompt.trim().replace(/\s+/g, " ").slice(0, 52);
    return `Antes del prompt: "${clean}"`;
  }
  if (!prompt || typeof prompt !== "object") return "Antes del prompt";
  const record = prompt as Record<string, unknown>;
  for (const key of ["text", "prompt", "user_prompt", "message", "content"]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      const clean = val.trim().replace(/\s+/g, " ").slice(0, 52);
      return `Antes del prompt: "${clean}"`;
    }
  }
  const parts = record.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (part && typeof part === "object") {
        const text = (part as Record<string, unknown>).text;
        if (typeof text === "string" && text.trim()) {
          const clean = text.trim().replace(/\s+/g, " ").slice(0, 52);
          return `Antes del prompt: "${clean}"`;
        }
      }
    }
  }
  return "Antes del prompt";
}
