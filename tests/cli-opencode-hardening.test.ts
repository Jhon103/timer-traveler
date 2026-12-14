import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runInstallCommand } from "../dist/cli/index.js";
import { SnapshotEngine } from "../dist/core/index.js";
import serverPlugin from "../dist/adapters/opencode/server.js";
import tuiPlugin from "../dist/adapters/opencode/tui.js";

const CLI_BIN = path.resolve(process.cwd(), "dist", "cli", "index.js");

function runCliProc(
  args: readonly string[],
  opts: { readonly cwd: string; readonly storageRoot: string },
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: opts.cwd,
    env: {
      ...process.env,
      TIMER_TRAVEL_HOME: opts.storageRoot,
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("CLI Hardening (A-03, A-10, A-12, A-16, A-19, A-20)", () => {
  it("validates numeric flags strictly for config --max and list --limit/--offset", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-cli-nums-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "a.txt"), "v1\n");

      // Non-numeric --max
      const badAlpha = runCliProc(["config", "--max", "abc"], { cwd: workspaceDir, storageRoot });
      assert.notEqual(badAlpha.status, 0);
      assert.match(badAlpha.stderr, /inválido/i);

      // Trailing garbage --max 10abc
      const badTrailing = runCliProc(["config", "--max", "10abc"], { cwd: workspaceDir, storageRoot });
      assert.notEqual(badTrailing.status, 0);

      // Missing value after --max
      const missingVal = runCliProc(["config", "--max"], { cwd: workspaceDir, storageRoot });
      assert.notEqual(missingVal.status, 0);
      assert.match(missingVal.stderr, /falta/i);

      // Out of range --max 1 and --max 9999
      assert.notEqual(
        runCliProc(["config", "--max", "1"], { cwd: workspaceDir, storageRoot }).status,
        0,
      );
      assert.notEqual(
        runCliProc(["config", "--max", "9999"], { cwd: workspaceDir, storageRoot }).status,
        0,
      );

      // Valid --max
      const okMax = runCliProc(["config", "--max", "15"], { cwd: workspaceDir, storageRoot });
      assert.equal(okMax.status, 0);
      assert.match(okMax.stdout, /maxSnapshots = 15/);

      // Config read (metadata-only)
      const cfgOut = runCliProc(["config"], { cwd: workspaceDir, storageRoot });
      assert.equal(cfgOut.status, 0);
      const parsedCfg = JSON.parse(cfgOut.stdout) as { config: { maxSnapshots: number } };
      assert.equal(parsedCfg.config.maxSnapshots, 15);

      // Invalid list --limit
      assert.notEqual(
        runCliProc(["list", "--limit", "abc"], { cwd: workspaceDir, storageRoot }).status,
        0,
      );
      assert.notEqual(
        runCliProc(["list", "--limit", "0"], { cwd: workspaceDir, storageRoot }).status,
        0,
      );

      // Create 3 snapshots and verify pagination
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      for (let i = 1; i <= 3; i++) {
        await writeFile(path.join(workspaceDir, "a.txt"), `v${i}\n`);
        await engine.capture({ label: `Snap ${i}`, trigger: "manual", force: true });
      }

      const paged = runCliProc(["list", "--limit", "1", "--offset", "1"], {
        cwd: workspaceDir,
        storageRoot,
      });
      assert.equal(paged.status, 0);
      assert.match(paged.stdout, /Snap 2/);
      assert.doesNotMatch(paged.stdout, /Snap 3/);
      assert.match(paged.stdout, /Mostrando 2-2 de 3 snapshots/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses clear in non-TTY without --yes and clears with --yes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-cli-clear-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "file.txt"), "hello\n");
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      await engine.capture({ label: "Keep me", trigger: "manual", force: true });

      const refused = runCliProc(["clear"], { cwd: workspaceDir, storageRoot });
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /--yes/);

      // Snapshot must still exist
      assert.equal((await engine.getQuickCounts()).snapshotCount, 1);

      const confirmed = runCliProc(["clear", "--yes"], { cwd: workspaceDir, storageRoot });
      assert.equal(confirmed.status, 0);
      assert.equal((await engine.getQuickCounts()).snapshotCount, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("sanitizes ANSI escapes in CLI list/diff output and shows truncation notice on large diffs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-cli-ansi-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "safe.txt"), "line1\n");
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      await engine.capture({
        label: "Test \x1b[31mRED\x1b[0m \x1b]52;c;ZXZpbA==\x07 label",
        trigger: "manual",
        force: true,
      });

      // Inject ANSI escape sequences in file content and create 45 extra files to exceed 40-file cap
      await writeFile(
        path.join(workspaceDir, "safe.txt"),
        "line1\n\x1b[2J\x1b[31mFAKE_PROMPT\x1b[0m\x1b]8;;https://evil.example\x07link\x1b]8;;\x07\n",
      );
      for (let i = 0; i < 45; i++) {
        await writeFile(path.join(workspaceDir, `extra_${String(i).padStart(2, "0")}.txt`), `c${i}\n`);
      }

      const listRes = runCliProc(["list"], { cwd: workspaceDir, storageRoot });
      assert.equal(listRes.status, 0);
      assert.equal(listRes.stdout.includes("\x1b"), false, "list output must not contain ESC");

      const diffRes = runCliProc(["diff", "#1"], { cwd: workspaceDir, storageRoot });
      assert.equal(diffRes.status, 0);
      assert.equal(diffRes.stdout.includes("\x1b"), false, "diff output must not contain ESC");
      assert.match(diffRes.stdout, /\.\.\. y \d+ archivo\(s\) más\./);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous snapshot prefix refs in diff and delete", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-cli-ambig-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "a.txt"), "1\n");
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      await engine.capture({ label: "One", trigger: "manual", force: true });
      await writeFile(path.join(workspaceDir, "a.txt"), "2\n");
      await engine.capture({ label: "Two", trigger: "manual", force: true });

      const ambigDiff = runCliProc(["diff", "snap_"], { cwd: workspaceDir, storageRoot });
      assert.notEqual(ambigDiff.status, 0);
      assert.match(ambigDiff.stderr, /ambigua/i);

      const ambigDel = runCliProc(["delete", "snap_"], { cwd: workspaceDir, storageRoot });
      assert.notEqual(ambigDel.status, 0);
      assert.match(ambigDel.stderr, /ambigua/i);
      assert.equal((await engine.getQuickCounts()).snapshotCount, 2);

      // Exact #1 delete succeeds
      const okDel = runCliProc(["delete", "#1"], { cwd: workspaceDir, storageRoot });
      assert.equal(okDel.status, 0);
      assert.equal((await engine.getQuickCounts()).snapshotCount, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("prints Desinstalar on uninstall menu and continues across per-target installer errors", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const prevExit = process.exitCode;

    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "));

    try {
      process.exitCode = undefined;
      await runInstallCommand(["--project"], "uninstall", {
        isTTY: false,
        detectFn: () => [
          { target: "opencode", label: "OpenCode", detected: true, configDir: "/tmp/oc" },
        ],
      });
      const combinedLogs = logs.join("\n");
      assert.match(combinedLogs, /Desinstalar de todos los entornos detectados/);
      assert.doesNotMatch(combinedLogs, /Instalar en todos los entornos detectados/);
      assert.equal(process.exitCode, 1);

      // Per-target error resilience
      logs.length = 0;
      errors.length = 0;
      process.exitCode = undefined;
      const attempted: string[] = [];
      await runInstallCommand(["all"], "install", {
        installFn: async (target) => {
          attempted.push(target);
          if (target === "opencode") {
            throw new Error("corrupt opencode.json");
          }
          return { target, action: "installed", modifiedFiles: [], notes: [] };
        },
      });
      assert.equal(attempted.length, 5, "All 5 harnesses should be attempted despite first failing");
      assert.equal(process.exitCode, 1);
      assert.ok(errors.some((e) => e.includes("opencode") && e.includes("corrupt opencode.json")));
      assert.ok(logs.some((l) => l.includes("claude-code")));
    } finally {
      console.log = origLog;
      console.error = origErr;
      process.exitCode = prevExit;
    }
  });

  it("validates watch --interval strictly and shuts down cleanly on SIGINT", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-cli-watch-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "w.txt"), "initial\n");

      const badInterval = runCliProc(["watch", "--interval", "abc"], {
        cwd: workspaceDir,
        storageRoot,
      });
      assert.notEqual(badInterval.status, 0);
      assert.match(badInterval.stderr, /--interval/);

      const tooFast = runCliProc(["watch", "--interval", "100"], {
        cwd: workspaceDir,
        storageRoot,
      });
      assert.notEqual(tooFast.status, 0);

      // Spawn real watch process and stop cleanly with SIGINT
      const child = spawn(process.execPath, [CLI_BIN, "watch", "--interval", "5000"], {
        cwd: workspaceDir,
        env: { ...process.env, TIMER_TRAVEL_HOME: storageRoot },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let sentSigint = false;

      const { code: exitCode, signal } = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        const killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`watch did not shut down in time; stdout=${stdout} stderr=${stderr}`));
        }, 10_000);

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (!sentSigint && stdout.includes("Watch: estado inicial")) {
            sentSigint = true;
            child.kill("SIGINT");
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("close", (code, sig) => {
          clearTimeout(killTimer);
          resolve({ code, signal: sig });
        });
      });

      assert.match(stdout, /Watch: estado inicial/);
      if (process.platform === "win32") {
        // On Windows, child.kill("SIGINT") invokes TerminateProcess without running JS SIGINT handlers.
        assert.ok(
          exitCode === 0 || signal === "SIGINT",
          `Expected exit 0 or SIGINT termination on Windows, got code=${exitCode} signal=${signal}; stderr=${stderr}`,
        );
      } else {
        assert.equal(exitCode, 0, `Expected clean exit 0, got ${exitCode}; stderr=${stderr}`);
        assert.match(stdout, /Timer Travel Watch detenido/);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("OpenCode Server Plugin Hardening (A-10, A-12, A-13, A-18)", () => {
  type RpcErrorResult = { readonly __rpcError: true; readonly code: string; readonly message: string };
  type HandlerFn = (input: unknown, ctx: { error: (code: string, data: string, msg: string) => RpcErrorResult }) => Promise<unknown>;

  function createMockServerCtx(workspaceDir: string, storageRoot: string) {
    let handlers: Record<string, HandlerFn> = {};
    const emittedEvents: Array<{ name: string; data: Record<string, unknown> }> = [];
    let promptHookFn: ((input: { prompt: unknown }) => Promise<void>) | null = null;
    let toolHookFn: ((input: { tool: string; input: unknown }) => Promise<void>) | null = null;
    const tools: Record<string, (input: unknown) => Promise<{ content: string }>> = {};

    const callCtx = {
      signal: new AbortController().signal,
      error: (code: string, _data: string, message: string): RpcErrorResult => ({
        __rpcError: true,
        code,
        message,
      }),
    };

    const ctx = {
      location: { directory: workspaceDir },
      options: { storageRoot, autoCapture: true },
      rpc: {
        register: async (_def: unknown, regHandlers: Record<string, HandlerFn>) => {
          handlers = regHandlers;
          return {
            events: {
              emit: async (name: string, data: Record<string, unknown>) => {
                emittedEvents.push({ name, data });
              },
            },
            dispose: async () => {},
          };
        },
      },
      session: {
        hook: async (_name: string, fn: (input: { prompt: unknown }) => Promise<void>) => {
          promptHookFn = fn;
          return { dispose: async () => {} };
        },
      },
      tool: {
        hook: async (_name: string, fn: (input: { tool: string; input: unknown }) => Promise<void>) => {
          toolHookFn = fn;
          return { dispose: async () => {} };
        },
        transform: async (fn: (editor: { add: (t: { name: string; execute: (input: unknown) => Promise<{ content: string }> }) => void }) => void) => {
          fn({
            add: (t) => {
              tools[t.name] = t.execute;
            },
          });
          return { dispose: async () => {} };
        },
      },
    };

    return {
      ctx,
      call: (name: string, input?: unknown) => handlers[name]!(input, callCtx),
      emittedEvents,
      runPromptHook: (prompt: unknown) => promptHookFn!({ prompt }),
      runToolHook: (tool: string, input: unknown) => toolHookFn!({ tool, input }),
      tools,
    };
  }

  it("boots non-blockingly, maps typed SnapshotEngineError codes, validates inputs, and redacts secrets in events", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-server-test-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "app.ts"), "export const v = 1;\n");
      const mock = createMockServerCtx(workspaceDir, storageRoot);

      const dispose = await serverPlugin.setup(mock.ctx as never);

      // Wait briefly for non-blocking background baseline capture to emit timeline.updated
      const deadline = Date.now() + 3000;
      while (mock.emittedEvents.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(
        mock.emittedEvents.some((e) => e.name === "timeline.updated" && e.data.reason === "initial"),
        "Background baseline capture should emit initial timeline.updated",
      );

      // Lightweight metadata RPCs
      const qc = (await mock.call("quickCounts", {})) as { snapshotCount: number; maxSnapshots: number };
      assert.equal(qc.snapshotCount, 1);
      assert.equal(qc.maxSnapshots, 20);

      const meta = (await mock.call("metadataStatus", {})) as { snapshots: unknown[] };
      assert.equal(meta.snapshots.length, 1);

      // Input validation returns typed invalid_input instead of throwing
      const badRestore = (await mock.call("restore", { snapshotId: 123 })) as RpcErrorResult;
      assert.equal(badRestore.__rpcError, true);
      assert.equal(badRestore.code, "invalid_input");

      const badDiff = (await mock.call("diff", null)) as RpcErrorResult;
      assert.equal(badDiff.__rpcError, true);
      assert.equal(badDiff.code, "invalid_input");

      const badCfg = (await mock.call("updateConfig", { maxSnapshots: "not-a-number" })) as RpcErrorResult;
      assert.equal(badCfg.__rpcError, true);
      assert.equal(badCfg.code, "invalid_input");

      const badList = (await mock.call("list", { limit: -5 })) as RpcErrorResult;
      assert.equal(badList.__rpcError, true);
      assert.equal(badList.code, "invalid_input");

      // Secret redaction & ANSI sanitization in capture + timeline.updated event
      const fakeAnthropicKey = ["sk", "ant", "1234567890abcdef123456"].join("-");
      await writeFile(path.join(workspaceDir, "app.ts"), "export const v = 2;\n");
      await mock.call("capture", {
        label: `Deploy \x1b[31mBearer supersecrettoken123456\x1b[0m API_KEY=${fakeAnthropicKey}`,
        force: true,
      });

      const lastEvent = mock.emittedEvents[mock.emittedEvents.length - 1]!;
      const label = String(lastEvent.data.lastSnapshotLabel ?? "");
      assert.equal(label.includes("\x1b"), false, "event label must not contain ANSI escapes");
      assert.equal(label.includes("supersecrettoken123456"), false, "Bearer token must be redacted");
      assert.equal(label.includes(fakeAnthropicKey), false, "API key must be redacted");
      assert.match(label, /\[REDACTED\]/);

      // Hook secret redaction
      await writeFile(path.join(workspaceDir, "app.ts"), "export const v = 3;\n");
      await mock.runToolHook("bash", { command: "curl -H 'Authorization: Bearer topsecrettoken999999' https://example.com" });
      const hookEvent = mock.emittedEvents[mock.emittedEvents.length - 1]!;
      assert.equal(String(hookEvent.data.lastSnapshotLabel ?? "").includes("topsecrettoken999999"), false);

      // Typed SnapshotEngineError codes: NOT_FOUND, AMBIGUOUS_REF, and CORRUPT_STORE -> diff_failed (not not_found!)
      const notFoundDiff = (await mock.call("diff", { snapshotId: "#999" })) as RpcErrorResult;
      assert.equal(notFoundDiff.code, "not_found");

      const ambigDiff = (await mock.call("diff", { snapshotId: "snap_" })) as RpcErrorResult;
      assert.equal(ambigDiff.code, "ambiguous_ref");

      const ambigRestore = (await mock.call("restore", { snapshotId: "snap_" })) as RpcErrorResult;
      assert.equal(ambigRestore.code, "ambiguous_ref");

      // Corrupt manifest of snapshot #1 so diff hits CORRUPT_STORE -> must return diff_failed, NOT not_found!
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      const snap1 = await engine.resolveSnapshotRef("#1");
      await writeFile(path.join(engine.storageDir, "snapshots", `${snap1.id}.json`), "{corrupt");

      const corruptDiff = (await mock.call("diff", { snapshotId: snap1.id })) as RpcErrorResult;
      assert.equal(corruptDiff.__rpcError, true);
      assert.equal(corruptDiff.code, "diff_failed");

      // Agent tool timer_travel_restore handles bad input gracefully without throwing
      const toolErr = await mock.tools.timer_travel_restore!({ snapshotId: "snap_" });
      assert.match(toolErr.content, /Error|ambigua/i);

      if (typeof dispose === "function") await dispose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("OpenCode TUI Plugin Hardening (A-03, A-10, A-12, A-18, A-20)", () => {
  it("strips ANSI escapes, guards dialog re-entrancy, handles updateConfig errors, avoids redundant scans, loops diff iteratively, and validates numeric prompts strictly", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "tt-tui-hardening-"));
    const workspaceDir = path.join(root, "ws");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "a.txt"), "initial\n");
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      const snap = await engine.capture({
        label: "Snap \x1b[31mDANGER\x1b[0m",
        trigger: "manual",
        force: true,
      });
      assert.ok(snap.snapshot);

      // Modify with ANSI escape and long minified line + 15 extra files to verify alert truncation
      await writeFile(
        path.join(workspaceDir, "a.txt"),
        `\x1b[2J\x1b]52;c;YWJj\x07${"X".repeat(400)}\n`,
      );
      for (let i = 0; i < 15; i++) {
        await writeFile(path.join(workspaceDir, `f${i}.txt`), `val-${i}\n`);
      }

      const registeredCommands: Array<{ id: string; run: (input?: string) => Promise<void> | void }> = [];
      const toasts: Array<{ message: string; variant?: string }> = [];
      const alerts: Array<{ title: string; message: string }> = [];

      let statusCalls = 0;
      let quickCountsCalls = 0;
      let metadataStatusCalls = 0;
      let diffCalls = 0;
      let updateConfigCalls = 0;
      let failNextUpdateConfig = false;

      let selectHandler: (opts: { title: string; options: Array<{ title: string; value: unknown }> }) => Promise<unknown> = async () => undefined;
      let promptHandler: (opts: { title: string }) => Promise<string | undefined> = async () => undefined;

      const mockCtx = {
        options: {},
        location: { directory: workspaceDir },
        data: { location: { default: () => ({ directory: workspaceDir }) } },
        storage: {
          memory: (_key: string, opts: { initial: Record<string, unknown> }) => {
            const state = { ...opts.initial };
            return [state, (mutate: (draft: Record<string, unknown>) => void) => mutate(state)] as const;
          },
        },
        client: {
          rpc: () => ({
            status: async () => {
              statusCalls++;
              return engine.getStatus();
            },
            quickCounts: async () => {
              quickCountsCalls++;
              return engine.getQuickCounts();
            },
            metadataStatus: async () => {
              metadataStatusCalls++;
              return engine.getMetadataStatus();
            },
            capture: (input: { label?: string; force?: boolean }) =>
              engine.capture({ label: input?.label ?? "Manual", trigger: "manual", force: input?.force ?? true }),
            restore: (input: { snapshotId: string }) => engine.restore(input.snapshotId),
            undo: () => engine.undo(),
            diff: async (input: { snapshotId: string }) => {
              diffCalls++;
              return engine.diffAgainstLive(input.snapshotId);
            },
            deleteSnapshot: (input: { snapshotId: string }) => engine.deleteSnapshot(input.snapshotId),
            clearAll: () => engine.clearAll(),
            updateConfig: async (patch: Record<string, unknown>) => {
              updateConfigCalls++;
              if (failNextUpdateConfig) {
                failNextUpdateConfig = false;
                throw new Error("RPC \x1b[31mboom\x1b[0m");
              }
              return engine.updateConfig(patch);
            },
            events: { on: () => () => {} },
          }),
        },
        keymap: {
          layer: (factory: () => { commands?: typeof registeredCommands }) => {
            const layer = factory();
            if (layer.commands) registeredCommands.push(...layer.commands);
          },
        },
        ui: {
          toast: {
            show: (opts: { message: string; variant?: string }) => {
              toasts.push(opts);
            },
          },
          dialog: {
            clear: () => {},
            alert: async (opts: { title: string; message: string }) => {
              alerts.push(opts);
            },
            prompt: (opts: { title: string }) => promptHandler(opts),
            confirm: async () => false,
            select: (opts: { title: string; options: Array<{ title: string; value: unknown }> }) =>
              selectHandler(opts),
          },
        },
      };

      const cleanup = await tuiPlugin.setup(mockCtx as never);

      // Boot warm-up should use quickCounts, NOT full rpc.status!
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(quickCountsCalls, 1, "Boot warm-up must prefer quickCounts");
      assert.equal(statusCalls, 0, "Boot warm-up must not call full rpc.status");

      const openCmd = registeredCommands.find((c) => c.id === "timer-travel.open")!;
      const configCmd = registeredCommands.find((c) => c.id === "timer-travel.config")!;

      // 1. Re-entrancy guard: launch openCmd while first dialog is pending
      let releaseSelect!: () => void;
      let selectInvocations = 0;
      selectHandler = async () => {
        selectInvocations++;
        await new Promise<void>((r) => {
          releaseSelect = r;
        });
        return undefined;
      };
      const firstRun = openCmd.run();
      await new Promise((r) => setTimeout(r, 20));
      // Concurrent invocations must be ignored while active
      await openCmd.run();
      await configCmd.run();
      assert.equal(selectInvocations, 1, "Re-entrancy guard must block overlapping dialogs");
      releaseSelect();
      await firstRun;

      // 2. ANSI stripping, diff truncation, iterative diff loop (5 diffs + back -> NO extra rpc.status!)
      statusCalls = 0;
      diffCalls = 0;
      alerts.length = 0;
      let step = 0;
      selectHandler = async (opts) => {
        step++;
        if (step === 1) {
          const snapOpt = opts.options.find(
            (o) => typeof o.value === "object" && o.value !== null && (o.value as { kind?: string }).kind === "snapshot",
          );
          assert.ok(snapOpt);
          assert.equal(snapOpt.title.includes("\x1b"), false, "Snapshot option title must be ANSI-free");
          return snapOpt.value;
        }
        if (step >= 2 && step <= 6) {
          return "diff";
        }
        if (step === 7) {
          return "back";
        }
        return undefined;
      };
      await openCmd.run();
      assert.equal(diffCalls, 5, "Iterative snapshot actions loop should execute all 5 diffs");
      assert.equal(statusCalls, 1, "Returning via 'back' after read-only diffs must not rescan workspace");
      assert.equal(alerts.length, 5);
      assert.equal(alerts[0]!.message.includes("\x1b"), false, "Diff alert must strip ANSI escapes");
      assert.match(alerts[0]!.message, /\.\.\. y \d+ archivo\(s\) más\./);

      // 3. Config dialog: uses metadataStatus (0 status calls), handles failing updateConfig with error toast,
      //    and rejects non-strict numeric strings like '10abc' and '5abc'
      statusCalls = 0;
      metadataStatusCalls = 0;
      updateConfigCalls = 0;
      toasts.length = 0;
      failNextUpdateConfig = true;

      const configSteps: unknown[] = [
        "toggleAutoCapture", // will fail RPC -> should show sanitized error toast, NOT throw
        "maxSnapshots",
        { type: "custom" }, // prompt returns "10abc" -> rejected
        "maxFileSizeMB", // prompt returns "5abc" -> rejected
        "done",
      ];
      let cfgIdx = 0;
      selectHandler = async () => configSteps[cfgIdx++];

      const promptAnswers = ["10abc", "5abc"];
      let promptIdx = 0;
      promptHandler = async () => promptAnswers[promptIdx++];

      await configCmd.run();
      assert.equal(statusCalls, 0, "Config dialog must use metadataStatus instead of full workspace scan");
      assert.equal(metadataStatusCalls, 1, "Config dialog should load metadata once, not per toggle");
      assert.equal(updateConfigCalls, 1, "Invalid '10abc' and '5abc' must not trigger rpc.updateConfig");
      assert.ok(
        toasts.some((t) => t.variant === "error" && t.message.includes("RPC boom") && !t.message.includes("\x1b")),
        "Failing updateConfig must display sanitized error toast",
      );
      assert.equal(
        toasts.filter((t) => t.variant === "warning").length,
        2,
        "Both '10abc' and '5abc' must show warning toasts",
      );

      if (typeof cleanup === "function") await cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
