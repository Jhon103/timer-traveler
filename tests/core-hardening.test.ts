import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, link, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import {
  DEFAULT_CONFIG,
  MAX_IGNORE_PATTERNS,
  ObjectStore,
  SnapshotEngine,
  SnapshotEngineError,
  atomicWriteFile,
  buildDetailedDiff,
  compareFileTrees,
  extractPromptPreview,
  formatBytes,
  formatClockTime,
  formatRelativeTime,
  isMutatingTool,
  redactSensitiveText,
  sanitizeConfig,
  sanitizeTerminalText,
  scanWorkspace,
  summarizeToolTarget,
  withFileLock,
} from "../dist/core/index.js";

const gzipAsync = promisify(gzip);

async function createSandbox(): Promise<{
  root: string;
  workspace: string;
  storage: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "timer-travel-core-hardening-"));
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

describe("Core Hardening: Scanner & Ignore Security/Semantics", () => {
  it("resists catastrophic ReDoS patterns in .gitignore and config.ignore (C-01)", async () => {
    const sb = await createSandbox();
    try {
      const evilGitignore = [
        "**/**/**/**/**/**/**/**/**/x",
        "a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b",
        "**/a*a*a*a*a*a*a*a*a*a*a*a*b/**",
      ].join("\n");
      await writeFile(path.join(sb.workspace, ".gitignore"), evilGitignore);
      await writeFile(path.join(sb.workspace, `${"a".repeat(60)}c.txt`), "safe\n");

      const start = performance.now();
      const scanned = await scanWorkspace(sb.workspace, {
        ...DEFAULT_CONFIG,
        ignore: ["*/*/*/*/*/*/*/*/*/*/*/*/nope"],
      });
      const elapsedMs = performance.now() - start;

      assert.ok(elapsedMs < 500, `Expected linear-time scan (<500ms), got ${elapsedMs.toFixed(1)}ms`);
      assert.equal(Object.hasOwn(scanned.files, `${"a".repeat(60)}c.txt`), true);
    } finally {
      await sb.cleanup();
    }
  });

  it("handles directory-only .gitignore rules, char classes, escapes, and negated DEFAULT_IGNORE overrides (C-16)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(
        path.join(sb.workspace, ".gitignore"),
        [
          "cache/",
          "*.[oa]",
          "\\#literal.txt",
          "\\!bang.txt",
          "*.log",
          "!keep.log",
        ].join("\n") + "\n",
      );

      // Regular file named src/cache must NOT be ignored by directory-only `cache/`
      await mkdir(path.join(sb.workspace, "src"), { recursive: true });
      await writeFile(path.join(sb.workspace, "src", "cache"), "regular-file\n");

      // Directory nested/cache/ and its contents MUST be ignored
      await mkdir(path.join(sb.workspace, "nested", "cache"), { recursive: true });
      await writeFile(path.join(sb.workspace, "nested", "cache", "tmp.bin"), "ignored-dir\n");

      // Char class and escaped files
      await writeFile(path.join(sb.workspace, "foo.o"), "obj\n");
      await writeFile(path.join(sb.workspace, "foo.c"), "src\n");
      await writeFile(path.join(sb.workspace, "#literal.txt"), "hash\n");
      await writeFile(path.join(sb.workspace, "!bang.txt"), "bang\n");
      await writeFile(path.join(sb.workspace, "drop.log"), "drop\n");
      await writeFile(path.join(sb.workspace, "keep.log"), "keep\n");

      // Nested `src/target/mod.ts` un-ignored via negated config.ignore
      await mkdir(path.join(sb.workspace, "src", "target"), { recursive: true });
      await writeFile(path.join(sb.workspace, "src", "target", "mod.ts"), "export const ok = 1;\n");

      const scanned = await scanWorkspace(sb.workspace, {
        ...DEFAULT_CONFIG,
        ignore: ["!src/target"],
      });

      assert.equal(Object.hasOwn(scanned.files, "src/cache"), true, "Regular file src/cache must not be ignored by cache/");
      assert.equal(Object.hasOwn(scanned.files, "nested/cache/tmp.bin"), false);
      assert.equal(Object.hasOwn(scanned.files, "foo.o"), false);
      assert.equal(Object.hasOwn(scanned.files, "foo.c"), true);
      assert.equal(Object.hasOwn(scanned.files, "#literal.txt"), false);
      assert.equal(Object.hasOwn(scanned.files, "!bang.txt"), false);
      assert.equal(Object.hasOwn(scanned.files, "drop.log"), false);
      assert.equal(Object.hasOwn(scanned.files, "keep.log"), true);
      assert.equal(Object.hasOwn(scanned.files, "src/target/mod.ts"), true);
    } finally {
      await sb.cleanup();
    }
  });

  it("ignores sensitive credential files by default while keeping .env.example and explicit opt-ins", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, ".env"), "SECRET=123\n");
      await writeFile(path.join(sb.workspace, ".env.local"), "TOKEN=abc\n");
      await writeFile(path.join(sb.workspace, ".env.example"), "SECRET=\n");
      await writeFile(path.join(sb.workspace, "private.key"), "KEYDATA\n");
      await writeFile(path.join(sb.workspace, "cert.pem"), "PEMDATA\n");
      await writeFile(path.join(sb.workspace, "id_rsa"), "SSHKEY\n");
      await writeFile(path.join(sb.workspace, "app.ts"), "export const a = 1;\n");

      const scannedDefault = await scanWorkspace(sb.workspace, {
        ...DEFAULT_CONFIG,
        respectGitignore: false,
      });
      assert.equal(Object.hasOwn(scannedDefault.files, ".env"), false);
      assert.equal(Object.hasOwn(scannedDefault.files, ".env.local"), false);
      assert.equal(Object.hasOwn(scannedDefault.files, "private.key"), false);
      assert.equal(Object.hasOwn(scannedDefault.files, "cert.pem"), false);
      assert.equal(Object.hasOwn(scannedDefault.files, "id_rsa"), false);
      assert.equal(Object.hasOwn(scannedDefault.files, ".env.example"), true);
      assert.equal(Object.hasOwn(scannedDefault.files, "app.ts"), true);

      const scannedOptIn = await scanWorkspace(sb.workspace, {
        ...DEFAULT_CONFIG,
        respectGitignore: false,
        ignore: ["!.env"],
      });
      assert.equal(Object.hasOwn(scannedOptIn.files, ".env"), true);
    } finally {
      await sb.cleanup();
    }
  });

  it("ignores symlinked .gitignore files without following them (C-11)", async () => {
    if (process.platform === "win32") return;
    const sb = await createSandbox();
    try {
      const outsideIgnore = path.join(sb.root, "evil-gitignore");
      await writeFile(outsideIgnore, "*.ts\n");
      await symlink(outsideIgnore, path.join(sb.workspace, ".gitignore"));
      await writeFile(path.join(sb.workspace, "index.ts"), "export const a = 1;\n");

      const scanned = await scanWorkspace(sb.workspace, DEFAULT_CONFIG);
      assert.equal(Object.hasOwn(scanned.files, "index.ts"), true);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Core Hardening: ObjectStore Security, Integrity & Permissions", () => {
  it("blocks path traversal, mismatched precomputedHash, tampered blobs, and gzip bombs (C-02, C-03)", async () => {
    const sb = await createSandbox();
    try {
      const store = new ObjectStore(sb.storage);

      // Path traversal hashes must throw INVALID_PATH
      await assert.rejects(
        () => store.getBlob("../../etc/passwd"),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "INVALID_PATH",
      );
      await assert.rejects(
        () => store.putBlob(Buffer.from("x"), "../../evil"),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "INVALID_PATH",
      );

      // Mismatched precomputedHash must throw CORRUPT_STORE (prevents store poisoning)
      const content = Buffer.from("hello world");
      const wrongHash = "0".repeat(64);
      await assert.rejects(
        () => store.putBlob(content, wrongHash),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "CORRUPT_STORE",
      );

      // Valid putBlob + tamper detection on getBlob
      const hash = await store.putBlob(content);
      assert.equal(await store.hasBlobAsync(hash), true);
      const blobFile = path.join(store.objectsDir, hash.slice(0, 2), `${hash}.gz`);
      const tamperedGz = await gzipAsync(Buffer.from("tampered payload"));
      await writeFile(blobFile, tamperedGz);

      await assert.rejects(
        () => store.getBlob(hash),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "CORRUPT_STORE",
      );

      // Gzip decompression bomb blocked by maxOutputLength
      const bigZeroes = Buffer.alloc(1024 * 1024, 0x41);
      const bombHash = createHash("sha256").update(bigZeroes).digest("hex");
      await store.putBlob(bigZeroes, bombHash);
      await assert.rejects(
        () => store.getBlob(bombHash, 64 * 1024),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "CORRUPT_STORE",
      );
    } finally {
      await sb.cleanup();
    }
  });

  it("enforces 0o700 directory and 0o600 file permissions on storage artifacts (C-07)", async () => {
    if (process.platform === "win32") return;
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "secret.txt"), "private-data\n");
      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const cap = await engine.capture({ label: "priv", trigger: "manual" });
      assert.equal(cap.created, true);

      const indexMode = (await stat(path.join(engine.storageDir, "index.json"))).mode & 0o777;
      const manifestMode =
        (await stat(path.join(engine.storageDir, "snapshots", `${cap.snapshot!.id}.json`))).mode &
        0o777;
      const snapshotsDirMode = (await stat(path.join(engine.storageDir, "snapshots"))).mode & 0o777;

      assert.equal(indexMode, 0o600);
      assert.equal(manifestMode, 0o600);
      assert.equal(snapshotsDirMode, 0o700);

      const customFile = path.join(sb.storage, "atomic-test.txt");
      await atomicWriteFile(customFile, "hello");
      assert.equal((await stat(customFile)).mode & 0o777, 0o600);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Core Hardening: Restore Safety, Collisions, Hardlinks & Prototype Keys", () => {
  it("breaks hardlinks safely without modifying external files and handles read-only targets (C-06)", async () => {
    if (process.platform === "win32") return;
    const sb = await createSandbox();
    try {
      const targetFile = path.join(sb.workspace, "doc.txt");
      const outsideFile = path.join(sb.root, "external-hardlink.txt");
      await writeFile(targetFile, "v1-content\n");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "v1", trigger: "manual" });

      // Replace workspace file with a hardlink to an external file & mark read-only
      await writeFile(outsideFile, "external-precious\n");
      await rm(targetFile);
      await link(outsideFile, targetFile);
      await chmod(targetFile, 0o444);

      await engine.restore(s1.snapshot!.id);

      assert.equal(await readFile(targetFile, "utf8"), "v1-content\n");
      assert.equal(
        await readFile(outsideFile, "utf8"),
        "external-precious\n",
        "External hardlinked file must NOT be overwritten on restore",
      );
      assert.equal((await lstat(outsideFile)).nlink, 1);
    } finally {
      await sb.cleanup();
    }
  });

  it("handles file<->directory collisions, empty-dir collisions, and case-only renames cleanly (C-04)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "swap-a"), "i-am-a-file\n");
      await mkdir(path.join(sb.workspace, "swap-b"), { recursive: true });
      await writeFile(path.join(sb.workspace, "swap-b", "inner.txt"), "inside-dir\n");
      await writeFile(path.join(sb.workspace, "empty-col"), "file-before-empty-dir\n");
      await writeFile(path.join(sb.workspace, "README.md"), "uppercase-readme\n");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "s1", trigger: "manual" });

      // Swap file <-> directory, empty-dir collision, and case-only rename
      await rm(path.join(sb.workspace, "swap-a"));
      await mkdir(path.join(sb.workspace, "swap-a"), { recursive: true });
      await writeFile(path.join(sb.workspace, "swap-a", "child.txt"), "now-dir\n");

      await rm(path.join(sb.workspace, "swap-b"), { recursive: true });
      await writeFile(path.join(sb.workspace, "swap-b"), "now-file\n");

      await rm(path.join(sb.workspace, "empty-col"));
      await mkdir(path.join(sb.workspace, "empty-col"), { recursive: true });

      await rm(path.join(sb.workspace, "README.md"));
      await writeFile(path.join(sb.workspace, "readme.md"), "lowercase-readme\n");

      await engine.restore(s1.snapshot!.id);

      assert.equal(await readFile(path.join(sb.workspace, "swap-a"), "utf8"), "i-am-a-file\n");
      assert.equal(
        await readFile(path.join(sb.workspace, "swap-b", "inner.txt"), "utf8"),
        "inside-dir\n",
      );
      assert.equal(
        await readFile(path.join(sb.workspace, "empty-col"), "utf8"),
        "file-before-empty-dir\n",
      );
      assert.equal(
        await readFile(path.join(sb.workspace, "README.md"), "utf8"),
        "uppercase-readme\n",
      );
    } finally {
      await sb.cleanup();
    }
  });

  it("supports legitimate ..* filenames and prototype-key filenames (constructor, toString, __proto__) (C-10, C-17)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "..env"), "DOTDOT=1\n");
      await writeFile(path.join(sb.workspace, "...notes.md"), "notes\n");
      await writeFile(path.join(sb.workspace, "constructor"), "ctor-v1\n");
      await writeFile(path.join(sb.workspace, "toString"), "tostr-v1\n");
      await writeFile(path.join(sb.workspace, "__proto__"), "proto-v1\n");

      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "special-names", trigger: "manual" });
      assert.equal(s1.created, true);
      assert.equal(s1.snapshot?.fileCount, 5);

      // Remove original prototype-key files and add a new `valueOf` file
      await rm(path.join(sb.workspace, "constructor"));
      await writeFile(path.join(sb.workspace, "toString"), "tostr-v2\n");
      await writeFile(path.join(sb.workspace, "__proto__"), "proto-v2\n");
      await writeFile(path.join(sb.workspace, "valueOf"), "extra\n");

      const diff = await engine.diffAgainstLive(s1.snapshot!.id);
      assert.equal(diff.counts.deleted, 1);
      assert.equal(diff.counts.modified, 2);
      assert.equal(diff.counts.added, 1);

      await engine.restore(s1.snapshot!.id);
      assert.equal(await readFile(path.join(sb.workspace, "..env"), "utf8"), "DOTDOT=1\n");
      assert.equal(await readFile(path.join(sb.workspace, "constructor"), "utf8"), "ctor-v1\n");
      assert.equal(await readFile(path.join(sb.workspace, "toString"), "utf8"), "tostr-v1\n");
      assert.equal(await readFile(path.join(sb.workspace, "__proto__"), "utf8"), "proto-v1\n");
      assert.equal(existsSync(path.join(sb.workspace, "valueOf")), false);
    } finally {
      await sb.cleanup();
    }
  });

  it("aborts restore before modifying workspace when a blob is corrupted and masks SUID bits (C-03, C-06)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "a.txt"), "a-v1\n");
      await writeFile(path.join(sb.workspace, "b.txt"), "b-v1\n");
      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      const s1 = await engine.capture({ label: "v1", trigger: "manual" });

      // Corrupt blob for b.txt
      const manifestPath = path.join(engine.storageDir, "snapshots", `${s1.snapshot!.id}.json`);
      const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
        files: Record<string, { hash: string; mode: number }>;
      };
      const bHash = manifest.files["b.txt"]!.hash;
      const bBlobPath = path.join(engine.storageDir, "objects", bHash.slice(0, 2), `${bHash}.gz`);
      const originalBlob = await readFile(bBlobPath);
      await writeFile(bBlobPath, await gzipAsync(Buffer.from("CORRUPTED")));

      await writeFile(path.join(sb.workspace, "a.txt"), "a-live\n");
      await writeFile(path.join(sb.workspace, "b.txt"), "b-live\n");

      await assert.rejects(
        () => engine.restore(s1.snapshot!.id),
        (err: unknown) =>
          err instanceof SnapshotEngineError &&
          err.code === "CORRUPT_STORE" &&
          /Restauración abortada/.test(err.message),
      );
      assert.equal(await readFile(path.join(sb.workspace, "a.txt"), "utf8"), "a-live\n");
      assert.equal(await readFile(path.join(sb.workspace, "b.txt"), "utf8"), "b-live\n");

      // Restore original blob and tamper manifest with SUID mode 0o4755 -> must be masked to 0o755
      await writeFile(bBlobPath, originalBlob);
      if (process.platform !== "win32") {
        manifest.files["a.txt"]!.mode = 0o4755;
        await writeFile(manifestPath, JSON.stringify(manifest));
        await engine.restore(s1.snapshot!.id);
        const mode = (await stat(path.join(sb.workspace, "a.txt"))).mode & 0o7777;
        assert.equal(mode, 0o755);
      }
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Core Hardening: Lock, Corruption Protection, Post-Rewind & Metadata APIs", () => {
  it("keeps live locks alive via heartbeat, verifies token on unlock, and avoids busy-loop timeout hangs (C-05)", async () => {
    const sb = await createSandbox();
    try {
      const lockPath = path.join(sb.storage, "hb.lock");
      let active = 0;
      let maxActive = 0;

      // Task 1 runs 650ms with staleMs=300ms and heartbeatMs=80ms -> must NOT be stolen by Task 2
      const t1 = withFileLock(
        lockPath,
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 650));
          active--;
          return "t1";
        },
        { staleMs: 300, heartbeatMs: 80, timeoutMs: 3000 },
      );

      await new Promise((r) => setTimeout(r, 100));

      const t2 = withFileLock(
        lockPath,
        async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((r) => setTimeout(r, 50));
          active--;
          return "t2";
        },
        { staleMs: 300, heartbeatMs: 80, timeoutMs: 3000 },
      );

      const results = await Promise.all([t1, t2]);
      assert.deepEqual(results, ["t1", "t2"]);
      assert.equal(maxActive, 1, "Heartbeat must prevent live lock from being stolen");

      // Token verification: if lock file is replaced with another token, original holder must not unlink it
      const tokenLockPath = path.join(sb.storage, "token.lock");
      await withFileLock(tokenLockPath, async () => {
        await writeFile(
          tokenLockPath,
          JSON.stringify({
            pid: process.pid,
            token: "different-owner-token",
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }),
        );
      });
      assert.equal(existsSync(tokenLockPath), true, "Holder must not remove a lock with another token");
      await rm(tokenLockPath, { force: true });

      // Timeout enforcement on unremovable lock (stale directory at lockPath must NOT infinite-loop)
      const dirLockPath = path.join(sb.storage, "unremovable.lock");
      await mkdir(dirLockPath, { recursive: true });
      await writeFile(path.join(dirLockPath, "nested"), "x");
      await assert.rejects(
        () => withFileLock(dirLockPath, async () => "never", { timeoutMs: 180, staleMs: 50 }),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "LOCK_TIMEOUT",
      );
    } finally {
      await sb.cleanup();
    }
  });

  it("refuses to silently wipe corrupt index.json or config.json (C-09, C-23)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "app.ts"), "export const v = 1;\n");
      const engine = new SnapshotEngine({ workspaceDir: sb.workspace, storageRoot: sb.storage });
      await engine.capture({ label: "init", trigger: "manual" });

      // Corrupt index.json -> must throw CORRUPT_STORE, NOT overwrite with empty history
      const indexPath = path.join(engine.storageDir, "index.json");
      await writeFile(indexPath, "{not valid json");
      await assert.rejects(
        () => engine.capture({ label: "next", trigger: "manual" }),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "CORRUPT_STORE",
      );
      assert.equal(await readFile(indexPath, "utf8"), "{not valid json");

      // Corrupt config.json -> must throw CORRUPT_STORE
      const configPath = path.join(engine.storageDir, "config.json");
      await writeFile(configPath, "[1, 2, 3]");
      await assert.rejects(
        () => engine.getConfig(),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "CORRUPT_STORE",
      );

      // sanitizeConfig handles null/invalid input and caps ignore array
      const sanitizedNull = sanitizeConfig(null as never);
      assert.equal(sanitizedNull.maxSnapshots, DEFAULT_CONFIG.maxSnapshots);
      const bigIgnore = Array.from({ length: 150 }, (_, i) => `pat-${i}`);
      bigIgnore.unshift("x".repeat(300));
      const sanitizedCapped = sanitizeConfig({ ignore: bigIgnore });
      assert.equal(sanitizedCapped.ignore.length, MAX_IGNORE_PATTERNS);
      assert.equal(sanitizedCapped.ignore.every((p) => p.length <= 256), true);
    } finally {
      await sb.cleanup();
    }
  });

  it("deduplicates post-rewind captures, enforces captureBeforePrompt, resolves refs, and sweeps orphans (C-18, C-22)", async () => {
    const sb = await createSandbox();
    try {
      await writeFile(path.join(sb.workspace, "a.txt"), "v1\n");
      const engine = new SnapshotEngine({
        workspaceDir: sb.workspace,
        storageRoot: sb.storage,
        initialConfig: { captureBeforePrompt: false },
      });

      // captureBeforePrompt=false must disable auto-prompt inside engine.capture()
      const skippedPrompt = await engine.capture({
        label: "prompt",
        trigger: "auto-prompt",
      });
      assert.equal(skippedPrompt.created, false);
      assert.equal(skippedPrompt.skippedReason, "disabled");

      const s1 = await engine.capture({ label: "v1", trigger: "manual" });
      await writeFile(path.join(sb.workspace, "a.txt"), "v2\n");
      const s2 = await engine.capture({ label: "v2", trigger: "manual" });
      assert.ok(s1.snapshot && s2.snapshot);

      // Rewind to #1 -> activeSnapshotId is now #1 while latest is #2
      await engine.restore(s1.snapshot.id);

      // Immediate auto-tool capture without edits must detect unchanged vs active #1
      const dupAfterRewind = await engine.capture({
        label: "after-rewind",
        trigger: "auto-tool",
      });
      assert.equal(dupAfterRewind.created, false);
      assert.equal(dupAfterRewind.skippedReason, "unchanged");
      assert.equal(dupAfterRewind.snapshot?.id, s1.snapshot.id);

      // Fast metadata APIs
      const page = await engine.listSnapshots({ limit: 1, offset: 0 });
      assert.equal(page.total, 2);
      assert.equal(page.snapshots.length, 1);
      assert.equal(page.snapshots[0]?.seq, 2);
      assert.equal(page.activeSnapshotId, s1.snapshot.id);

      const meta = await engine.getMetadataStatus();
      assert.equal(meta.snapshots.length, 2);
      assert.equal(meta.activeSnapshotId, s1.snapshot.id);

      // resolveSnapshotRef: #seq, exact ID, unambiguous prefix, ambiguous prefix, not found
      assert.equal((await engine.resolveSnapshotRef("#1")).id, s1.snapshot.id);
      assert.equal((await engine.resolveSnapshotRef(s2.snapshot.id)).seq, 2);
      assert.equal((await engine.resolveSnapshotRef("snap_0002")).id, s2.snapshot.id);
      await assert.rejects(
        () => engine.resolveSnapshotRef("snap_"),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "AMBIGUOUS_REF",
      );
      await assert.rejects(
        () => engine.resolveSnapshotRef("#999"),
        (err: unknown) => err instanceof SnapshotEngineError && err.code === "NOT_FOUND",
      );

      // clearAll sweeps orphaned manifest & temp files too
      const orphanJson = path.join(engine.storageDir, "snapshots", "orphan.json");
      const orphanTmp = path.join(engine.storageDir, "snapshots", "orphan.tmp");
      await writeFile(orphanJson, "{}");
      await writeFile(orphanTmp, "tmp");
      await engine.clearAll();
      assert.equal(existsSync(orphanJson), false);
      assert.equal(existsSync(orphanTmp), false);
    } finally {
      await sb.cleanup();
    }
  });

  it("aborts GC safely without deleting blobs when any live snapshot manifest is corrupt/unreadable", async () => {
    const sb = await createSandbox();
    try {
      const engine = new SnapshotEngine({
        workspaceDir: sb.workspace,
        storageRoot: sb.storage,
        initialConfig: { maxSnapshots: 3 },
      });

      await writeFile(path.join(sb.workspace, "keep.txt"), "unique-v1\n");
      const s1 = await engine.capture({ label: "v1", trigger: "manual" });
      await writeFile(path.join(sb.workspace, "keep.txt"), "unique-v2\n");
      const s2 = await engine.capture({ label: "v2", trigger: "manual" });
      await writeFile(path.join(sb.workspace, "keep.txt"), "unique-v3\n");
      const s3 = await engine.capture({ label: "v3", trigger: "manual" });
      assert.ok(s1.snapshot && s2.snapshot && s3.snapshot);

      const s2ManifestPath = path.join(engine.storageDir, "snapshots", `${s2.snapshot.id}.json`);
      const s2Manifest = JSON.parse(await readFile(s2ManifestPath, "utf8")) as {
        files: Record<string, { hash: string }>;
      };
      const s2Hash = s2Manifest.files["keep.txt"]!.hash;
      const s2BlobPath = path.join(engine.storageDir, "objects", s2Hash.slice(0, 2), `${s2Hash}.gz`);
      assert.equal(existsSync(s2BlobPath), true);

      // Corrupt live snapshot #2 manifest, then trigger deleteSnapshot(#3) which invokes full GC
      await writeFile(s2ManifestPath, "{corrupt-manifest");
      await engine.deleteSnapshot(s3.snapshot.id);

      // Fail-safe GC must preserve s2's blob instead of deleting it
      assert.equal(
        existsSync(s2BlobPath),
        true,
        "GC must abort blob deletion when a remaining live snapshot manifest is unreadable",
      );

      // Also verify retention-eviction targeted GC aborts safely when a remaining manifest is unreadable
      await writeFile(path.join(sb.workspace, "keep.txt"), "unique-v4\n");
      await engine.capture({ label: "v4", trigger: "manual" });
      await writeFile(path.join(sb.workspace, "keep.txt"), "unique-v5\n");
      await engine.capture({ label: "v5", trigger: "manual" });
      assert.equal(existsSync(s2BlobPath), true);
    } finally {
      await sb.cleanup();
    }
  });
});

