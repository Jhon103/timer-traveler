import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ALL_HARNESSES,
  SnapshotEngine,
  handleHookPayload,
  installForHarness,
  uninstallForHarness,
} from "../dist/index.js";

async function createSandbox(): Promise<{
  root: string;
  workspace: string;
  storage: string;
  home: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-multi-"));
  const workspace = path.join(root, "workspace");
  const storage = path.join(root, "storage");
  const home = path.join(root, "home");
  await mkdir(workspace, { recursive: true });
  await mkdir(storage, { recursive: true });
  await mkdir(home, { recursive: true });
  return {
    root,
    workspace,
    storage,
    home,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

describe("Universal Hook Runner (Claude Code / Codex / Gemini / Cursor)", () => {
  it("captures before mutating tools and prompts, and skips read-only tools", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "main.ts"), "export const v = 1;\n");

      // 1. Claude Code UserPromptSubmit payload
      const r1 = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "UserPromptSubmit",
          prompt: "refactor auth middleware",
        },
        { storageRoot: sb.storage },
      );
      assert.equal(r1.captured, true);
      assert.equal(r1.snapshotSeq, 1);

      // 2. Read-only tool should be skipped immediately
      const rRead = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "PreToolUse",
          tool_name: "Read",
          tool_input: { file_path: path.join(sb.workspace, "main.ts") },
        },
        { storageRoot: sb.storage },
      );
      assert.equal(rRead.captured, false);
      assert.match(rRead.reason, /read-only/);

      // Modify workspace and trigger Codex/Claude PreToolUse Edit
      await writeFile(path.join(sb.workspace, "main.ts"), "export const v = 2;\n");
      const rEdit = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: { file_path: path.join(sb.workspace, "main.ts") },
        },
        { storageRoot: sb.storage },
      );
      assert.equal(rEdit.captured, true);
      assert.equal(rEdit.snapshotSeq, 2);

      // Modify again and trigger Gemini CLI BeforeTool payload
      await writeFile(path.join(sb.workspace, "main.ts"), "export const v = 3;\n");
      const rGemini = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "BeforeTool",
          tool_name: "write_file",
          tool_input: { path: "main.ts" },
        },
        { storageRoot: sb.storage },
      );
      assert.equal(rGemini.captured, true);
      assert.equal(rGemini.snapshotSeq, 3);

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const status = await engine.getStatus();
      assert.equal(status.snapshots.length, 3);
      assert.match(status.snapshots[0]?.label ?? "", /Antes de write_file: main\.ts/);
      assert.match(status.snapshots[1]?.label ?? "", /Antes de Edit: main\.ts/);
      assert.match(status.snapshots[2]?.label ?? "", /Antes del prompt: "refactor auth middleware"/);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Universal MCP Stdio Server", () => {
  it("handles initialize, tools/list, snapshot, diff, restore, config, and prompts over real stdio", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "index.js"), "console.log('v1');\n");

      const serverPath = path.resolve("dist/adapters/mcp/server.js");
      const child = spawn(process.execPath, [serverPath], {
        cwd: sb.workspace,
        env: { ...process.env, TIMER_TRAVEL_HOME: sb.storage },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const responses: Array<Record<string, unknown>> = [];
      let buffer = "";
      let resolveNext: ((msg: Record<string, unknown>) => void) | null = null;

      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        while (true) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) break;
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (resolveNext) {
            const fn = resolveNext;
            resolveNext = null;
            fn(msg);
          } else {
            responses.push(msg);
          }
        }
      });

      const send = (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${String(payload.method)}`)), 5000);
          const deliver = (msg: Record<string, unknown>) => {
            clearTimeout(timer);
            resolve(msg);
          };
          if (responses.length > 0) {
            deliver(responses.shift()!);
          } else {
            resolveNext = deliver;
          }
          child.stdin.write(JSON.stringify(payload) + "\n");
        });
      };

      // 1. initialize
      const initRes = await send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
      });
      assert.equal((initRes.result as { serverInfo: { name: string } }).serverInfo.name, "timer-travel");

      // 2. tools/list
      const toolsRes = await send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const toolNames = (toolsRes.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
      assert.ok(toolNames.includes("timer_travel_list"));
      assert.ok(toolNames.includes("timer_travel_restore"));
      assert.ok(toolNames.includes("timer_travel_config"));

      // 3. snapshot #1
      const snapRes = await send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "timer_travel_snapshot", arguments: { label: "Antes del cambio MCP" } },
      });
      const snapText = (snapRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(snapText, /Snapshot #1 guardado/);

      // Modify file -> diff -> restore #1
      await writeFile(path.join(sb.workspace, "index.js"), "console.log('v2-roto');\n");
      const diffRes = await send({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "timer_travel_diff", arguments: { snapshot: "#1" } },
      });
      const diffText = (diffRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(diffText, /index\.js/);

      const restoreRes = await send({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "timer_travel_restore", arguments: { snapshot: "#1" } },
      });
      const restoreText = (restoreRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(restoreText, /Rebobinado a #1/);
      assert.equal(await readFile(path.join(sb.workspace, "index.js"), "utf8"), "console.log('v1');\n");

      // 4. config update
      const cfgRes = await send({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "timer_travel_config", arguments: { maxSnapshots: 35 } },
      });
      const cfgText = (cfgRes.result as { content: Array<{ text: string }> }).content[0]!.text;
      assert.match(cfgText, /"maxSnapshots": 35/);

      // 5. prompts/list
      const promptsRes = await send({ jsonrpc: "2.0", id: 7, method: "prompts/list" });
      const promptNames = (promptsRes.result as { prompts: Array<{ name: string }> }).prompts.map((p) => p.name);
      assert.ok(promptNames.includes("timer-travel"));

      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
        } else {
          child.once("exit", () => resolve());
        }
      });
      child.kill();
      await exited;
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Multi-Harness Installer (OpenCode, Claude Code, Codex, Gemini, Cursor)", () => {
  it("installs idempotently, preserves existing user config, and uninstalls cleanly for all 5 harnesses", async () => {
    const sb = await createSandbox();
    try {
      // Seed pre-existing user configs to verify we NEVER clobber existing keys
      await mkdir(path.join(sb.home, ".codex"), { recursive: true });
      await writeFile(
        path.join(sb.home, ".codex", "config.toml"),
        'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-cmd"\n',
      );
      await mkdir(path.join(sb.home, ".claude"), { recursive: true });
      await writeFile(
        path.join(sb.home, ".claude", "settings.json"),
        JSON.stringify({ theme: "dark", hooks: { PreToolUse: [{ matcher: "Other", hooks: [] }] } }),
      );

      for (const target of ALL_HARNESSES) {
        // Install twice to guarantee idempotency
        const first = await installForHarness(target, {
          scope: "global",
          homeDir: sb.home,
          projectDir: sb.workspace,
        });
        const second = await installForHarness(target, {
          scope: "global",
          homeDir: sb.home,
          projectDir: sb.workspace,
        });
        assert.equal(first.action, "installed");
        assert.ok(second.modifiedFiles.length >= 1);
      }

      // Verify Codex preserved existing model & other MCP server, and added timer-travel once
      const codexToml = await readFile(path.join(sb.home, ".codex", "config.toml"), "utf8");
      assert.match(codexToml, /model = "gpt-5"/);
      assert.match(codexToml, /\[mcp_servers\.other\]/);
      assert.equal((codexToml.match(/\[mcp_servers\.timer-travel\]/g) ?? []).length, 1);
      assert.equal(existsSync(path.join(sb.home, ".codex", "hooks.json")), true);
      assert.equal(existsSync(path.join(sb.home, ".codex", "skills", "timer-travel", "SKILL.md")), true);

      // Verify Claude Code preserved existing theme & PreToolUse hook, and added timer-travel once
      const claudeSettings = JSON.parse(
        await readFile(path.join(sb.home, ".claude", "settings.json"), "utf8"),
      ) as { theme: string; hooks: { PreToolUse: unknown[] } };
      assert.equal(claudeSettings.theme, "dark");
      assert.equal(claudeSettings.hooks.PreToolUse.length, 2);
      assert.equal(existsSync(path.join(sb.home, ".claude", "commands", "timer-travel.md")), true);

      // Verify OpenCode has both opencode.json and cli.json without duplicate entries
      const ocCli = JSON.parse(
        await readFile(path.join(sb.home, ".config", "opencode", "cli.json"), "utf8"),
      ) as { plugins: string[] };
      assert.equal(ocCli.plugins.length, 1);

      // Uninstall all 5 harnesses and verify existing user config remains intact
      for (const target of ALL_HARNESSES) {
        const res = await uninstallForHarness(target, {
          scope: "global",
          homeDir: sb.home,
          projectDir: sb.workspace,
        });
        assert.equal(res.action, "uninstalled");
      }

      const codexAfter = await readFile(path.join(sb.home, ".codex", "config.toml"), "utf8");
      assert.match(codexAfter, /model = "gpt-5"/);
      assert.match(codexAfter, /\[mcp_servers\.other\]/);
      assert.equal(codexAfter.includes("timer-travel"), false);

      const claudeAfter = JSON.parse(
        await readFile(path.join(sb.home, ".claude", "settings.json"), "utf8"),
      ) as { theme: string; hooks: { PreToolUse: unknown[] } };
      assert.equal(claudeAfter.theme, "dark");
      assert.equal(claudeAfter.hooks.PreToolUse.length, 1);
    } finally {
      await sb.cleanup();
    }
  });
});
