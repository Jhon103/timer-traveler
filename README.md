# timer-travel

Multi-harness automatic snapshot and instant rewind plugin for AI coding assistants. It captures the state of your files before every modifying action and lets you roll back mistakes in seconds without polluting your Git history or running complex commands.

## Compatibility

| Harness | Automatic pre-action capture | Interface / Commands | Installation |
| --- | --- | --- | --- |
| **OpenCode v2** | Native hooks (`prompt` + `tool.execute.before`) | Native TUI (`/tt`, `/timer-travel`, `Alt+T`, `Alt+U`, `/timer-config`) | `timer-travel install opencode` or `opencode plugin add` |
| **Claude Code** | `UserPromptSubmit` + `PreToolUse` hooks | `/timer-travel` + MCP `timer_travel_*` + native plugin (`.claude-plugin/`) | `timer-travel install claude-code` or `--plugin-dir` |
| **OpenAI Codex CLI** | `UserPromptSubmit` + `PreToolUse` hooks (`hooks.json`) | MCP `timer_travel_*` (`config.toml`) + `timer-travel` skill | `timer-travel install codex` |
| **Gemini CLI** | `BeforeAgent` + `BeforeTool` hooks | MCP `timer_travel_*` (`settings.json`) | `timer-travel install gemini` |
| **Cursor** | `beforeSubmitPrompt` + `beforeShellExecution` hooks | MCP `timer_travel_*` (`mcp.json`) | `timer-travel install cursor` |
| **Any other MCP client / editor** | `timer-travel watch` (optional watch mode) | MCP server (`timer-travel mcp`) + interactive CLI (`timer-travel`) | `timer-travel mcp` / `npx timer-travel` |

Every harness shares the exact same snapshot engine and per-project store, so you can switch tools without losing your snapshot history.

## What It Does

- **Automatic capture before every action**: saves a snapshot before tools that modify files or run commands (`edit`, `write`, `patch`, `bash`, `shell`, etc.) and before each user prompt is processed.
- **Zero Git pollution**: snapshots are stored outside the repository (by default in `~/.timer-travel/projects/<project>`), using SHA-256 content deduplication and gzip compression. `.git` and `git status` remain completely untouched.
- **Interactive timeline**: displays the current live version, the numbered snapshot history with timestamp, trigger reason, and file change summary (`+`, `~`, `-`), diff previews, and confirmed rewind.
- **Safe bidirectional rewind**: before traveling to an earlier version, it automatically saves a safety backup of your current state so you can jump back forward anytime.
- **Configurable snapshot limit**: choose how many snapshots to retain (from 2 to 500, with presets for 5, 20, 50, or 100) based on your memory and disk capacity. When the limit is exceeded, the oldest snapshots rotate out and orphaned blobs are garbage-collected automatically.

## Quick Installation (Recommended)

Build the package (or install it globally with `npm install -g timer-travel` once published) and run the automatic installer:

```bash
npm install
npm run build

# Interactive wizard: automatically detects installed harnesses
node dist/cli/index.js install

# Or install directly for a specific harness
node dist/cli/index.js install opencode
node dist/cli/index.js install claude-code
node dist/cli/index.js install codex
node dist/cli/index.js install gemini
node dist/cli/index.js install cursor
node dist/cli/index.js install all
```

Add `--project` to install configuration inside the current repository instead of globally. To uninstall cleanly without affecting the rest of your setup:

```bash
node dist/cli/index.js uninstall codex
```

## Usage by Harness

### OpenCode v2

Once OpenCode starts with the plugin enabled, instant commands appear in the `/` menu, the command palette (`Ctrl+P`), and keyboard shortcuts:

| Command | Aliases | Shortcut | Action |
| --- | --- | --- | --- |
| `/tt` | `/timer-travel`, `/rewind`, `/snapshots` | `Alt+T` | Opens the **interactive Timeline** showing the current version and saved snapshots |
| `/snapshot [note]` | `/timer-save`, `/checkpoint` | | Creates a manual checkpoint of the current workspace |
| `/timer-undo` | `/tt-undo`, `/undo-snapshot` | `Alt+U` | Quickly rewinds to the previous snapshot (with confirmation) |
| `/timer-config` | `/tt-config`, `/tt-settings` | | Opens the interactive settings wizard |

Inside the Timeline (`/tt`): press `Enter` to open snapshot actions, `Ctrl+D` to inspect the diff against the live workspace, `Ctrl+N` to save a manual snapshot, `Ctrl+G` to open settings, and `Ctrl+X` to delete the selected snapshot.

If you prefer manual local configuration in OpenCode, register the plugin path in both `~/.config/opencode/opencode.json` (server) and `~/.config/opencode/cli.json` (TUI). Installing via `opencode plugin add` or `timer-travel install opencode` configures both automatically.

### Claude Code

