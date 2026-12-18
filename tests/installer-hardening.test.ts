import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ALL_HARNESSES,
  buildHookCommand,
  escapeTomlString,
  installForHarness,
  isTimerTravelHookEntry,
  isTimerTravelPluginEntry,
  quoteShellArg,
  removeTomlMcpBlock,
  stripJsonCommentsAndTrailingCommas,
  uninstallForHarness,
  upsertTomlMcpBlock,
} from "../dist/adapters/installer/index.js";
import { handleMcpRequest } from "../dist/index.js";

async function createSandbox(): Promise<{
  root: string;
  home: string;
  project: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-installer-hardening-"));
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });
  return {
    root,
    home,
    project,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function seedFakeDist(packageRoot: string): Promise<void> {
  const files = [
    path.join(packageRoot, "dist", "adapters", "hooks", "runner.js"),
    path.join(packageRoot, "dist", "adapters", "mcp", "server.js"),
    path.join(packageRoot, "dist", "adapters", "opencode", "server.js"),
    path.join(packageRoot, "dist", "adapters", "opencode", "tui.js"),
  ];
  for (const file of files) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "// stub\n", "utf8");
  }
}

describe("Installer Hardening", () => {
  describe("A-02: Shell quoting & command injection prevention", () => {
    it("single-quotes POSIX args so $, backticks, quotes, and spaces are completely inert", () => {
      const dangerousPath = "/tmp/proj$(touch /tmp/pwn)`id`/$HOME/it's here/runner.js";
      const cmd = buildHookCommand(dangerousPath, "pre-tool", {
        platform: "linux",
        nodeExecutable: "/usr/bin/node",
      });

      assert.equal(
        cmd,
        "'/usr/bin/node' '/tmp/proj$(touch /tmp/pwn)`id`/$HOME/it'\\''s here/runner.js' --event pre-tool",
      );

      if (process.platform !== "win32") {
        // Verify a real POSIX shell evaluates the quoted arg verbatim with zero expansion
        const quoted = quoteShellArg(dangerousPath, "linux");
        const res = spawnSync("/bin/sh", ["-c", `printf '%s' ${quoted}`], { encoding: "utf8" });
        assert.equal(res.status, 0);
        assert.equal(res.stdout, dangerousPath);
      }
    });

    it("rejects control characters (CR, LF, NUL) on both POSIX and Windows", () => {
      for (const bad of ["/tmp/a\nb", "/tmp/a\rb", "/tmp/a\0b"]) {
        assert.throws(() => quoteShellArg(bad, "linux"), /caracteres de control/);
        assert.throws(() => quoteShellArg(bad, "win32"), /caracteres de control/);
        assert.throws(
          () => buildHookCommand(bad, "pre-prompt", { platform: "linux", nodeExecutable: "node" }),
          /caracteres de control/,
        );
      }
    });

    it("quotes Windows paths safely, doubles trailing backslashes, and rejects quotes or % expansion", () => {
      const winCmd = buildHookCommand("C:\\Users\\R&D\\app\\dist\\adapters\\hooks\\runner.js", "pre-tool", {
        platform: "win32",
        nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
      });
      assert.equal(
        winCmd,
        '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\R&D\\app\\dist\\adapters\\hooks\\runner.js" --event pre-tool',
      );

      assert.equal(quoteShellArg("C:\\trailing\\", "win32"), '"C:\\trailing\\\\"');
      assert.throws(() => quoteShellArg('C:\\evil" & calc', "win32"), /caracteres peligrosos/);
      assert.throws(() => quoteShellArg("C:\\Users\\%COMSPEC%\\runner.js", "win32"), /caracteres peligrosos/);
    });
  });

  describe("A-08: JSONC string comma preservation, corrupt rejection, atomic writes & backups", () => {
    it("preserves commas before } or ] inside string literals while stripping real comments & trailing commas", () => {
      const jsonc = `{
        // Leading comment
        "awkCmd": "awk '{print $1, }' file.txt",
        "glob": "{a, b, }",
        "regex": "[a, ]",
        "url": "https://example.com/a//b/*not-a-comment*/",
        "nested": [
          "keep, ]",
          "keep, }", // inline comment after item
          /* trailing block comment */
        ], // trailing comma before closing brace
      }`;

      const stripped = stripJsonCommentsAndTrailingCommas(jsonc);
      const parsed = JSON.parse(stripped) as Record<string, unknown>;
      assert.equal(parsed.awkCmd, "awk '{print $1, }' file.txt");
      assert.equal(parsed.glob, "{a, b, }");
      assert.equal(parsed.regex, "[a, ]");
      assert.equal(parsed.url, "https://example.com/a//b/*not-a-comment*/");
      assert.deepEqual(parsed.nested, ["keep, ]", "keep, }"]);
    });

    it("refuses to overwrite corrupt or non-object JSON config files", async () => {
      const sb = await createSandbox();
      try {
        const claudeDir = path.join(sb.home, ".claude");
        await mkdir(claudeDir, { recursive: true });
        const settingsPath = path.join(claudeDir, "settings.json");

        // 1. Corrupt JSON
        const broken = '{ "theme": "dark", broken }';
        await writeFile(settingsPath, broken, "utf8");
        await assert.rejects(
          () => installForHarness("claude-code", { scope: "global", homeDir: sb.home, projectDir: sb.project }),
          /JSON inválido/,
        );
        assert.equal(await readFile(settingsPath, "utf8"), broken);
        assert.equal(existsSync(`${settingsPath}.timer-travel.bak`), false);

        // 2. Non-object JSON root (array)
        const arrayRoot = '["not", "an", "object"]\n';
        await writeFile(settingsPath, arrayRoot, "utf8");
        await assert.rejects(
          () => installForHarness("claude-code", { scope: "global", homeDir: sb.home, projectDir: sb.project }),
          /objeto JSON en la raíz/,
        );
        assert.equal(await readFile(settingsPath, "utf8"), arrayRoot);
        assert.equal(existsSync(`${settingsPath}.timer-travel.bak`), false);
      } finally {
        await sb.cleanup();
      }
    });

    it("creates a single .timer-travel.bak backup before mutation, writes atomically, and preserves original backup on idempotent reinstall", async () => {
      const sb = await createSandbox();
      try {
        const claudeDir = path.join(sb.home, ".claude");
        await mkdir(claudeDir, { recursive: true });
        const settingsPath = path.join(claudeDir, "settings.json");
        const original = '{\n  // user comment\n  "theme": "solarized",\n  "cmd": "awk \'{print $1, }\'"\n}\n';
        await writeFile(settingsPath, original, "utf8");

        await installForHarness("claude-code", { scope: "global", homeDir: sb.home, projectDir: sb.project });

        // Backup contains exact pre-mutation JSONC content
        const bakPath = `${settingsPath}.timer-travel.bak`;
        assert.equal(existsSync(bakPath), true);
        assert.equal(await readFile(bakPath, "utf8"), original);

        // String literal with ", }" survived installation intact
        const updated = JSON.parse(await readFile(settingsPath, "utf8")) as { cmd: string; theme: string };
        assert.equal(updated.theme, "solarized");
        assert.equal(updated.cmd, "awk '{print $1, }'");

        // Second idempotent install keeps the original backup intact and leaves no stray .tmp files
        await installForHarness("claude-code", { scope: "global", homeDir: sb.home, projectDir: sb.project });
        assert.equal(await readFile(bakPath, "utf8"), original);

        const entries = await readdir(claudeDir);
        assert.equal(entries.some((name) => name.endsWith(".tmp")), false);
        assert.equal(entries.filter((name) => name.includes(".bak")).length, 1);

        if (process.platform !== "win32") {
          const mode = (await stat(settingsPath)).mode & 0o777;
          assert.equal(mode, 0o600);
        }
      } finally {
        await sb.cleanup();
      }
    });
  });

  describe("A-09: Codex config.toml escaping, $ path safety, subtable cleanup & CRLF preservation", () => {
    it("escapes TOML control characters so newlines cannot inject TOML keys or tables", () => {
      const escaped = escapeTomlString('a\\b"c\bd\te\nf\fg\rh\x00i\x1fj\x7fk');
      assert.equal(escaped, 'a\\\\b\\"c\\bd\\te\\nf\\fg\\rh\\u0000i\\u001fj\\u007fk');

      const injected = upsertTomlMcpBlock(
        'model = "gpt-5"\n',
        '/tmp/ok\n[mcp_servers.evil]\ncommand = "pwn"',
        "/usr/bin/node",
      );
      assert.equal(injected.includes("\n[mcp_servers.evil]"), false);
      assert.match(injected, /args = \["\/tmp\/ok\\n\[mcp_servers\.evil\]\\ncommand = \\"pwn\\""\]/);
    });

    it("does not corrupt config.toml when paths contain $&, $$, $', or $` replacement patterns", () => {
      const initial = [
        'model = "gpt-5"',
        "",
        "# >>> timer-travel >>>",
        "[mcp_servers.timer-travel]",
        'command = "/old/node"',
        'args = ["/old/server.js"]',
        "# <<< timer-travel <<<",
        "",
        "[mcp_servers.other]",
        'command = "keep-me"',
        "",
      ].join("\n");

      const trickyPath = "/home/user/proj$&$$$`$'/dist/adapters/mcp/server.js";
      const trickyNode = "/opt/node$&/bin/node";
      const updated = upsertTomlMcpBlock(initial, trickyPath, trickyNode);

      assert.ok(updated.includes(`command = "${trickyNode}"`));
      assert.ok(updated.includes(`args = ["${trickyPath}"]`));
      assert.equal((updated.match(/# >>> timer-travel >>>/g) ?? []).length, 1);
      assert.ok(updated.includes('[mcp_servers.other]\ncommand = "keep-me"'));
    });

    it("cleans up timer-travel subtables, ignores unrelated servers & multiline strings, and preserves CRLF", () => {
      const crlfToml = [
        'model = "gpt-5"',
        'notes = """',
        "[mcp_servers.timer-travel]",
        'inside multiline string must stay"""',
        "",
        "[mcp_servers.timer-travel]",
        'command = "old-node"',
        "",
        "[mcp_servers.timer-travel.env]",
        'FOO = "bar"',
        "",
        '[mcp_servers."timer-travel".nested]',
        "x = 1",
        "",
        "[mcp_servers.timer-travel-extras]",
        'command = "extras-keep"',
        "",
        "[mcp_servers.other]",
        'command = "other-keep"',
        "",
      ].join("\r\n");

      const cleaned = removeTomlMcpBlock(crlfToml);
      // Pure CRLF (no bare LF)
      assert.equal(cleaned.replaceAll("\r\n", "").includes("\n"), false);
      assert.equal(cleaned.includes('command = "old-node"'), false);
      assert.equal(cleaned.includes("[mcp_servers.timer-travel.env]"), false);
      assert.equal(cleaned.includes('[mcp_servers."timer-travel".nested]'), false);
      assert.equal(cleaned.includes('FOO = "bar"'), false);
      // Preserved entries
      assert.ok(cleaned.includes('inside multiline string must stay"""'));
      assert.ok(cleaned.includes('[mcp_servers.timer-travel-extras]\r\ncommand = "extras-keep"'));
      assert.ok(cleaned.includes('[mcp_servers.other]\r\ncommand = "other-keep"'));

      // Upsert on CRLF stays pure CRLF
      const upserted = upsertTomlMcpBlock(cleaned, "C:\\app\\server.js", "C:\\node\\node.exe");
      assert.equal(upserted.replaceAll("\r\n", "").includes("\n"), false);
      assert.ok(upserted.includes("[mcp_servers.timer-travel]\r\n"));
    });
  });

  describe("A-14: Windows hook idempotency & preserving unrelated hooks/plugins containing 'timer-travel'", () => {
    it("matches both modern and legacy double-escaped Windows hook paths regardless of install dir name", () => {
      const modernWin = {
        matcher: "Edit|Bash",
        hooks: [
          {
            type: "command",
            command: '"C:\\Program Files\\nodejs\\node.exe" "C:\\custom-pkg\\dist\\adapters\\hooks\\runner.js" --event pre-tool',
          },
        ],
      };
      const legacyDoubleEscapedWin = {
        matcher: "Edit|Bash",
        hooks: [
          {
            type: "command",
            command: '"C:\\\\Program Files\\\\nodejs\\\\node.exe" "C:\\\\custom-pkg\\\\dist\\\\adapters\\\\hooks\\\\runner.js" --event pre-tool',
          },
        ],
      };
      const unrelatedUserHook = {
        matcher: "Bash",
        hooks: [
          {
            type: "command",
            command: "/home/user/timer-travel/scripts/my-linter.sh",
          },
        ],
      };

      assert.equal(isTimerTravelHookEntry(modernWin), true);
      assert.equal(isTimerTravelHookEntry(legacyDoubleEscapedWin), true);
      assert.equal(isTimerTravelHookEntry(unrelatedUserHook), false);
    });

    it("preserves unrelated user hooks and OpenCode plugins whose names/paths include 'timer-travel'", async () => {
      const sb = await createSandbox();
      try {
        // Seed Claude Code settings with an unrelated hook mentioning 'timer-travel' AND a mixed matcher block
        await mkdir(path.join(sb.home, ".claude"), { recursive: true });
        await writeFile(
          path.join(sb.home, ".claude", "settings.json"),
          JSON.stringify(
            {
              hooks: {
                PreToolUse: [
                  {
                    matcher: "Bash",
                    hooks: [{ type: "command", command: "/home/user/timer-travel/scripts/audit.sh" }],
                  },
                  {
                    matcher: "Edit",
                    hooks: [
                      { type: "command", command: "/opt/my-timer-travel-helper/check.sh" },
                      {
                        type: "command",
                        command: "'/usr/bin/node' '/old/pkg/dist/adapters/hooks/runner.js' --event pre-tool",
                      },
                    ],
                  },
                ],
              },
            },
            null,
            2,
          ),
        );

        await installForHarness("claude-code", { scope: "global", homeDir: sb.home, projectDir: sb.project });
        await uninstallForHarness("claude-code", { scope: "global", homeDir: sb.home, projectDir: sb.project });

        const claudeAfter = JSON.parse(
          await readFile(path.join(sb.home, ".claude", "settings.json"), "utf8"),
        ) as { hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> } };
        const remainingCommands = claudeAfter.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => h.command));
        assert.deepEqual(remainingCommands, [
          "/home/user/timer-travel/scripts/audit.sh",
          "/opt/my-timer-travel-helper/check.sh",
        ]);

        // Verify OpenCode plugin matching preserves unrelated plugins mentioning 'timer-travel'
        assert.equal(isTimerTravelPluginEntry("timer-travel"), true);
        assert.equal(isTimerTravelPluginEntry({ package: "/opt/custom-dir" }, "/opt/custom-dir"), true);
        assert.equal(isTimerTravelPluginEntry("timer-travel-extras"), false);
        assert.equal(isTimerTravelPluginEntry("my-timer-travel-plugin"), false);
        assert.equal(isTimerTravelPluginEntry("/home/user/timer-travel/other-plugin"), false);
        assert.equal(isTimerTravelPluginEntry({ package: "timer-travel-extras" }), false);
        assert.equal(isTimerTravelPluginEntry("@other-org/timer-travel"), false);
        assert.equal(isTimerTravelPluginEntry({ package: "@other-org/timer-traveler" }), false);

        await mkdir(path.join(sb.home, ".config", "opencode"), { recursive: true });
        await writeFile(
          path.join(sb.home, ".config", "opencode", "opencode.json"),
          JSON.stringify({
            plugins: [
              "timer-travel-extras",
              "@other-org/timer-travel",
              { package: "/home/user/timer-travel/other-plugin" },
            ],
          }),
        );

        await installForHarness("opencode", { scope: "global", homeDir: sb.home, projectDir: sb.project });
        await uninstallForHarness("opencode", { scope: "global", homeDir: sb.home, projectDir: sb.project });

        const ocAfter = JSON.parse(
          await readFile(path.join(sb.home, ".config", "opencode", "opencode.json"), "utf8"),
        ) as { plugins: unknown[] };
        assert.deepEqual(ocAfter.plugins, [
          "timer-travel-extras",
          "@other-org/timer-travel",
          { package: "/home/user/timer-travel/other-plugin" },
        ]);
      } finally {
        await sb.cleanup();
      }
    });
  });

  describe("A-15: OpenCode --project scope isolation", () => {
    it("does not mutate global ~/.config/opencode/cli.json on project install or uninstall", async () => {
      const sb = await createSandbox();
      try {
        // First install globally so global opencode.json and cli.json exist
        await installForHarness("opencode", { scope: "global", homeDir: sb.home, projectDir: sb.project });
        const globalCliPath = path.join(sb.home, ".config", "opencode", "cli.json");
        const globalServerPath = path.join(sb.home, ".config", "opencode", "opencode.json");
        const globalCliBefore = await readFile(globalCliPath, "utf8");
        const globalServerBefore = await readFile(globalServerPath, "utf8");

        // Project install should ONLY write <project>/opencode.json
        const projInstall = await installForHarness("opencode", {
          scope: "project",
          homeDir: sb.home,
          projectDir: sb.project,
        });
        assert.deepEqual(projInstall.modifiedFiles, [path.join(sb.project, "opencode.json")]);
        assert.equal(await readFile(globalCliPath, "utf8"), globalCliBefore);
        assert.equal(await readFile(globalServerPath, "utf8"), globalServerBefore);
        assert.ok(projInstall.notes.some((n) => n.includes("--project")));

        // Project uninstall should ONLY modify <project>/opencode.json, preserving global cli.json
        const projUninstall = await uninstallForHarness("opencode", {
          scope: "project",
          homeDir: sb.home,
          projectDir: sb.project,
        });
        assert.deepEqual(projUninstall.modifiedFiles, [path.join(sb.project, "opencode.json")]);
        assert.equal(await readFile(globalCliPath, "utf8"), globalCliBefore);
        assert.equal(await readFile(globalServerPath, "utf8"), globalServerBefore);
      } finally {
        await sb.cleanup();
      }
    });
  });

  describe("A-23: No-op uninstall preservation, built artifact validation, and _npx warning", () => {
    it("does not rewrite untouched JSONC or TOML configs when timer-travel is not installed", async () => {
      const sb = await createSandbox();
      try {
        const files: Array<{ path: string; content: string }> = [
          {
            path: path.join(sb.home, ".config", "opencode", "opencode.json"),
            content: '{\n  // preserve my comment\n  "plugins": ["other-plugin"],\n}\n',
          },
          {
            path: path.join(sb.home, ".config", "opencode", "cli.json"),
            content: '{\n  // cli comment\n  "plugins": ["other-tui"],\n}\n',
          },
          {
            path: path.join(sb.home, ".claude", "settings.json"),
            content: '{\n  // claude comment\n  "theme": "dark",\n  "hooks": { "PreToolUse": [{ "matcher": "Other", "hooks": [] }] },\n}\n',
          },
          {
            path: path.join(sb.home, ".claude.json"),
            content: '{\n  // mcp comment\n  "mcpServers": { "other": { "command": "x" } },\n}\n',
          },
          {
            path: path.join(sb.home, ".codex", "hooks.json"),
            content: '{\n  // codex hooks\n  "hooks": { "PreToolUse": [{ "hooks": [{ "type": "command", "command": "echo hi" }] }] },\n}\n',
          },
          {
            path: path.join(sb.home, ".codex", "config.toml"),
            content: 'model = "gpt-5"\r\n\r\n[mcp_servers.other]\r\ncommand = "other"\r\n',
          },
          {
            path: path.join(sb.home, ".gemini", "settings.json"),
            content: '{\n  // gemini comment\n  "mcpServers": { "other": { "command": "y" } },\n}\n',
          },
          {
            path: path.join(sb.home, ".cursor", "mcp.json"),
            content: '{\n  // cursor mcp\n  "mcpServers": { "other": { "command": "z" } },\n}\n',
          },
          {
            path: path.join(sb.home, ".cursor", "hooks.json"),
            content: '{\n  // cursor hooks\n  "version": 1,\n  "hooks": { "beforeSubmitPrompt": [{ "command": "echo ok" }] },\n}\n',
          },
        ];

        for (const f of files) {
          await mkdir(path.dirname(f.path), { recursive: true });
          await writeFile(f.path, f.content, "utf8");
        }

        for (const target of ALL_HARNESSES) {
          const res = await uninstallForHarness(target, {
            scope: "global",
            homeDir: sb.home,
            projectDir: sb.project,
          });
          assert.deepEqual(res.modifiedFiles, [], `Expected no modifiedFiles for untouched ${target}`);
        }

        for (const f of files) {
          assert.equal(await readFile(f.path, "utf8"), f.content);
          assert.equal(existsSync(`${f.path}.timer-travel.bak`), false);
        }
      } finally {
        await sb.cleanup();
      }
    });

    it("fails early when required dist/ artifacts are missing and warns on ephemeral _npx packageRoot", async () => {
      const sb = await createSandbox();
      try {
        const unbuiltRoot = path.join(sb.root, "unbuilt-pkg");
        await mkdir(unbuiltRoot, { recursive: true });

        await assert.rejects(
          () =>
            installForHarness("claude-code", {
              scope: "global",
              homeDir: sb.home,
              projectDir: sb.project,
              packageRoot: unbuiltRoot,
            }),
          /archivos compilados requeridos/,
        );
        assert.equal(existsSync(path.join(sb.home, ".claude", "settings.json")), false);

        const npxRoot = path.join(sb.root, ".npm", "_npx", "abc123", "node_modules", "timer-travel");
        await seedFakeDist(npxRoot);
        const res = await installForHarness("codex", {
          scope: "global",
          homeDir: sb.home,
          projectDir: sb.project,
          packageRoot: npxRoot,
        });
        assert.ok(res.notes.some((n) => n.includes("npx")));
      } finally {
        await sb.cleanup();
      }
    });
  });

  describe("A-21 & A-22: Cross-platform clean script & hardened CI workflow", () => {
    it("uses a cross-platform Node clean script in package.json and hardened SHA-pinned CI workflow", async () => {
      const pkg = JSON.parse(await readFile(path.resolve("package.json"), "utf8")) as {
        scripts: Record<string, string>;
      };
      assert.equal(pkg.scripts.clean?.includes("rm -rf"), false);
      assert.match(pkg.scripts.clean ?? "", /fs\.rmSync/);

      const ci = await readFile(path.resolve(".github/workflows/ci.yml"), "utf8");
      assert.match(ci, /^permissions:\s*\n\s+contents:\s*read/m);
      assert.match(ci, /timeout-minutes:\s*15/);
      assert.match(ci, /uses:\s*actions\/checkout@[0-9a-f]{40}\b/);
      assert.match(ci, /uses:\s*actions\/setup-node@[0-9a-f]{40}\b/);
      assert.match(ci, /npm ci --ignore-scripts/);

      const pkgFull = JSON.parse(await readFile(path.resolve("package.json"), "utf8")) as {
        version: string;
      };
      const pluginManifest = JSON.parse(
        await readFile(path.resolve(".claude-plugin/plugin.json"), "utf8"),
      ) as { version: string };
      const initResp = await handleMcpRequest({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      });
      const serverVersion = (
        initResp?.result as { serverInfo?: { version?: string } } | undefined
      )?.serverInfo?.version;

      assert.equal(pluginManifest.version, pkgFull.version);
      assert.equal(serverVersion, pkgFull.version);
    });
  });
});
