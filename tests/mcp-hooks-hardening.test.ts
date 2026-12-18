import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  SnapshotEngine,
  executeMcpTool,
  handleHookPayload,
  handleMcpRequest,
} from "../dist/index.js";

async function createSandbox(): Promise<{
  root: string;
  workspace: string;
  subdir: string;
  sibling: string;
  storage: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-mh-"));
  const workspace = path.join(root, "workspace");
  const subdir = path.join(workspace, "packages", "app");
  const sibling = path.join(root, "sibling");
  const storage = path.join(root, "storage");
  await mkdir(subdir, { recursive: true });
  await mkdir(sibling, { recursive: true });
  await mkdir(storage, { recursive: true });
  return {
    root,
    workspace,
    subdir,
    sibling,
    storage,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function parseFramedResponses(raw: Buffer): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  let cursor = 0;
  while (cursor < raw.length) {
    while (cursor < raw.length && (raw[cursor] === 0x0d || raw[cursor] === 0x0a)) {
      cursor++;
    }
    if (cursor >= raw.length) break;

    const preview = raw.subarray(cursor, Math.min(raw.length, cursor + 32)).toString("ascii");
    if (/^content-length\s*:/i.test(preview)) {
      const headerEnd = raw.indexOf("\r\n\r\n", cursor);
      if (headerEnd === -1) break;
      const header = raw.subarray(cursor, headerEnd).toString("ascii");
      const m = /content-length\s*:\s*(\d+)/i.exec(header);
      if (!m) break;
      const len = Number.parseInt(m[1]!, 10);
      const bodyStart = headerEnd + 4;
      if (raw.length < bodyStart + len) break;
      const body = raw.subarray(bodyStart, bodyStart + len).toString("utf8");
      messages.push(JSON.parse(body) as Record<string, unknown>);
      cursor = bodyStart + len;
    } else {
      const nl = raw.indexOf(0x0a, cursor);
      const end = nl === -1 ? raw.length : nl;
      const line = raw.subarray(cursor, end).toString("utf8").trim();
      if (line) {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      }
      cursor = nl === -1 ? raw.length : nl + 1;
    }
  }
  return messages;
}

async function runMcpSession(
  cwd: string,
  storageRoot: string,
  writes: ReadonlyArray<string | Buffer>,
  serverScript = path.resolve("dist/adapters/mcp/server.js"),
): Promise<{
  readonly code: number | null;
  readonly responses: Array<Record<string, unknown>>;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverScript], {
      cwd,
      env: { ...process.env, TIMER_TRAVEL_HOME: storageRoot },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const outChunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("MCP server timed out"));
    }, 8000);

    child.stdout.on("data", (c: Buffer) => outChunks.push(c));
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const raw = Buffer.concat(outChunks);
        resolve({ code, responses: parseFramedResponses(raw), stderr });
      } catch (err) {
        reject(err);
      }
    });

    void (async () => {
      for (const chunk of writes) {
        child.stdin.write(chunk);
        await new Promise((r) => setTimeout(r, 15));
      }
      child.stdin.end();
    })();
  });
}

