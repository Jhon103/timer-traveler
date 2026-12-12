import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SnapshotEngine } from "../dist/core/index.js";
import tuiPlugin from "../dist/adapters/opencode/tui.js";

describe("OpenCode TUI Plugin Integration", () => {
  it("registers slash commands, palette commands, opens timeline, and rewinds interactively", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-tui-test-"));
    const workspaceDir = path.join(root, "workspace");
    const storageRoot = path.join(root, "storage");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(storageRoot, { recursive: true });

    try {
      await writeFile(path.join(workspaceDir, "hello.txt"), "estado-inicial\n");
      const engine = new SnapshotEngine({ workspaceDir, storageRoot });
      const s1 = await engine.capture({
        label: "Antes de edit: hello.txt",
        trigger: "auto-tool",
        action: "edit",
      });
      assert.equal(s1.created, true);

      await writeFile(path.join(workspaceDir, "hello.txt"), "estado-roto\n");

      const registeredCommands: Array<{
        id?: string;
        slash?: { name: string; aliases?: string[] };
        palette?: boolean;
        bind?: string | false;
        run: (input?: string) => unknown;
      }> = [];
      const toasts: Array<{ message: string; variant?: string }> = [];

      // Simulate user selecting snapshot #1 in Timeline -> choosing "rewind" -> confirming
      let selectCallCount = 0;
      const mockCtx = {
        options: {},
        location: { directory: workspaceDir },
        data: {
          location: { default: () => ({ directory: workspaceDir }) },
        },
        storage: {
          memory: (_key: string, opts: { initial: Record<string, unknown> }) => {
            const state = { ...opts.initial };
            return [
              state,
              (mutate: (draft: Record<string, unknown>) => void) => mutate(state),
            ] as const;
          },
        },
        client: {
          rpc: () => ({
            status: () => engine.getStatus(),
            capture: (input: { label?: string; force?: boolean }) =>
              engine.capture({
                label: input?.label ?? "Manual",
                trigger: "manual",
                force: input?.force ?? true,
              }),
            restore: (input: { snapshotId: string }) => engine.restore(input.snapshotId),
            undo: () => engine.undo(),
            diff: (input: { snapshotId: string }) => engine.diffAgainstLive(input.snapshotId),
            deleteSnapshot: (input: { snapshotId: string }) =>
              engine.deleteSnapshot(input.snapshotId),
            clearAll: () => engine.clearAll(),
            updateConfig: (patch: Record<string, unknown>) => engine.updateConfig(patch),
            events: {
              on: () => () => {},
            },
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
            alert: async () => {},
            prompt: async () => undefined,
            confirm: async () => true,
            select: async (opts: { options: Array<{ title: string; value: unknown }> }) => {
              selectCallCount++;
              if (selectCallCount === 1) {
                // First dialog: Timeline -> verify current version item is present, then pick snapshot #1
                assert.match(opts.options[0]?.title ?? "", /VERSIÓN ACTUAL/);
                const snapOpt = opts.options.find(
                  (o) =>
                    typeof o.value === "object" &&
                    o.value !== null &&
                    (o.value as { kind?: string }).kind === "snapshot",
                );
                assert.ok(snapOpt, "Timeline should list saved snapshot #1");
                return snapOpt.value;
              }
              if (selectCallCount === 2) {
                // Second dialog: Snapshot actions -> choose "rewind"
                return "rewind";
              }
              return undefined;
            },
          },
        },
      };

      const cleanup = await tuiPlugin.setup(mockCtx as never);

      // Verify all 4 commands registered properly (/tt is primary so /tt + Enter opens Timeline first)
      const slashNames = registeredCommands.map((c) => c.slash?.name).filter(Boolean);
      assert.deepEqual(slashNames, ["tt", "snapshot", "timer-undo", "timer-config"]);
      const openAliases = registeredCommands[0]?.slash?.aliases ?? [];
      assert.ok(openAliases.includes("timer-travel"));

      // Execute /timer-travel command
      const openCmd = registeredCommands.find((c) => c.id === "timer-travel.open");
      assert.ok(openCmd);
      await openCmd.run();

      // Workspace file must be restored to "estado-inicial" and toast emitted
      assert.equal(await readFile(path.join(workspaceDir, "hello.txt"), "utf8"), "estado-inicial\n");
      assert.ok(
        toasts.some((t) => t.variant === "success" && t.message.includes("Rebobinado a #1")),
        "Expected success toast after rewind",
      );

      if (typeof cleanup === "function") await cleanup();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
