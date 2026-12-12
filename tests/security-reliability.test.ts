import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import { SnapshotEngine, scanWorkspace, withFileLock } from "../dist/core/index.js";
import { installForHarness } from "../dist/adapters/installer/index.js";

async function createSandbox(): Promise<{
  root: string;
  workspace: string;
  storage: string;
  home: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-sec-"));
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

describe("Security, Integrity & Reliability Hardening", () => {
  it("serializes concurrent multi-process captures via disk file lock without corruption", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "base.txt"), "initial\n");
      const engineUrl = pathToFileURL(path.resolve("dist/core/index.js")).href;

      // Spawn 4 concurrent child processes writing distinct files and capturing snapshots simultaneously
      const workers = Array.from({ length: 4 }, (_, idx) => {
        return new Promise<void>((resolve, reject) => {
          const code = `
            import { writeFile } from "node:fs/promises";
            import path from "node:path";
            import { SnapshotEngine } from ${JSON.stringify(engineUrl)};
            const engine = new SnapshotEngine({
              workspaceDir: ${JSON.stringify(sb.workspace)},
              storageRoot: ${JSON.stringify(sb.storage)},
            });
            await writeFile(path.join(${JSON.stringify(sb.workspace)}, "worker-${idx}.txt"), "worker-${idx}\\n");
            const res = await engine.capture({ label: "Worker ${idx}", trigger: "manual", force: true });
            if (!res.created || !res.snapshot) throw new Error("Capture failed");
          `;
          const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stderr = "";
          child.stderr.on("data", (d: Buffer) => {
            stderr += d.toString("utf8");
          });
          child.on("exit", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`Worker ${idx} exited ${code}: ${stderr}`));
          });
        });
      });

      await Promise.all(workers);

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const status = await engine.getStatus();
      assert.equal(status.snapshots.length, 4);
      const seqs = status.snapshots.map((s) => s.seq).sort((a, b) => a - b);
      assert.deepEqual(seqs, [1, 2, 3, 4]);
    } finally {
      await sb.cleanup();
    }
  });

  it("reclaims stale disk locks from dead PIDs automatically", async () => {
    const sb = await createSandbox();
    try {
      const lockPath = path.join(sb.storage, "stale.lock");
      await writeFile(lockPath, JSON.stringify({ pid: 999_999_999, createdAt: Date.now() }));
      const result = await withFileLock(lockPath, async () => "acquired");
      assert.equal(result, "acquired");
    } finally {
      await sb.cleanup();
    }
  });

  it("protects the target snapshot from eviction when rewinding to oldest at maxSnapshots", async () => {
    const sb = await createSandbox();
    try {
      const engine = new SnapshotEngine({
        workspaceDir: sb.workspace,
        storageRoot: sb.storage,
        initialConfig: { maxSnapshots: 3 },
      });

      await writeFile(path.join(sb.workspace, "file.txt"), "v1\n");
      const s1 = await engine.capture({ label: "v1", trigger: "manual", force: true });
      await writeFile(path.join(sb.workspace, "file.txt"), "v2\n");
      await engine.capture({ label: "v2", trigger: "manual", force: true });
      await writeFile(path.join(sb.workspace, "file.txt"), "v3\n");
      await engine.capture({ label: "v3", trigger: "manual", force: true });

      // Live unsaved v4 change -> rewind to oldest (#1) while at maxSnapshots = 3
      await writeFile(path.join(sb.workspace, "file.txt"), "v4-live\n");
      const res = await engine.restore(s1.snapshot!.id);
      assert.equal(res.targetSnapshot.seq, 1);
      assert.equal(res.safetySnapshot?.seq, 4);

      const status = await engine.getStatus();
      assert.equal(status.snapshots.length, 3);
      assert.equal(status.activeSnapshotId, s1.snapshot!.id);
      assert.equal(status.liveDirty, false);
      assert.ok(
        status.snapshots.some((s) => s.id === s1.snapshot!.id),
        "Rewound target snapshot #1 must NOT be evicted during retention",
      );
      assert.ok(
        status.snapshots.some((s) => s.id === res.safetySnapshot!.id),
        "Safety snapshot #4 must be preserved",
      );
    } finally {
      await sb.cleanup();
    }
  });

  it("aborts restore before modifying any workspace file if a blob is missing (pre-flight integrity)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "a.txt"), "a-v1\n");
      await writeFile(path.join(sb.workspace, "b.txt"), "b-v1\n");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "v1", trigger: "manual" });

      await writeFile(path.join(sb.workspace, "a.txt"), "a-v2\n");
      await writeFile(path.join(sb.workspace, "b.txt"), "b-v2\n");

      // Corrupt/delete one object blob from #1 manually (regardless of codec extension)
      const manifestRaw = await readFile(
        path.join(engine.storageDir, "snapshots", `${s1.snapshot!.id}.json`),
        "utf8",
      );
      const manifest = JSON.parse(manifestRaw) as { files: Record<string, { hash: string }> };
      const bHash = manifest.files["b.txt"]!.hash;
      for (const ext of ["zst", "br", "gz", "raw"]) {
        await rm(path.join(engine.storageDir, "objects", bHash.slice(0, 2), `${bHash}.${ext}`), {
          force: true,
        });
      }

      await assert.rejects(() => engine.restore(s1.snapshot!.id), /Restauración abortada/);

      // Neither a.txt nor b.txt should have been touched
      assert.equal(await readFile(path.join(sb.workspace, "a.txt"), "utf8"), "a-v2\n");
      assert.equal(await readFile(path.join(sb.workspace, "b.txt"), "utf8"), "b-v2\n");
    } finally {
      await sb.cleanup();
    }
  });

  it("blocks restore through a symlink pointing outside the workspace", async () => {
    if (process.platform === "win32") return;
    const sb = await createSandbox();
    try {
      const outsideFile = path.join(sb.root, "outside-secret.txt");
      await writeFile(outsideFile, "untouched-outside\n");
      await writeFile(path.join(sb.workspace, "target.txt"), "original\n");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "v1", trigger: "manual" });

      // Replace target.txt with a symlink pointing outside workspace
      await rm(path.join(sb.workspace, "target.txt"));
      await symlink(outsideFile, path.join(sb.workspace, "target.txt"));

      await assert.rejects(() => engine.restore(s1.snapshot!.id), /enlace simbólico/);
      assert.equal(await readFile(outsideFile, "utf8"), "untouched-outside\n");
    } finally {
      await sb.cleanup();
    }
  });

  it("produces accurate multi-hunk LCS diffs for scattered edits and reuses stat cache", async () => {
    const sb = await createSandbox();
    try {
      const lines = Array.from({ length: 80 }, (_, i) => `line-${i + 1}`);
      await writeFile(path.join(sb.workspace, "big.txt"), lines.join("\n") + "\n");
      await writeFile(path.join(sb.workspace, "unchanged.txt"), "static\n");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "base", trigger: "manual" });

      // Verify stat cache hits on unchanged scan
      const manifestRaw = await readFile(
        path.join(engine.storageDir, "snapshots", `${s1.snapshot!.id}.json`),
        "utf8",
      );
      const manifest = JSON.parse(manifestRaw) as { files: Record<string, never> };
      const cfg = await engine.getConfig();
      const cachedScan = await scanWorkspace(sb.workspace, cfg, { statCache: manifest.files });
      assert.equal(cachedScan.cacheHits, 2);

      // Edit only line 3 and line 75
      const edited = [...lines];
      edited[2] = "line-3-CHANGED";
      edited[74] = "line-75-CHANGED";
      await writeFile(path.join(sb.workspace, "big.txt"), edited.join("\n") + "\n");

      const diff = await engine.diffAgainstLive(s1.snapshot!.id);
      const preview = diff.files[0]?.preview ?? "";
      assert.match(preview, /- line-3/);
      assert.match(preview, /\+ line-3-CHANGED/);
      assert.match(preview, /- line-75/);
      assert.match(preview, /\+ line-75-CHANGED/);
      // Unchanged middle lines (like line-40) must NOT be falsely marked as removed/added
      assert.equal(preview.includes("- line-40"), false);
      assert.equal(preview.includes("+ line-40"), false);
    } finally {
      await sb.cleanup();
    }
  });

  it("installs cleanly into JSONC config files with comments and trailing commas", async () => {
    const sb = await createSandbox();
    try {
      await mkdir(path.join(sb.home, ".config", "opencode"), { recursive: true });
      await writeFile(
        path.join(sb.home, ".config", "opencode", "opencode.json"),
        `{
          // User comment
          "plugins": [
            "other-plugin",
          ],
          /* block comment */
        }\n`,
      );

      const res = await installForHarness("opencode", {
        scope: "global",
        homeDir: sb.home,
        projectDir: sb.workspace,
      });
      assert.equal(res.action, "installed");
      const parsed = JSON.parse(
        await readFile(path.join(sb.home, ".config", "opencode", "opencode.json"), "utf8"),
      ) as { plugins: unknown[] };
      assert.equal(parsed.plugins.length, 2);
    } finally {
      await sb.cleanup();
    }
  });
});
