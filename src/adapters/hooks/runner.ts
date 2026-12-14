#!/usr/bin/env node
import { realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  SnapshotEngine,
  extractPromptPreview,
  isMutatingTool,
  sanitizeTerminalText,
  summarizeToolTarget,
} from "../../core/index.js";

export const MAX_HOOK_STDIN_BYTES = 512 * 1024;

export interface HookPayload {
  readonly cwd?: string;
  readonly workspace?: string;
  readonly workspace_dir?: string;
  readonly project_dir?: string;
  readonly workspace_roots?: readonly string[];
  readonly hook_event_name?: string;
  readonly event?: string;
  readonly hookEvent?: string;
  readonly tool_name?: string;
  readonly toolName?: string;
  readonly tool?: string;
  readonly name?: string;
  readonly tool_input?: unknown;
  readonly toolInput?: unknown;
  readonly input?: unknown;
  readonly arguments?: unknown;
  readonly args?: unknown;
  readonly prompt?: unknown;
  readonly user_prompt?: unknown;
  readonly command?: string;
  readonly file_path?: string;
}

export interface HookRunOptions {
  readonly eventOverride?: "pre-tool" | "pre-prompt" | "auto";
  readonly cwdOverride?: string;
  readonly storageRoot?: string;
}

export interface HookRunResult {
  readonly handled: boolean;
  readonly captured: boolean;
  readonly reason: string;
  readonly snapshotSeq?: number;
}

