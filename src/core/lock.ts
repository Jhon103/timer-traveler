import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

interface LockPayload {
  readonly pid: number;
  readonly createdAt: number;
}

export interface FileLockOptions {
  /** Max time to wait to acquire the lock in milliseconds (default 15000) */
  readonly timeoutMs?: number;
  /** Consider a lock stale if older than this duration in milliseconds (default 30000) */
  readonly staleMs?: number;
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

async function isLockStale(lockPath: string, staleMs: number): Promise<boolean> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.createdAt === "number" && Date.now() - parsed.createdAt > staleMs) {
      return true;
    }
    if (typeof parsed.pid === "number" && !isProcessAlive(parsed.pid)) {
      return true;
    }
    return false;
  } catch {
    // Fallback to file mtime if JSON is empty/partial
    try {
      const info = await stat(lockPath);
      return Date.now() - info.mtimeMs > staleMs;
    } catch {
      return true;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withFileLock<T>(
  lockPath: string,
  task: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 15_000;
  const staleMs = options?.staleMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;

  await mkdir(path.dirname(lockPath), { recursive: true });

  let acquired = false;
  let attempt = 0;

  while (!acquired) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        const payload: LockPayload = { pid: process.pid, createdAt: Date.now() };
        await handle.writeFile(JSON.stringify(payload), "utf8");
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") {
        throw err;
      }

      if (await isLockStale(lockPath, staleMs)) {
        await rm(lockPath, { force: true }).catch(() => {});
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Tiempo de espera agotado intentando adquirir el bloqueo de almacenamiento (${lockPath}).`,
        );
      }

      attempt++;
      const delay = Math.min(120, 15 + attempt * 8 + Math.floor(Math.random() * 15));
      await sleep(delay);
    }
  }

  try {
    return await task();
  } finally {
    await rm(lockPath, { force: true }).catch(() => {});
  }
}