describe("Core Hardening: Diff, Tools & Format", () => {
  it("handles one-sided large diffs, minified line truncation, mode-only skip, missing buffer, and CRLF-only diffs (C-14, C-23)", async () => {
    const baseEntry = { path: "big.txt", hash: "a".repeat(64), size: 10, mode: 0o644 };
    const afterEntry = { path: "big.txt", hash: "b".repeat(64), size: 500_000, mode: 0o644 };

    // 1. One-sided 40,000-line insertion must not enter LCS DP or spike memory
    const bigText = Array.from({ length: 40_000 }, (_, i) => `inserted-line-${i}`).join("\n");
    const t0 = performance.now();
    const bigDiff = await buildDetailedDiff(
      { "big.txt": baseEntry },
      { "big.txt": afterEntry },
      async () => Buffer.from(""),
      async () => Buffer.from(bigText),
    );
    assert.ok(performance.now() - t0 < 500);
    assert.match(bigDiff[0]?.preview ?? "", /\+ inserted-line-0/);
    assert.match(bigDiff[0]?.preview ?? "", /lineas mas/);

    // 2. Minified single-line file gets line-truncated
    const minifiedDiff = await buildDetailedDiff(
      { "min.js": { path: "min.js", hash: "a".repeat(64), size: 1000, mode: 0o644 } },
      { "min.js": { path: "min.js", hash: "b".repeat(64), size: 1000, mode: 0o644 } },
      async () => Buffer.from("x".repeat(5_000)),
      async () => Buffer.from("y".repeat(5_000)),
    );
    assert.ok((minifiedDiff[0]?.preview.length ?? 0) < 1_000);

    // 3. Mode-only diff must NOT read blobs
    let readCalls = 0;
    const modeDiff = await buildDetailedDiff(
      { "sh.sh": { path: "sh.sh", hash: "c".repeat(64), size: 20, mode: 0o644 } },
      { "sh.sh": { path: "sh.sh", hash: "c".repeat(64), size: 20, mode: 0o755 } },
      async () => {
        readCalls++;
        return Buffer.from("x");
      },
      async () => {
        readCalls++;
        return Buffer.from("x");
      },
    );
    assert.equal(readCalls, 0);
    assert.match(modeDiff[0]?.preview ?? "", /permisos: 0644 -> 0755/);

    // 4. Missing buffer returns unavailable message (not binary)
    const missingDiff = await buildDetailedDiff(
      { "m.txt": baseEntry },
      { "m.txt": { ...afterEntry, size: 20 } },
      async () => null,
      async () => Buffer.from("live"),
    );
    assert.equal(missingDiff[0]?.preview, "(contenido no disponible)");

    // 5. CRLF-only change returns CRLF hint
    const crlfDiff = await buildDetailedDiff(
      { "e.txt": baseEntry },
      { "e.txt": { ...afterEntry, size: 20 } },
      async () => Buffer.from("a\nb\n"),
      async () => Buffer.from("a\r\nb\r\n"),
    );
    assert.match(crlfDiff[0]?.preview ?? "", /línea CRLF\/LF/);

    // 6. compareFileTrees handles null-prototype & plain objects cleanly
    const counts = compareFileTrees(
      { a: { path: "a", hash: "1".repeat(64), size: 1, mode: 0o644 } },
      { b: { path: "b", hash: "2".repeat(64), size: 1, mode: 0o644 } },
    );
    assert.equal(counts.added, 1);
    assert.equal(counts.deleted, 1);
  });

  it("sanitizes terminal escapes, redacts secrets, classifies CamelCase/delimited tools, and guards formatters (C-20, C-23)", () => {
    // sanitizeTerminalText
    const dirty = "\x1b[31mred\x1b[0m\x1b]0;evil-title\x07\x1bPignored\x1b\\line1\r\nline2\t\x00\x07ok\rline3";
    assert.equal(sanitizeTerminalText(dirty), "redline1\nline2\tok\nline3");

    // redactSensitiveText
    const fakeJwtHeader = ["eyJ", "hbGciOiJIUzI1NiJ9"].join("");
    const fakeOpenAiKey = ["sk", "proj", "1234567890abcdef"].join("-");
    const fakeGhToken = ["ghp", "1234567890abcdef123456"].join("_");
    const fakeAwsKey = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
    const fakeGoogleKey = ["AI", "za", "SyD-1234567890abcdefghij"].join("");
    const secretText =
      `curl -H 'Authorization: Bearer ${fakeJwtHeader}.payload' https://admin:s3cr3t@api.example.com API_KEY=${fakeOpenAiKey} token=${fakeGhToken} ${fakeAwsKey}`;
    const redacted = redactSensitiveText(secretText);
    assert.equal(redacted.includes(fakeJwtHeader), false);
    assert.equal(redacted.includes("s3cr3t"), false);
    assert.equal(redacted.includes(fakeOpenAiKey), false);
    assert.equal(redacted.includes(fakeGhToken), false);
    assert.equal(redacted.includes(fakeAwsKey), false);

    // summarizeToolTarget & extractPromptPreview sanitize + redact
    const targetLabel = summarizeToolTarget(
      "bash",
      { command: "\x1b[31mPASSWORD=hunter2 curl https://u:p@host" },
      "/tmp",
    );
    assert.equal(targetLabel.includes("\x1b"), false);
    assert.equal(targetLabel.includes("hunter2"), false);
    assert.equal(targetLabel.includes(":p@"), false);

    const promptLabel = extractPromptPreview(`\x1b[2Juse ${fakeGoogleKey} key`);
    assert.equal(promptLabel.includes("\x1b"), false);
    assert.equal(promptLabel.includes(fakeGoogleKey), false);

    // isMutatingTool improvements
    assert.equal(isMutatingTool("multiReplaceFileContent"), true);
    assert.equal(isMutatingTool("strReplaceEditor"), true);
    assert.equal(isMutatingTool("fileEdit"), true);
    assert.equal(isMutatingTool("saveFile"), true);
    assert.equal(isMutatingTool("updateFile"), true);
    assert.equal(isMutatingTool("mcp:fs/write"), true);
    assert.equal(isMutatingTool("mcp__timer_travel__restore"), false);
    assert.equal(isMutatingTool("mcp__timer-travel__restore"), false);
    assert.equal(isMutatingTool("running_status"), false);
    assert.equal(isMutatingTool("formatted_read"), false);

    // format guards
    assert.equal(formatBytes(Number.NaN), "0 B");
    assert.equal(formatBytes(-50), "0 B");
    assert.equal(formatBytes(Number.POSITIVE_INFINITY), "0 B");
    assert.equal(formatRelativeTime(Number.NaN), "desconocido");
    assert.equal(formatClockTime(Number.NaN), "--:--:--");
  });
});