const POST_OR_NON_PRE_EVENT_RE =
  /^(?:post|after)|(?:^|[_.-])(?:post|after)[_-]?(?:tool|agent|shell|edit|write)|^(?:stop|subagentstop|notification|session[_-]?end|tool[_-]?error|precompact)$/;

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function isSamePath(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function isSameOrSubdir(parent: string, child: string): boolean {
  const rel = path.relative(normalizeForCompare(parent), normalizeForCompare(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function canonicalizeExistingDir(candidate: unknown): string | null {
  const raw = asNonEmptyString(candidate);
  if (!raw || raw.includes("\0")) return null;
  try {
    const resolved = path.resolve(raw);
    const info = statSync(resolved);
    if (!info.isDirectory()) return null;
    return typeof realpathSync.native === "function"
      ? realpathSync.native(resolved)
      : realpathSync(resolved);
  } catch {
    return null;
  }
}

function isSafeWorkspaceDir(canonicalDir: string): boolean {
  if (path.parse(canonicalDir).root === canonicalDir) {
    return false;
  }
  const homeCanonical = canonicalizeExistingDir(os.homedir());
  if (homeCanonical && isSamePath(canonicalDir, homeCanonical)) {
    return false;
  }
  return true;
}

function validateSafeWorkspaceCandidate(candidate: unknown): string | null {
  const canonical = canonicalizeExistingDir(candidate);
  if (!canonical) return null;
  if (!isSafeWorkspaceDir(canonical)) return null;
  return canonical;
}

function resolveWorkspaceDir(payload: HookPayload, cwdOverride?: string): string | null {
  // 1. Explicit CLI/programmatic override has highest priority
  if (cwdOverride !== undefined) {
    return validateSafeWorkspaceCandidate(cwdOverride);
  }

  // 2. Trusted host environment variables take precedence over untrusted stdin fields
  const trustedEnvCandidates = [
    process.env.CLAUDE_PROJECT_DIR,
    process.env.CODEX_PROJECT_DIR,
    process.env.GEMINI_PROJECT_DIR,
    process.env.TIMER_TRAVEL_CWD,
  ];
  let trustedEnvDir: string | null = null;
  for (const envCandidate of trustedEnvCandidates) {
    const valid = validateSafeWorkspaceCandidate(envCandidate);
    if (valid) {
      trustedEnvDir = valid;
      break;
    }
  }

  const rawPayloadCandidates: unknown[] = [
    payload.cwd,
    payload.workspace,
    payload.workspace_dir,
    payload.project_dir,
    Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : undefined,
  ];

  if (trustedEnvDir) {
    // Allow a payload directory ONLY if it stays strictly inside the trusted project root
    for (const candidate of rawPayloadCandidates) {
      const valid = validateSafeWorkspaceCandidate(candidate);
      if (valid && isSameOrSubdir(trustedEnvDir, valid)) {
        return valid;
      }
    }
    return trustedEnvDir;
  }

  // 3. No trusted env var set: evaluate payload workspace fields if any were provided
  let payloadSpecifiedWorkspace = false;
  for (const candidate of rawPayloadCandidates) {
    if (candidate !== undefined && candidate !== null && candidate !== "") {
      payloadSpecifiedWorkspace = true;
      const valid = validateSafeWorkspaceCandidate(candidate);
      if (valid) return valid;
    }
  }

  // If payload explicitly specified an invalid/unsafe path (e.g., "/" or a regular file), reject it
  if (payloadSpecifiedWorkspace) {
    return null;
  }

  // 4. Fallback to process.cwd() only when no workspace path was provided
  return validateSafeWorkspaceCandidate(process.cwd());
}

function resolveEventKind(
  payload: HookPayload,
  override?: "pre-tool" | "pre-prompt" | "auto",
): "pre-tool" | "pre-prompt" | "ignore" {
  if (override === "pre-tool" || override === "pre-prompt") {
    return override;
  }

  const rawEvent = (
    asNonEmptyString(payload.hook_event_name) ??
    asNonEmptyString(payload.event) ??
    asNonEmptyString(payload.hookEvent) ??
    ""
  ).toLowerCase();

  if (rawEvent && POST_OR_NON_PRE_EVENT_RE.test(rawEvent)) {
    return "ignore";
  }

  if (
    rawEvent.includes("prompt") ||
    rawEvent.includes("beforeagent") ||
    rawEvent.includes("before_agent") ||
    rawEvent.includes("user_prompt")
  ) {
    return "pre-prompt";
  }

  if (
    rawEvent.includes("tool") ||
    rawEvent.includes("shell") ||
    rawEvent.includes("edit") ||
    rawEvent.includes("write") ||
    asNonEmptyString(payload.tool_name) ||
    asNonEmptyString(payload.toolName) ||
    asNonEmptyString(payload.tool) ||
    asNonEmptyString(payload.command) ||
    asNonEmptyString(payload.file_path)
  ) {
    return "pre-tool";
  }

  if (payload.prompt !== undefined || payload.user_prompt !== undefined) {
    return "pre-prompt";
  }

  return "ignore";
}

export async function handleHookPayload(
  payload: HookPayload,
  options?: HookRunOptions,
): Promise<HookRunResult> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { handled: true, captured: false, reason: "invalid payload" };
  }

  const workspaceDir = resolveWorkspaceDir(payload, options?.cwdOverride);
  if (!workspaceDir) {
    return { handled: true, captured: false, reason: "invalid workspace" };
  }

  const kind = resolveEventKind(payload, options?.eventOverride);
  if (kind === "ignore") {
    return { handled: true, captured: false, reason: "ignored hook event" };
  }

  const engine = new SnapshotEngine({
    workspaceDir,
    storageRoot: options?.storageRoot,
  });

  const config = await engine.getConfig();
  if (!config.autoCapture) {
    return { handled: true, captured: false, reason: "autoCapture disabled" };
  }

  if (kind === "pre-prompt") {
    if (!config.captureBeforePrompt) {
      return { handled: true, captured: false, reason: "captureBeforePrompt disabled" };
    }
    const label = extractPromptPreview(payload.prompt ?? payload.user_prompt ?? payload);
    const res = await engine.capture({
      label,
      trigger: "auto-prompt",
      action: "prompt",
      force: false,
    });
    return {
      handled: true,
      captured: res.created,
      reason: res.created ? "captured" : (res.skippedReason ?? "skipped"),
      snapshotSeq: res.snapshot?.seq,
    };
  }

  // pre-tool
  const toolName =
    asNonEmptyString(payload.tool_name) ??
    asNonEmptyString(payload.toolName) ??
    asNonEmptyString(payload.tool) ??
    asNonEmptyString(payload.name) ??
    (asNonEmptyString(payload.command)
      ? "shell"
      : asNonEmptyString(payload.file_path)
        ? "edit"
        : "");

  if (!toolName) {
    return { handled: true, captured: false, reason: "missing tool name" };
  }

  if (!isMutatingTool(toolName)) {
    return {
      handled: true,
      captured: false,
      reason: `read-only tool: ${sanitizeTerminalText(toolName)}`,
    };
  }

  const commandStr = asNonEmptyString(payload.command);
  const filePathStr = asNonEmptyString(payload.file_path);

  const toolInput =
    payload.tool_input ??
    payload.toolInput ??
    payload.input ??
    payload.arguments ??
    payload.args ??
    (commandStr
      ? { command: commandStr }
      : filePathStr
        ? { file_path: filePathStr }
        : undefined);

  const label = summarizeToolTarget(toolName, toolInput, workspaceDir);
  const res = await engine.capture({
    label,
    trigger: "auto-tool",
    action: sanitizeTerminalText(toolName),
    force: false,
  });

  return {
    handled: true,
    captured: res.created,
    reason: res.created ? "captured" : (res.skippedReason ?? "skipped"),
    snapshotSeq: res.snapshot?.seq,
  };
}

interface StdinReadResult {
  readonly raw: string;
  readonly truncated: boolean;
}

async function readStdinWithTimeout(
  idleMs = 250,
  maxMs = 1200,
  maxBytes = MAX_HOOK_STDIN_BYTES,
): Promise<StdinReadResult> {
  if (process.stdin.isTTY) return { raw: "", truncated: false };
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let receivedData = false;
    let truncated = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
      process.stdin.pause();
      if (typeof process.stdin.unref === "function") {
        process.stdin.unref();
      }
      resolve({
        raw: Buffer.concat(chunks, totalBytes).toString("utf8"),
        truncated,
      });
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      receivedData = true;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const remaining = maxBytes - totalBytes;
      if (buf.length >= remaining) {
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    };

    const onEnd = () => finish();
    const onError = () => finish();

    const idleTimer = setTimeout(() => {
      if (!receivedData) finish();
    }, idleMs);
    const hardTimer = setTimeout(finish, maxMs);

    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

function extractStringFieldFromPrefix(prefix: string, fieldName: string): string | undefined {
  const escapedKey = `"${fieldName}"`;
  const idx = prefix.indexOf(escapedKey);
  if (idx === -1) return undefined;
  const afterKey = prefix.slice(idx + escapedKey.length, idx + escapedKey.length + 320);
  const match = /^\s*:\s*"((?:[^"\\]|\\.){1,256})"/.exec(afterKey);
  if (!match) return undefined;
  try {
    const decoded = JSON.parse(`"${match[1]}"`) as unknown;
    return typeof decoded === "string" ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function extractFallbackPayloadFromTruncatedJson(raw: string): HookPayload {
  const prefix = raw.slice(0, 8192);
  const out: Record<string, unknown> = {};
  for (const key of [
    "cwd",
    "workspace",
    "workspace_dir",
    "project_dir",
    "hook_event_name",
    "event",
    "hookEvent",
    "tool_name",
    "toolName",
    "tool",
    "file_path",
  ]) {
    const val = extractStringFieldFromPrefix(prefix, key);
    if (val !== undefined) out[key] = val;
  }
  return out as HookPayload;
}

function parseArgs(argv: readonly string[]): HookRunOptions {
  let eventOverride: "pre-tool" | "pre-prompt" | "auto" = "auto";
  let cwdOverride: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--event" && argv[i + 1]) {
      const val = argv[++i]!.toLowerCase();
      if (val === "pre-tool" || val === "pre-prompt" || val === "auto") {
        eventOverride = val;
      }
    } else if (arg === "--cwd" && argv[i + 1]) {
      cwdOverride = argv[++i];
    }
  }
  return { eventOverride, cwdOverride };
}

export async function runHookCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  try {
    const opts = parseArgs(argv);
    const { raw, truncated } = await readStdinWithTimeout();
    const trimmed = raw.trim();
    let payload: HookPayload = {};
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as HookPayload;
        }
      } catch {
        // If stdin was capped because a large Write/Edit tool exceeded MAX_HOOK_STDIN_BYTES,
        // recover top-level metadata safely; otherwise keep {} so pre-tool skips without bypass.
        if (truncated) {
          payload = extractFallbackPayloadFromTruncatedJson(trimmed);
        }
      }
    }
    await handleHookPayload(payload, opts);
  } catch {
    // Hooks must never crash or block the host harness
  }
}

function isExecutedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    const argvPath = realpathSync(path.resolve(process.argv[1]));
    const modulePath = realpathSync(fileURLToPath(import.meta.url));
    return argvPath === modulePath;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isExecutedDirectly()) {
  void runHookCli();
}
