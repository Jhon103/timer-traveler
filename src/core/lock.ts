import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { SnapshotEngineError } from "./errors.js";

interface LockPayload {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface FileLockOptions {
  /** Max time to wait to acquire the lock in milliseconds (default 15000) */
  readonly timeoutMs?: number;
  /** Consider a lock stale if lease is older than this duration in milliseconds (default 30000) */
  readonly staleMs?: number;
  /** Heartbeat renewal interval in milliseconds (defaults to staleMs / 3, clamped to 250..5000ms) */
  readonly heartbeatMs?: number;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists but belongs to another user
    return code === "EPERM";
  }
}

async function readLockPayload(lockPath: string): Promise<Partial<LockPayload> | null> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Partial<LockPayload>;
    }
    return null;
  } catch {
    return null;
  }
}

async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
  let info;
  try {
    info = await lstat(lockPath);
  } catch {
    // If lock already vanished or cannot be stat'd, do not attempt stale unlink
    return false;
  }
  // Never treat directories or symlinks as reclaimable lockfiles
  if (!info.isFile()) {
    return false;
  }

  const parsed = await readLockPayload(lockPath);
  if (parsed) {
    if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
      return true;
    }
    const lastHeartbeat =
      typeof parsed.updatedAt === "number"
        ? parsed.updatedAt
        : typeof parsed.createdAt === "number"
          ? parsed.createdAt
          : undefined;
    if (lastHeartbeat !== undefined && Date.now() - lastHeartbeat > staleMs) {
      return true;
    }
    if (typeof parsed.pid === "number" || lastHeartbeat !== undefined) {
      return false;
    }
  }

  // Fallback to file mtime if JSON is empty/partial/corrupt
  return Date.now() - info.mtimeMs > staleMs;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically breaks a verified stale lock using a short-lived reclaim guard so
 * two concurrent waiters cannot delete a third waiter's newly acquired lock.
 */
async function tryReclaimStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimStaleMs = Math.min(5_000, Math.max(500, staleMs));

  let reclaimAcquired = false;
  try {
    const handle = await open(reclaimPath, "wx", 0o600);
    await handle.close();
    reclaimAcquired = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      try {
        const info = await stat(reclaimPath);
        if (Date.now() - info.mtimeMs > reclaimStaleMs) {
          await rm(reclaimPath, { force: true }).catch(() => {});
        }
      } catch {
        // Reclaim file already removed
      }
    }
    return false;
  }

  try {
    // Re-verify staleness now that we exclusively hold the reclaim guard
    if (!(await isLockStale(lockPath, staleMs))) {
      return false;
    }
    const staleMovedPath = `${lockPath}.stale.${randomUUID()}`;
    try {
      await rename(lockPath, staleMovedPath);
      await rm(staleMovedPath, { force: true }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  } finally {
    if (reclaimAcquired) {
      await rm(reclaimPath, { force: true }).catch(() => {});
    }
  }
}

async function releaseOwnedLock(lockPath: string, token: string): Promise<void> {
  const current = await readLockPayload(lockPath);
  if (current && current.token === token) {
    await rm(lockPath, { force: true }).catch(() => {});
  }
}

export async function withFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const staleMs = options?.staleMs ?? 30_000;
  const heartbeatMs =
    options?.heartbeatMs ?? Math.max(250, Math.min(5_000, Math.floor(staleMs / 3)));
  const deadline = Date.now() + timeoutMs;

  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const token = randomUUID();
  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    const now = Date.now();
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        const payload: LockPayload = {
          pid: process.pid,
          token,
          createdAt: now,
          updatedAt: now,
        };
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => {});
        // Clean up the 0-byte/partial lock file we exclusively created
        await rm(lockPath, { force: true }).catch(() => {});
        throw writeErr;
      }
      await handle.close();
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }

      if (await isLockStale(lockPath, staleMs)) {
        const reclaimed = await tryReclaimStaleLock(lockPath, staleMs);
        if (reclaimed) {
          // Immediately attempt re-acquisition, but still enforce deadline if repeated races occur
          if (Date.now() < deadline) {
            continue;
          }
        }
      }

      if (Date.now() >= deadline) {
        throw new SnapshotEngineError(
          "LOCK_TIMEOUT",
          `Tiempo de espera agotado intentando adquirir el bloqueo de almacenamiento (${lockPath}).`,
        );
      }

      attempt++;
      const delay = Math.min(120, 15 + attempt * 8 + Math.floor(Math.random() * 15));
      await sleep(delay);
    }
  }

  let released = false;
  let pendingHeartbeat: Promise<void> = Promise.resolve();
  const createdAt = Date.now();

  const renewLease = async (): Promise<void> => {
    if (released) return;
    // Open the existing lockfile directly (O_NOFOLLOW) and verify ownership on the open fd
    // so a delayed heartbeat can never overwrite a lock reclaimed by another process via rename().
    const openFlags = constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(lockPath, openFlags);
      const raw = await handle.readFile("utf8");
      const current = JSON.parse(raw) as Partial<LockPayload> | null;
      if (released || !current || typeof current !== "object" || current.token !== token) {
        return;
      }
      const payload: LockPayload = {
        pid: process.pid,
        token,
        createdAt,
        updatedAt: Date.now(),
      };
      const buf = Buffer.from(JSON.stringify(payload), "utf8");
      await handle.write(buf, 0, buf.length, 0);
      await handle.truncate(buf.length);
    } catch {
      // Lock was released, replaced, or temporarily unavailable
    } finally {
      if (handle) {
        await handle.close().catch(() => {});
      }
    }
  };

  const heartbeatTimer = setInterval(() => {
    if (released) return;
    pendingHeartbeat = pendingHeartbeat.then(() => renewLease()).catch(() => {});
  }, heartbeatMs);
  heartbeatTimer.unref();

  try {
    return await task();
  } finally {
    released = true;
    clearInterval(heartbeatTimer);
    await pendingHeartbeat.catch(() => {});
    await releaseOwnedLock(lockPath, token);
  }
}
