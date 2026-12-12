#!/usr/bin/env node
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  SnapshotEngine,
  extractPromptPreview,
  isMutatingTool,
  summarizeToolTarget,
} from "../../core/index.js";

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

function resolveWorkspaceDir(payload: HookPayload, cwdOverride?: string): string {
  const candidates = [
    cwdOverride,
    payload.cwd,
    payload.workspace,
    payload.workspace_dir,
    payload.project_dir,
    Array.isArray(payload.workspace_roots) ? payload.workspace_roots[0] : undefined,
    process.env.CLAUDE_PROJECT_DIR,
    process.env.CODEX_PROJECT_DIR,
    process.env.TIMER_TRAVEL_CWD,
    process.cwd(),
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      const resolved = path.resolve(candidate.trim());
      if (existsSync(resolved)) return resolved;
    }
  }
  return process.cwd();
}

function resolveEventKind(
  payload: HookPayload,
  override?: "pre-tool" | "pre-prompt" | "auto",
): "pre-tool" | "pre-prompt" {
  if (override === "pre-tool" || override === "pre-prompt") {
    return override;
  }

  const rawEvent = (
    payload.hook_event_name ??
    payload.event ??
    payload.hookEvent ??
    ""
  ).toLowerCase();

  if (
    rawEvent.includes("prompt") ||
    rawEvent.includes("beforeagent") ||
    rawEvent.includes("user_prompt")
  ) {
    return "pre-prompt";
  }

  if (
    rawEvent.includes("tool") ||
    rawEvent.includes("shell") ||
    rawEvent.includes("edit") ||
    rawEvent.includes("write") ||
    payload.tool_name ||
    payload.toolName ||
    payload.tool ||
    payload.command ||
    payload.file_path
  ) {
    return "pre-tool";
  }

  if (payload.prompt !== undefined || payload.user_prompt !== undefined) {
    return "pre-prompt";
  }

  return "pre-tool";
}

export async function handleHookPayload(
  payload: HookPayload,
  options?: HookRunOptions,
): Promise<HookRunResult> {
  const workspaceDir = resolveWorkspaceDir(payload, options?.cwdOverride);
  const engine = new SnapshotEngine({
    workspaceDir,
    storageRoot: options?.storageRoot,
  });

  const config = await engine.getConfig();
  if (!config.autoCapture) {
    return { handled: true, captured: false, reason: "autoCapture disabled" };
  }

  const kind = resolveEventKind(payload, options?.eventOverride);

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
    payload.tool_name ??
    payload.toolName ??
    payload.tool ??
    payload.name ??
    (payload.command ? "shell" : payload.file_path ? "edit" : "");

  if (toolName && !isMutatingTool(toolName)) {
    return { handled: true, captured: false, reason: `read-only tool: ${toolName}` };
  }

  const toolInput =
    payload.tool_input ??
    payload.toolInput ??
    payload.input ??
    payload.arguments ??
    payload.args ??
    (payload.command
      ? { command: payload.command }
      : payload.file_path
        ? { file_path: payload.file_path }
        : undefined);

  const label = summarizeToolTarget(toolName || "action", toolInput, workspaceDir);
  const res = await engine.capture({
    label,
    trigger: "auto-tool",
    action: toolName || "action",
    force: false,
  });

  return {
    handled: true,
    captured: res.created,
    reason: res.created ? "captured" : (res.skippedReason ?? "skipped"),
    snapshotSeq: res.snapshot?.seq,
  };
}

async function readStdinWithTimeout(idleMs = 250, maxMs = 1200): Promise<string> {
  if (process.stdin.isTTY) return "";
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let receivedData = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      process.stdin.removeAllListeners();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };

    const idleTimer = setTimeout(() => {
      if (!receivedData) finish();
    }, idleMs);
    const hardTimer = setTimeout(finish, maxMs);

    process.stdin.on("data", (chunk: Buffer | string) => {
      receivedData = true;
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    process.stdin.resume();
  });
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
    const raw = (await readStdinWithTimeout()).trim();
    let payload: HookPayload = {};
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object") {
          payload = parsed as HookPayload;
        }
      } catch {
        // Non-JSON stdin should never fail or block the tool
      }
    }
    await handleHookPayload(payload, opts);
  } catch {
    // Hooks must never crash or block the host harness
  }
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  void runHookCli();
}
