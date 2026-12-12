import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SnapshotEngine } from "../dist/core/index.js";
import { isMutatingTool } from "../dist/adapters/opencode/server.js";

async function createTempSandbox(): Promise<{
  workspaceDir: string;
  storageRoot: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-test-"));
  const workspaceDir = path.join(root, "workspace");
  const storageRoot = path.join(root, "storage");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(storageRoot, { recursive: true });
  return {
    workspaceDir,
    storageRoot,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

describe("Timer Travel SnapshotEngine", () => {
  it("captures snapshots, skips identical states, and rewinds cleanly without touching Git", async () => {
    const sandbox = await createTempSandbox();
    try {
      // Initialize a real git repo in workspace to verify zero git pollution
      execFileSync("git", ["init", "-q"], { cwd: sandbox.workspaceDir });
      await writeFile(path.join(sandbox.workspaceDir, "app.ts"), 'export const version = 1;\n');
      await writeFile(path.join(sandbox.workspaceDir, "keep.txt"), "hello\n");
      execFileSync("git", ["add", "."], { cwd: sandbox.workspaceDir });
      execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
        { cwd: sandbox.workspaceDir },
      );

      const engine = new SnapshotEngine({
        workspaceDir: sandbox.workspaceDir,
        storageRoot: sandbox.storageRoot,
      });

      // Capture #1
      const c1 = await engine.capture({
        label: "Antes de edit: app.ts",
        trigger: "auto-tool",
        action: "edit",
      });
      assert.equal(c1.created, true);
      assert.equal(c1.snapshot?.seq, 1);

      // Duplicate capture when nothing changed should be skipped
      const cDup = await engine.capture({
        label: "Duplicado",
        trigger: "auto-tool",
        action: "edit",
      });
      assert.equal(cDup.created, false);
      assert.equal(cDup.skippedReason, "unchanged");

      // Mutate workspace: modify app.ts, delete keep.txt, add nested/new.ts
      await writeFile(path.join(sandbox.workspaceDir, "app.ts"), 'export const version = 2;\n');
      await rm(path.join(sandbox.workspaceDir, "keep.txt"));
      await mkdir(path.join(sandbox.workspaceDir, "nested"), { recursive: true });
      await writeFile(path.join(sandbox.workspaceDir, "nested", "new.ts"), "export const x = 42;\n");

      // Capture #2 before another mutation
      const c2 = await engine.capture({
        label: "Antes de edit: nested/new.ts",
        trigger: "auto-tool",
        action: "edit",
      });
      assert.equal(c2.created, true);
      assert.equal(c2.snapshot?.seq, 2);

      // Make one more unsaved live change (version = 3)
      await writeFile(path.join(sandbox.workspaceDir, "app.ts"), 'export const version = 3;\n');

      const statusBefore = await engine.getStatus();
      assert.equal(statusBefore.liveDirty, true);
      assert.equal(statusBefore.snapshots.length, 2);

      // Rewind to #1 -> should auto-save #3 (version = 3), restore app.ts=1, recreate keep.txt, remove nested/new.ts & nested/
      const rewind1 = await engine.restore(c1.snapshot!.id);
      assert.equal(rewind1.targetSnapshot.seq, 1);
      assert.ok(rewind1.safetySnapshot, "Expected automatic safety backup before rewind");
      assert.equal(rewind1.safetySnapshot?.seq, 3);
      assert.equal(
        await readFile(path.join(sandbox.workspaceDir, "app.ts"), "utf8"),
        'export const version = 1;\n',
      );
      assert.equal(
        await readFile(path.join(sandbox.workspaceDir, "keep.txt"), "utf8"),
        "hello\n",
      );
      assert.equal(existsSync(path.join(sandbox.workspaceDir, "nested", "new.ts")), false);
      assert.equal(existsSync(path.join(sandbox.workspaceDir, "nested")), false);

      // Bidirectional time travel: jump forward to the auto-saved #3!
      const forward = await engine.restore(rewind1.safetySnapshot!.id);
      assert.equal(forward.targetSnapshot.seq, 3);
      assert.equal(
        await readFile(path.join(sandbox.workspaceDir, "app.ts"), "utf8"),
        'export const version = 3;\n',
      );
      assert.equal(existsSync(path.join(sandbox.workspaceDir, "nested", "new.ts")), true);

      // Rewind back to #1 and verify Git is 100% clean (no untracked timer-travel files, only 1 commit!)
      await engine.restore(c1.snapshot!.id);
      const gitStatus = execFileSync("git", ["status", "--porcelain"], {
        cwd: sandbox.workspaceDir,
        encoding: "utf8",
      });
      assert.equal(gitStatus.trim(), "");
      const commitCount = execFileSync("git", ["rev-list", "--count", "HEAD"], {
        cwd: sandbox.workspaceDir,
        encoding: "utf8",
      }).trim();
      assert.equal(commitCount, "1");
    } finally {
      await sandbox.cleanup();
    }
  });

  it("enforces configurable maxSnapshots and garbage-collects orphaned blobs", async () => {
    const sandbox = await createTempSandbox();
    try {
      const engine = new SnapshotEngine({
        workspaceDir: sandbox.workspaceDir,
        storageRoot: sandbox.storageRoot,
        initialConfig: { maxSnapshots: 3 },
      });

      for (let i = 1; i <= 5; i++) {
        await writeFile(path.join(sandbox.workspaceDir, "data.txt"), `content-${i}-${"x".repeat(200)}\n`);
        await engine.capture({
          label: `Step ${i}`,
          trigger: "manual",
          force: true,
        });
      }

      const status = await engine.getStatus();
      assert.equal(status.snapshots.length, 3);
      // Newest-first: #5, #4, #3
      assert.deepEqual(
        status.snapshots.map((s) => s.seq),
        [5, 4, 3],
      );
      // Only 3 unique blobs should remain after GC
      assert.equal(status.stats.blobCount, 3);

      // Lower maxSnapshots dynamically to 2 -> should immediately evict #3 and GC its blob
      const updated = await engine.updateConfig({ maxSnapshots: 2 });
      assert.equal(updated.config.maxSnapshots, 2);
      assert.equal(updated.evictedCount, 1);

      const statusAfter = await engine.getStatus();
      assert.deepEqual(
        statusAfter.snapshots.map((s) => s.seq),
        [5, 4],
      );
      assert.equal(statusAfter.stats.blobCount, 2);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("supports quick undo, respects .gitignore, preserves executable permissions, and builds diffs", async () => {
    const sandbox = await createTempSandbox();
    try {
      await writeFile(path.join(sandbox.workspaceDir, ".gitignore"), "ignored.log\nsecret/\n");
      const scriptPath = path.join(sandbox.workspaceDir, "run.sh");
      await writeFile(scriptPath, "#!/bin/sh\necho v1\n");
      await chmod(scriptPath, 0o755);
      await writeFile(path.join(sandbox.workspaceDir, "ignored.log"), "do not touch\n");

      const engine = new SnapshotEngine({
        workspaceDir: sandbox.workspaceDir,
        storageRoot: sandbox.storageRoot,
      });

      const s1 = await engine.capture({ label: "v1", trigger: "manual" });
      assert.equal(s1.created, true);

      // Modify script and ignored file
      await writeFile(scriptPath, "#!/bin/sh\necho v2\n");
      await chmod(scriptPath, 0o644);
      await writeFile(path.join(sandbox.workspaceDir, "ignored.log"), "updated ignored log\n");

      const diff = await engine.diffAgainstLive(s1.snapshot!.id);
      assert.equal(diff.counts.modified, 1);
      assert.equal(diff.files[0]?.path, "run.sh");
      assert.match(diff.files[0]?.preview ?? "", /- echo v1/);
      assert.match(diff.files[0]?.preview ?? "", /\+ echo v2/);

      // Undo should restore run.sh (including 0o755 mode) WITHOUT touching ignored.log!
      const undone = await engine.undo();
      assert.equal(undone.targetSnapshot.seq, 1);
      assert.equal(await readFile(scriptPath, "utf8"), "#!/bin/sh\necho v1\n");
      if (process.platform !== "win32") {
        const modeAfter = (await stat(scriptPath)).mode & 0o777;
        assert.equal(modeAfter, 0o755);
      }
      assert.equal(
        await readFile(path.join(sandbox.workspaceDir, "ignored.log"), "utf8"),
        "updated ignored log\n",
      );
    } finally {
      await sandbox.cleanup();
    }
  });

  it("classifies mutating vs read-only OpenCode tools accurately", () => {
    assert.equal(isMutatingTool("edit"), true);
    assert.equal(isMutatingTool("write"), true);
    assert.equal(isMutatingTool("apply_patch"), true);
    assert.equal(isMutatingTool("bash"), true);
    assert.equal(isMutatingTool("shell"), true);
    assert.equal(isMutatingTool("read"), false);
    assert.equal(isMutatingTool("grep"), false);
    assert.equal(isMutatingTool("glob"), false);
    assert.equal(isMutatingTool("websearch"), false);
    assert.equal(isMutatingTool("timer_travel_list"), false);
    assert.equal(isMutatingTool("timer_travel_restore"), false);
  });
});