You have two equivalent options:
- Run `timer-travel install claude-code` (configures hooks in `~/.claude/settings.json`, the MCP server, and the `/timer-travel` slash command).
- Or load the repository root directly as a native Claude Code plugin (includes `.claude-plugin/plugin.json`, `hooks/hooks.json`, `.mcp.json`, and `skills/timer-travel/SKILL.md`):

```bash
claude --plugin-dir /absolute/path/to/timer-travel
```

### OpenAI Codex CLI

Run `timer-travel install codex`. The installer safely adds:
- `UserPromptSubmit` and `PreToolUse` hooks in `~/.codex/hooks.json`.
- The `[mcp_servers.timer-travel]` block in `~/.codex/config.toml` (without altering your existing settings).
- The `timer-travel` skill in `~/.codex/skills/timer-travel/SKILL.md`.

### Gemini CLI and Cursor

Run `timer-travel install gemini` or `timer-travel install cursor` to register automatic pre-action hooks and the `timer-travel` MCP server with all 8 tools (`timer_travel_list`, `timer_travel_snapshot`, `timer_travel_diff`, `timer_travel_restore`, `timer_travel_undo`, `timer_travel_config`, `timer_travel_delete`, `timer_travel_clear`).

### Standalone CLI and Watch Mode

You can also use `timer-travel` directly from any terminal without depending on an AI agent:

```bash
# Interactive menu in the current directory
timer-travel

# Quick subcommands
timer-travel list [--limit N] [--offset N]
timer-travel status [--limit N] [--offset N]
timer-travel save "before refactor"
timer-travel diff #2
timer-travel rewind #2
timer-travel undo
timer-travel delete #2
timer-travel config --max 30
timer-travel watch --interval 5000
timer-travel clear --yes
```

### Environment Variables

| Variable | Description |
| --- | --- |
| `TIMER_TRAVEL_HOME` | Override the snapshot storage root directory (defaults to `$XDG_DATA_HOME/timer-travel` or `~/.timer-travel`) |
| `TIMER_TRAVEL_CWD` | Default workspace directory for the MCP server and hook runner |
| `TIMER_TRAVEL_ALLOWED_ROOTS` | Path-delimited (`:` on POSIX, `;` on Windows) list of additional workspace roots allowed by the MCP server |

## Configuration

Adjust settings live (via `/timer-config`, the `timer_travel_config` MCP tool, or `timer-travel config --max N`) or pass initial defaults under `options` in `opencode.json`:

| Option | Default | Description |
| --- | --- | --- |
| `maxSnapshots` | `20` | Maximum number of snapshots kept per project (range `2` to `500`) |
| `autoCapture` | `true` | Automatically capture snapshots before tools that modify the workspace |
| `captureBeforePrompt` | `true` | Capture a snapshot right before each prompt is processed |
| `saveBeforeRewind` | `true` | Automatically save a safety backup of the live state before rewinding |
| `maxFileSizeMB` | `10` | Skip individual files larger than this size |
| `respectGitignore` | `true` | Respect `.gitignore` rules in addition to heavy directories (`node_modules`, `dist`, `.git`, etc.) |
| `ignore` | `[]` | Additional ignore patterns (for example `["*.log", "tmp/"]`) |

## Architecture

```text
timer-travel/
├── .claude-plugin/plugin.json         # Native Claude Code plugin manifest
├── .mcp.json                          # Bundled MCP server configuration
├── hooks/hooks.json                   # Native PreToolUse + UserPromptSubmit hooks
├── skills/timer-travel/SKILL.md       # Universal interactive skill
└── src/
    ├── core/                          # Harness-agnostic core engine (zero external runtime deps)
    │   ├── config.ts                  # Persistent config and retention presets
    │   ├── diff.ts                    # Tree comparator and hunk-based LCS diff
    │   ├── engine.ts                  # SnapshotEngine (capture, safe rewind, GC)
    │   ├── errors.ts                  # Typed SnapshotEngineError codes
    │   ├── format.ts                  # Time, byte-size, terminal sanitization, and badge formatters
    │   ├── lock.ts                    # Atomic cross-process file lock with stale lock recovery
    │   ├── object-store.ts            # Deduplicated SHA-256 + gzip object store
    │   ├── scanner.ts                 # Fast scanner with stat cache and .gitignore support
    │   ├── tools.ts                   # Universal mutating-tool classifier
    │   └── types.ts                   # Public types
    ├── adapters/
    │   ├── opencode/                  # Native OpenCode v2 adapter (server + TUI + RPC)
    │   ├── hooks/runner.ts            # Universal hook runner (Claude Code, Codex, Gemini, Cursor)
    │   ├── mcp/server.ts              # Zero-dependency stdio MCP server
    │   └── installer/index.ts         # Multi-harness auto-installer and uninstaller
    └── cli/index.ts                   # Interactive CLI, watch, install, mcp, and hook commands
```

## Development and Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](./LICENSE)