describe("MCP Server Security, Framing & Pagination Hardening", () => {
  it("enforces workspace containment (blocks root, sibling/parent escape, files, symlinks, HOME; allows subdirs & ALLOWED_ROOTS)", async () => {
    const sb = await createSandbox();
    const prevHome = process.env.TIMER_TRAVEL_HOME;
    const prevAllowed = process.env.TIMER_TRAVEL_ALLOWED_ROOTS;
    process.env.TIMER_TRAVEL_HOME = sb.storage;
    delete process.env.TIMER_TRAVEL_ALLOWED_ROOTS;

    try {
      const regularFile = path.join(sb.workspace, "file.txt");
      await writeFile(regularFile, "hello\n");
      await writeFile(path.join(sb.subdir, "nested.txt"), "nested\n");
      await writeFile(path.join(sb.sibling, "secret.txt"), "sibling\n");

      // 1. Block filesystem root
      const rootPath = path.parse(sb.workspace).root;
      const rootRes = await executeMcpTool("timer_travel_list", { workspace: rootPath }, sb.workspace);
      assert.equal(rootRes.isError, true);
      assert.match(rootRes.text, /raíz|denegado/i);

      // 2. Block sibling directory escape
      const siblingRes = await executeMcpTool(
        "timer_travel_list",
        { workspace: sb.sibling },
        sb.workspace,
      );
      assert.equal(siblingRes.isError, true);
      assert.match(siblingRes.text, /denegado|fuera/i);

      // 3. Block parent traversal (..)
      const parentRes = await executeMcpTool(
        "timer_travel_list",
        { workspace: path.join(sb.workspace, "..", "sibling") },
        sb.workspace,
      );
      assert.equal(parentRes.isError, true);
      assert.match(parentRes.text, /denegado|fuera/i);

      // 4. Block regular file as workspace
      const fileRes = await executeMcpTool(
        "timer_travel_list",
        { workspace: regularFile },
        sb.workspace,
      );
      assert.equal(fileRes.isError, true);
      assert.match(fileRes.text, /no es un directorio/i);

      // 5. Block direct $HOME
      const homeRes = await executeMcpTool(
        "timer_travel_list",
        { workspace: os.homedir() },
        sb.workspace,
      );
      assert.equal(homeRes.isError, true);
      assert.match(homeRes.text, /denegado|HOME|fuera/i);

      // 6. Block symlink inside workspace pointing outside
      if (process.platform !== "win32") {
        const escapeLink = path.join(sb.workspace, "escape-link");
        await symlink(sb.sibling, escapeLink);
        const linkRes = await executeMcpTool(
          "timer_travel_list",
          { workspace: escapeLink },
          sb.workspace,
        );
        assert.equal(linkRes.isError, true);
        assert.match(linkRes.text, /denegado|fuera/i);
      }

      // 7. Allow subdirectory inside defaultWorkspace
      const subRes = await executeMcpTool(
        "timer_travel_list",
        { workspace: sb.subdir },
        sb.workspace,
      );
      assert.equal(subRes.isError, undefined);
      assert.match(subRes.text, /Timer Travel/);

      // 8. Allow sibling when explicitly configured in TIMER_TRAVEL_ALLOWED_ROOTS
      process.env.TIMER_TRAVEL_ALLOWED_ROOTS = sb.sibling;
      const allowedRes = await executeMcpTool(
        "timer_travel_list",
        { workspace: sb.sibling },
        sb.workspace,
      );
      assert.equal(allowedRes.isError, undefined);
      assert.match(allowedRes.text, /Timer Travel/);
    } finally {
      if (prevHome === undefined) delete process.env.TIMER_TRAVEL_HOME;
      else process.env.TIMER_TRAVEL_HOME = prevHome;
      if (prevAllowed === undefined) delete process.env.TIMER_TRAVEL_ALLOWED_ROOTS;
      else process.env.TIMER_TRAVEL_ALLOWED_ROOTS = prevAllowed;
      await sb.cleanup();
    }
  });

  it("handles Content-Type before Content-Length, LF-only headers, chunk splits, and rejects oversized Content-Length without crashing", async () => {
    const sb = await createSandbox();
    try {
      const req1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      const req2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });

      // Arbitrary header order (Content-Type before Content-Length) split across chunks,
      // followed by LF-only headers (\n\n), followed by oversized Content-Length
      const header1PartA = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n`;
      const header1PartB = `Content-Length: ${Buffer.byteLength(req1, "utf8")}\r\n\r\n`;
      const req1PartA = req1.slice(0, 12);
      const req1PartB = req1.slice(12);
      const lfMsg = `Content-Length: ${Buffer.byteLength(req2, "utf8")}\n\n${req2}`;
      const oversizedHeader = `Content-Length: 999999999\r\n\r\n`;

      const { code, responses, stderr } = await runMcpSession(sb.workspace, sb.storage, [
        header1PartA,
        header1PartB,
        req1PartA,
        req1PartB,
        lfMsg,
        oversizedHeader,
      ]);

      assert.equal(code, 0, `Expected clean exit, stderr: ${stderr}`);
      assert.equal(responses.length, 3);
      assert.equal(responses[0]?.id, 1);
      assert.deepEqual(responses[0]?.result, {});
      assert.equal(responses[1]?.id, 2);
      assert.deepEqual(responses[1]?.result, {});
      assert.equal((responses[2]?.error as { code: number } | undefined)?.code, -32600);
    } finally {
      await sb.cleanup();
    }
  });

  it("rejects malformed JSON-RPC payloads without poisoning the queue, suppresses all notifications, and rejects array arguments", async () => {
    const sb = await createSandbox();
    try {
      // Unit checks on handleMcpRequest
      assert.equal((await handleMcpRequest(null))?.error?.code, -32600);
      assert.equal((await handleMcpRequest([]))?.error?.code, -32600);
      assert.equal((await handleMcpRequest({ id: 1, method: 42 }))?.error?.code, -32600);
      // Notification without id (even non-notifications/ method) MUST return null
      assert.equal(await handleMcpRequest({ jsonrpc: "2.0", method: "ping" }), null);
      assert.equal(
        await handleMcpRequest({ jsonrpc: "2.0", method: "notifications/initialized" }),
        null,
      );
      // Array arguments rejected with -32602
      const arrArgsRes = await handleMcpRequest({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "timer_travel_list", arguments: [] },
      });
      assert.equal(arrArgsRes?.error?.code, -32602);

      // End-to-end stdio resilience: malformed requests followed by valid ping
      const session = await runMcpSession(sb.workspace, sb.storage, [
        "null\n",
        "[]\n",
        '{"id":10,"method":42}\n',
        '{"jsonrpc":"2.0","method":"ping"}\n',
        '{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"timer_travel_list","arguments":[]}}\n',
        '{"jsonrpc":"2.0","id":99,"method":"ping"}\n',
      ]);

      assert.equal(session.code, 0);
      // 5 responses (null, [], method:42, array args, id:99); notification got NO response
      assert.equal(session.responses.length, 5);
      assert.equal((session.responses[0]?.error as { code: number }).code, -32600);
      assert.equal((session.responses[1]?.error as { code: number }).code, -32600);
      assert.equal((session.responses[2]?.error as { code: number }).code, -32600);
      assert.equal((session.responses[3]?.error as { code: number }).code, -32602);
      assert.equal(session.responses[4]?.id, 99);
      assert.deepEqual(session.responses[4]?.result, {});
    } finally {
      await sb.cleanup();
    }
  });

  it("supports paginated timer_travel_list, reports ambiguous ref prefixes, redacts/caps labels, and adds diff truncation notices", async () => {
    const sb = await createSandbox();
    const prevHome = process.env.TIMER_TRAVEL_HOME;
    process.env.TIMER_TRAVEL_HOME = sb.storage;

    try {
      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      for (let i = 1; i <= 5; i++) {
        await writeFile(path.join(sb.workspace, "counter.txt"), `v${i}\n`);
        await engine.capture({ label: `Snap ${i}`, trigger: "manual", force: true });
      }

      // 1. Pagination: limit=2, offset=0 -> #5 and #4 with remaining notice
      const page1 = await executeMcpTool(
        "timer_travel_list",
        { limit: 2, offset: 0 },
        sb.workspace,
      );
      assert.equal(page1.isError, undefined);
      assert.match(page1.text, /mostrando 1-2 de 5/);
      assert.match(page1.text, /#5 /);
      assert.match(page1.text, /#4 /);
      assert.equal(page1.text.includes("#3 "), false);
      assert.match(page1.text, /y 3 snapshot\(s\) más/);

      // 2. Pagination: limit=2, offset=2 -> #3 and #2
      const page2 = await executeMcpTool(
        "timer_travel_list",
        { limit: 2, offset: 2 },
        sb.workspace,
      );
      assert.equal(page2.isError, undefined);
      assert.match(page2.text, /mostrando 3-4 de 5/);
      assert.match(page2.text, /#3 /);
      assert.match(page2.text, /#2 /);

      // 3. Ambiguous ref prefix ("snap_") returns clear error
      const ambig = await executeMcpTool(
        "timer_travel_diff",
        { snapshot: "snap_" },
        sb.workspace,
      );
      assert.equal(ambig.isError, true);
      assert.match(ambig.text, /ambigua/i);

      // 4. Label length cap & secret redaction in timer_travel_snapshot
      const fakeOpenAiKey = ["sk", "proj", "verysecretkey1234567890"].join("-");
      const longSecretLabel =
        `Deploy API_KEY=${fakeOpenAiKey} ` + "x".repeat(300);
      const snapRes = await executeMcpTool(
        "timer_travel_snapshot",
        { label: longSecretLabel, force: true },
        sb.workspace,
      );
      assert.equal(snapRes.isError, undefined);
      assert.equal(snapRes.text.includes(fakeOpenAiKey), false);
      assert.match(snapRes.text, /\[REDACTED\]/);
      const meta = await engine.getMetadataStatus();
      assert.ok((meta.snapshots[0]?.label.length ?? 999) <= 200);

      // 5. Diff truncation notice when > 20 files changed AND secret redaction in diff previews
      await writeFile(
        path.join(sb.workspace, "a.txt"),
        `const header = "Bearer supersecretmcpdiff999999";\nconst k = "${fakeOpenAiKey}";\n`,
      );
      for (let i = 1; i <= 25; i++) {
        await writeFile(path.join(sb.workspace, `extra-${String(i).padStart(2, "0")}.txt`), `f${i}\n`);
      }
      const diffRes = await executeMcpTool(
        "timer_travel_diff",
        { snapshot: "#1" },
        sb.workspace,
      );
      assert.equal(diffRes.isError, undefined);
      assert.equal(diffRes.text.includes("supersecretmcpdiff999999"), false);
      assert.equal(diffRes.text.includes(fakeOpenAiKey), false);
      assert.match(diffRes.text, /\[REDACTED\]/);
      assert.match(diffRes.text, /\.\.\. y \d+ archivo\(s\) más/);
      assert.ok(Buffer.byteLength(diffRes.text, "utf8") <= 64 * 1024);
    } finally {
      if (prevHome === undefined) delete process.env.TIMER_TRAVEL_HOME;
      else process.env.TIMER_TRAVEL_HOME = prevHome;
      await sb.cleanup();
    }
  });

  it("starts MCP server normally when executed through a symlinked entrypoint (isMain realpath)", async () => {
    if (process.platform === "win32") return;
    const sb = await createSandbox();
    try {
      const linkPath = path.join(sb.root, "mcp-link.js");
      await symlink(path.resolve("dist/adapters/mcp/server.js"), linkPath);

      const session = await runMcpSession(
        sb.workspace,
        sb.storage,
        ['{"jsonrpc":"2.0","id":42,"method":"ping"}\n'],
        linkPath,
      );
      assert.equal(session.code, 0);
      assert.equal(session.responses.length, 1);
      assert.equal(session.responses[0]?.id, 42);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Hook Runner Security, Stdin Cap & Event Filtering Hardening", () => {
  it("rejects regular files, filesystem roots, and direct $HOME as workspaces", async () => {
    const sb = await createSandbox();
    const prevClaude = process.env.CLAUDE_PROJECT_DIR;
    const prevCodex = process.env.CODEX_PROJECT_DIR;
    const prevGemini = process.env.GEMINI_PROJECT_DIR;
    const prevCwd = process.env.TIMER_TRAVEL_CWD;
    delete process.env.CLAUDE_PROJECT_DIR;
    delete process.env.CODEX_PROJECT_DIR;
    delete process.env.GEMINI_PROJECT_DIR;
    delete process.env.TIMER_TRAVEL_CWD;

    try {
      const regFile = path.join(sb.workspace, "not-a-dir.txt");
      await writeFile(regFile, "hello\n");

      const rFile = await handleHookPayload(
        { cwd: regFile, hook_event_name: "PreToolUse", tool_name: "Edit" },
        { storageRoot: sb.storage },
      );
      assert.equal(rFile.captured, false);
      assert.equal(rFile.reason, "invalid workspace");

      const rRoot = await handleHookPayload(
        { cwd: path.parse(sb.workspace).root, hook_event_name: "PreToolUse", tool_name: "Edit" },
        { storageRoot: sb.storage },
      );
      assert.equal(rRoot.captured, false);
      assert.equal(rRoot.reason, "invalid workspace");

      const rHome = await handleHookPayload(
        { cwd: os.homedir(), hook_event_name: "PreToolUse", tool_name: "Edit" },
        { storageRoot: sb.storage },
      );
      assert.equal(rHome.captured, false);
      assert.equal(rHome.reason, "invalid workspace");
    } finally {
      if (prevClaude !== undefined) process.env.CLAUDE_PROJECT_DIR = prevClaude;
      if (prevCodex !== undefined) process.env.CODEX_PROJECT_DIR = prevCodex;
      if (prevGemini !== undefined) process.env.GEMINI_PROJECT_DIR = prevGemini;
      if (prevCwd !== undefined) process.env.TIMER_TRAVEL_CWD = prevCwd;
      await sb.cleanup();
    }
  });

  it("prefers trusted project env vars over spoofed stdin cwd", async () => {
    const sb = await createSandbox();
    const prevClaude = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = sb.workspace;

    try {
      await writeFile(path.join(sb.workspace, "real.txt"), "real\n");
      await writeFile(path.join(sb.sibling, "spoofed.txt"), "spoofed\n");

      const res = await handleHookPayload(
        {
          cwd: sb.sibling,
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          tool_input: { file_path: "real.txt" },
        },
        { storageRoot: sb.storage },
      );
      assert.equal(res.captured, true);

      const realEngine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const spoofedEngine = new SnapshotEngine({ workspaceDir: sb.sibling, storageRoot: sb.storage });
      assert.equal((await realEngine.getQuickCounts()).snapshotCount, 1);
      assert.equal((await spoofedEngine.getQuickCounts()).snapshotCount, 0);
    } finally {
      if (prevClaude === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = prevClaude;
      await sb.cleanup();
    }
  });

  it("handles non-string fields, JSON array payloads, empty pre-tool stdin (no bypass), and ignores PostToolUse/AfterTool", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "app.ts"), "export const a = 1;\n");

      // Non-string tool_name / hook_event_name never throw
      const rNonStr = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: 123 as unknown as string,
          tool_name: { nested: "Edit" } as unknown as string,
        },
        { storageRoot: sb.storage, eventOverride: "pre-tool" },
      );
      assert.equal(rNonStr.captured, false);
      assert.equal(rNonStr.reason, "missing tool name");

      // JSON array passed as payload is safely rejected
      const rArr = await handleHookPayload(
        ["bad"] as unknown as Record<string, never>,
        { storageRoot: sb.storage, cwdOverride: sb.workspace },
      );
      assert.equal(rArr.captured, false);
      assert.equal(rArr.reason, "invalid payload");

      // Empty payload on --event pre-tool MUST NOT bypass isMutatingTool
      const rEmpty = await handleHookPayload(
        {},
        { storageRoot: sb.storage, cwdOverride: sb.workspace, eventOverride: "pre-tool" },
      );
      assert.equal(rEmpty.captured, false);
      assert.equal(rEmpty.reason, "missing tool name");

      // PostToolUse and AfterTool MUST be ignored in auto mode
      const rPost = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "PostToolUse",
          tool_name: "Edit",
          tool_input: { file_path: "app.ts" },
        },
        { storageRoot: sb.storage, eventOverride: "auto" },
      );
      assert.equal(rPost.captured, false);
      assert.equal(rPost.reason, "ignored hook event");

      const rAfter = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "AfterTool",
          tool_name: "write_file",
        },
        { storageRoot: sb.storage, eventOverride: "auto" },
      );
      assert.equal(rAfter.captured, false);
      assert.equal(rAfter.reason, "ignored hook event");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      assert.equal((await engine.getQuickCounts()).snapshotCount, 0);
    } finally {
      await sb.cleanup();
    }
  });

  it("redacts secrets from hook prompt and shell command labels before persisting", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "a.ts"), "v1\n");

      const fakePromptApiKey = ["sk", "proj", "topsecret1234567890abcd"].join("-");
      const rPrompt = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "UserPromptSubmit",
          prompt: `Set API_KEY=${fakePromptApiKey} now`,
        },
        { storageRoot: sb.storage },
      );
      assert.equal(rPrompt.captured, true);

      await writeFile(path.join(sb.workspace, "a.ts"), "v2\n");
      const rCmd = await handleHookPayload(
        {
          cwd: sb.workspace,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: {
            command: "curl -H 'Authorization: Bearer supersecrettoken987654' https://u:pass123@example.com",
          },
        },
        { storageRoot: sb.storage },
      );
      assert.equal(rCmd.captured, true);

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const meta = await engine.getMetadataStatus();
      assert.equal(meta.snapshots.length, 2);
      const labels = meta.snapshots.map((s) => s.label).join(" | ");
      assert.equal(labels.includes(fakePromptApiKey), false);
      assert.equal(labels.includes("supersecrettoken987654"), false);
      assert.equal(labels.includes("pass123"), false);
      assert.match(labels, /\[REDACTED\]/);
    } finally {
      await sb.cleanup();
    }
  });

  it("caps oversized hook stdin without OOM and exits promptly even when stdin stays open", async () => {
    const sb = await createSandbox();
    const runnerPath = path.resolve("dist/adapters/hooks/runner.js");

    try {
      await writeFile(path.join(sb.workspace, "big.txt"), "v1\n");

      // 1. Oversized (2 MiB) garbage stdin on --event pre-tool: exits cleanly and does NOT capture
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [runnerPath, "--event", "pre-tool", "--cwd", sb.workspace], {
          env: { ...process.env, TIMER_TRAVEL_HOME: sb.storage },
          stdio: ["pipe", "ignore", "pipe"],
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Hook runner hung on oversized garbage stdin"));
        }, 4000);
        child.on("close", (code) => {
          clearTimeout(timer);
          assert.equal(code, 0);
          resolve();
        });
        child.stdin.on("error", () => {});
        child.stdin.end("X".repeat(2 * 1024 * 1024));
      });

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      assert.equal((await engine.getQuickCounts()).snapshotCount, 0);

      // 2. Oversized (2 MiB) Write JSON payload: capped at 512 KiB without OOM, still captures safely
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [runnerPath, "--event", "pre-tool", "--cwd", sb.workspace], {
          env: { ...process.env, TIMER_TRAVEL_HOME: sb.storage },
          stdio: ["pipe", "ignore", "pipe"],
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Hook runner hung on oversized Write JSON"));
        }, 4000);
        child.on("close", (code) => {
          clearTimeout(timer);
          assert.equal(code, 0);
          resolve();
        });
        const hugePayload = `{"hook_event_name":"PreToolUse","tool_name":"Write","file_path":"big.txt","tool_input":{"content":"${"A".repeat(2 * 1024 * 1024)}"}}`;
        child.stdin.on("error", () => {});
        child.stdin.end(hugePayload);
      });
      assert.equal((await engine.getQuickCounts()).snapshotCount, 1);

      // 3. Open stdin pipe that never closes MUST exit promptly (idle timeout + unref), not hang!
      const start = Date.now();
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [runnerPath, "--event", "pre-tool", "--cwd", sb.workspace], {
          env: { ...process.env, TIMER_TRAVEL_HOME: sb.storage },
          stdio: ["pipe", "ignore", "pipe"],
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Hook runner hung with open stdin pipe"));
        }, 2500);
        child.on("close", (code) => {
          clearTimeout(timer);
          assert.equal(code, 0);
          resolve();
        });
        // Intentionally keep child.stdin open without writing or ending
      });
      assert.ok(Date.now() - start < 2000, "Hook runner should exit well under 2s when stdin stays open");

      // 4. Symlinked entrypoint executes hook runner (isMain realpath)
      if (process.platform !== "win32") {
        await writeFile(path.join(sb.workspace, "big.txt"), "v2\n");
        const linkPath = path.join(sb.root, "hook-runner-link.js");
        await symlink(runnerPath, linkPath);
        await new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, [linkPath, "--event", "pre-tool", "--cwd", sb.workspace], {
            env: { ...process.env, TIMER_TRAVEL_HOME: sb.storage },
            stdio: ["pipe", "ignore", "pipe"],
          });
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error("Symlinked hook runner timed out"));
          }, 4000);
          child.on("close", (code) => {
            clearTimeout(timer);
            assert.equal(code, 0);
            resolve();
          });
          child.stdin.end(
            JSON.stringify({
              hook_event_name: "PreToolUse",
              tool_name: "Edit",
              tool_input: { file_path: "big.txt" },
            }),
          );
        });
        assert.equal((await engine.getQuickCounts()).snapshotCount, 2);
      }
    } finally {
      await sb.cleanup();
    }
  });
});
