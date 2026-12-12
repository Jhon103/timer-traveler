import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ObjectStore, SnapshotEngine } from "../dist/core/index.js";

async function createSandbox(): Promise<{
  root: string;
  workspace: string;
  storage: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-exp-"));
  const workspace = path.join(root, "workspace");
  const storage = path.join(root, "storage");
  await mkdir(workspace, { recursive: true });
  await mkdir(storage, { recursive: true });
  return {
    root,
    workspace,
    storage,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

describe("Experimental v0.4 Security, Stability & Optimization", () => {
  it("excludes sensitive files (.env, keys, credentials) by default while keeping .env.example", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "app.ts"), "export const ok = true;\n");
      await writeFile(path.join(sb.workspace, ".env"), "SECRET_KEY=supersecret\n");
      await writeFile(path.join(sb.workspace, ".env.example"), "SECRET_KEY=changeme\n");
      await writeFile(path.join(sb.workspace, "private.pem"), "PRIVATE KEY DATA\n");
      await writeFile(path.join(sb.workspace, "credentials.json"), '{"token":"abc"}\n');

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const cap = await engine.capture({ label: "security check", trigger: "manual" });
      assert.equal(cap.created, true);
      assert.equal(cap.snapshot?.fileCount, 2); // app.ts + .env.example ONLY
      assert.equal(cap.snapshot?.skippedSensitiveFiles, 3);

      const status = await engine.getStatus();
      assert.equal(status.skippedSensitiveFiles, 3);

      // Verify POSIX private storage permissions (0700 / 0600)
      if (process.platform !== "win32") {
        const idxMode = (await stat(path.join(engine.storageDir, "index.json"))).mode & 0o777;
        assert.equal(idxMode, 0o600);
      }
    } finally {
      await sb.cleanup();
    }
  });

  it("detects tampered/corrupted blobs via SHA-256 verification and repairs via doctor()", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "code.ts"), "export const answer = 42;\n".repeat(40));
      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "clean", trigger: "manual" });

      // Modify workspace and tamper with stored blob bytes
      await writeFile(path.join(sb.workspace, "code.ts"), "export const answer = 99;\n");
      const store = new ObjectStore(engine.storageDir);
      const manifestRaw = await readFile(
        path.join(engine.storageDir, "snapshots", `${s1.snapshot!.id}.json`),
        "utf8",
      );
      const manifest = JSON.parse(manifestRaw) as { files: Record<string, { hash: string }> };
      const hash = manifest.files["code.ts"]!.hash;
      const found = store.findBlob(hash);
      assert.ok(found);

      // Overwrite stored blob with valid-ish corrupted content
      const rawBuf = await readFile(found.filePath);
      const tampered = Buffer.from(rawBuf);
      tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
      await writeFile(found.filePath, tampered);

      // Restore must abort BEFORE modifying code.ts
      await assert.rejects(() => engine.restore(s1.snapshot!.id), /Restauración abortada/);
      assert.equal(await readFile(path.join(sb.workspace, "code.ts"), "utf8"), "export const answer = 99;\n");

      // Doctor detects corruption and repairs when requested
      const check = await engine.doctor({ repair: false });
      assert.equal(check.healthy, false);
      assert.equal(check.corruptBlobs, 1);

      const repaired = await engine.doctor({ repair: true });
      assert.ok(repaired.repairedItems >= 1);

      const afterRepair = await engine.doctor({ repair: false });
      assert.equal(afterRepair.healthy, true);
    } finally {
      await sb.cleanup();
    }
  });

  it("blocks invalid blob hash traversal attempts", async () => {
    const sb = await createSandbox();
    try {
      const store = new ObjectStore(sb.storage);
      await assert.rejects(() => store.getBlob("../../etc/passwd"), /Hash de blob inválido/);
    } finally {
      await sb.cleanup();
    }
  });

  it("recovers automatically when index.json is corrupted using index.json.bak or manifests", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "a.txt"), "v1\n");
      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      await engine.capture({ label: "s1", trigger: "manual" });
      await writeFile(path.join(sb.workspace, "a.txt"), "v2\n");
      await engine.capture({ label: "s2", trigger: "manual" });

      // Corrupt both index.json and index.json.bak to test manifest reconstruction too
      await writeFile(path.join(engine.storageDir, "index.json"), "{CORRUPT JSON!!!");
      await rm(path.join(engine.storageDir, "index.json.bak"), { force: true });

      const status = await engine.getStatus();
      assert.equal(status.snapshots.length, 2);
      assert.deepEqual(
        status.snapshots.map((s) => s.seq),
        [2, 1],
      );
    } finally {
      await sb.cleanup();
    }
  });

  it("optimizes blob compression (none -> brotli/auto) with measurable disk savings and keeps PNG raw", async () => {
    const sb = await createSandbox();
    try {
      const repetitiveCode = Array.from(
        { length: 400 },
        (_, i) => `export function handler_${i}(value: string) { return value.trim(); }`,
      ).join("\n");
      await writeFile(path.join(sb.workspace, "large.ts"), repetitiveCode);
      // Fake already-compressed PNG bytes
      const pngBytes = Buffer.alloc(1024, 0xab);
      await writeFile(path.join(sb.workspace, "logo.png"), pngBytes);

      const engine = new SnapshotEngine({
        workspaceDir: sb.workspace,
        storageRoot: sb.storage,
        initialConfig: { compression: "none" },
      });
      const s1 = await engine.capture({ label: "uncompressed", trigger: "manual" });

      const opt = await engine.optimize("brotli");
      assert.ok(opt.bytesSaved > 5000, `Expected significant compression savings, got ${opt.bytesSaved}`);
      assert.ok(opt.bytesAfter < opt.bytesBefore);

      // Verify auto mode keeps PNG as raw
      await engine.optimize("auto");
      const store = new ObjectStore(engine.storageDir);
      const manifestRaw = await readFile(
        path.join(engine.storageDir, "snapshots", `${s1.snapshot!.id}.json`),
        "utf8",
      );
      const manifest = JSON.parse(manifestRaw) as { files: Record<string, { hash: string }> };
      const pngFound = store.findBlob(manifest.files["logo.png"]!.hash);
      assert.equal(pngFound?.codec, "raw");

      // Verify full restore matches original bytes after optimization
      await writeFile(path.join(sb.workspace, "large.ts"), "broken");
      await engine.restore(s1.snapshot!.id);
      assert.equal(await readFile(path.join(sb.workspace, "large.ts"), "utf8"), repetitiveCode);
    } finally {
      await sb.cleanup();
    }
  });

  it("supports pinned snapshots protected from eviction and selective partial file rewind", async () => {
    const sb = await createSandbox();
    try {
      const engine = new SnapshotEngine({
        workspaceDir: sb.workspace,
        storageRoot: sb.storage,
        initialConfig: { maxSnapshots: 2 },
      });

      await writeFile(path.join(sb.workspace, "a.ts"), "a-v1\n");
      await writeFile(path.join(sb.workspace, "b.ts"), "b-v1\n");
      const s1 = await engine.capture({ label: "milestone v1", trigger: "manual", pinned: true });
      assert.equal(s1.snapshot?.pinned, true);

      await writeFile(path.join(sb.workspace, "a.ts"), "a-v2\n");
      await writeFile(path.join(sb.workspace, "b.ts"), "b-v2\n");
      await engine.capture({ label: "step 2", trigger: "manual", force: true });

      await writeFile(path.join(sb.workspace, "a.ts"), "a-v3\n");
      await writeFile(path.join(sb.workspace, "b.ts"), "b-v3\n");
      await engine.capture({ label: "step 3", trigger: "manual", force: true });

      // Because #1 is pinned and maxSnapshots=2, #2 should be evicted while #1 and #3 survive!
      const status = await engine.getStatus();
      assert.deepEqual(
        status.snapshots.map((s) => s.seq),
        [3, 1],
      );

      // Selective/partial rewind: restore ONLY a.ts from #1, keeping b.ts at b-v3!
      const partial = await engine.restore(s1.snapshot!.id, { files: ["a.ts"] });
      assert.equal(partial.partial, true);
      assert.equal(partial.restoredCount, 1);
      assert.equal(await readFile(path.join(sb.workspace, "a.ts"), "utf8"), "a-v1\n");
      assert.equal(await readFile(path.join(sb.workspace, "b.ts"), "utf8"), "b-v3\n");
    } finally {
      await sb.cleanup();
    }
  });
});
