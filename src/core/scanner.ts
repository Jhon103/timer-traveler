import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { FileEntry, TimerTravelConfig } from "./types.js";

export const DEFAULT_IGNORE_NAMES = new Set<string>([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  "target",
  "dist",
  "build",
  "out",
  "coverage",
  ".timer-travel",
  ".DS_Store",
  "Thumbs.db",
]);

const SAFE_ENV_TEMPLATE_PATTERN = /^\.env\.(example|sample|template|dist|defaults?)$/i;

const SENSITIVE_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /^\.(npmrc|pypirc|netrc|pgpass|dockercfg)$/i,
  /^(credentials|secrets?)(\.[^.]+)?\.(json|ya?ml|toml|ini|txt)$/i,
  /^service[-_]?account.*\.json$/i,
];

/** Returns true if a file path looks like a local secret, private key, or credential file. */
export function isSensitiveFile(relPosix: string): boolean {
  const base = path.posix.basename(relPosix);
  if (SAFE_ENV_TEMPLATE_PATTERN.test(base)) {
    return false;
  }
  return SENSITIVE_BASENAME_PATTERNS.some((pattern) => pattern.test(base));
}

interface IgnoreRule {
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly regex: RegExp;
  readonly baseDir: string;
}

function escapeRegexChar(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function globToRegexSource(pattern: string): string {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
}

function compileIgnorePattern(rawLine: string, baseDir: string): IgnoreRule | null {
  let line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1).trim();
    if (!line) return null;
  }

  let directoryOnly = false;
  if (line.endsWith("/")) {
    directoryOnly = true;
    line = line.replace(/\/+$/, "");
    if (!line) return null;
  }

  const rooted = line.startsWith("/");
  if (rooted) {
    line = line.slice(1);
  }

  const hasSlash = line.includes("/");
  const globSrc = globToRegexSource(line);
  const regexStr =
    rooted || hasSlash
      ? `^${globSrc}(?:/.*)?$`
      : `(?:^|/)${globSrc}(?:/.*)?$`;

  return {
    negated,
    directoryOnly,
    regex: new RegExp(regexStr),
    baseDir,
  };
}

function parseIgnoreFile(content: string, baseDir: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of content.split(/\r?\n/)) {
    const rule = compileIgnorePattern(line, baseDir);
    if (rule) rules.push(rule);
  }
  return rules;
}

function matchesIgnoreRules(
  relPosix: string,
  isDir: boolean,
  rules: readonly IgnoreRule[],
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDir) {
      const candidate =
        rule.baseDir && relPosix.startsWith(rule.baseDir + "/")
          ? relPosix.slice(rule.baseDir.length + 1)
          : rule.baseDir
            ? null
            : relPosix;
      if (candidate === null) continue;
      if (candidate.includes("/") && rule.regex.test(candidate)) {
        ignored = !rule.negated;
      }
      continue;
    }

    const candidate =
      rule.baseDir && relPosix.startsWith(rule.baseDir + "/")
        ? relPosix.slice(rule.baseDir.length + 1)
        : rule.baseDir
          ? null
          : relPosix;
    if (candidate === null) continue;

    if (rule.regex.test(candidate)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

export function normalizeFileMode(rawMode: number): number {
  if (process.platform === "win32") {
    return 0o644;
  }
  return rawMode & 0o777;
}

export interface ScannedWorkspace {
  readonly files: Readonly<Record<string, FileEntry>>;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skippedLargeFiles: number;
  readonly skippedSensitiveFiles: number;
  readonly cacheHits: number;
  readonly treeHash: string;
}

export function computeTreeHash(files: Readonly<Record<string, FileEntry>>): string {
  const hash = createHash("sha256");
  const sortedPaths = Object.keys(files).sort();
  for (const relPath of sortedPaths) {
    const entry = files[relPath]!;
    hash.update(`${relPath}\0${entry.hash}\0${entry.mode}\n`);
  }
  return hash.digest("hex");
}

export interface ScanOptions {
  /** Previous file entries used to skip re-reading unchanged files via size + mtimeMs + mode */
  readonly statCache?: Readonly<Record<string, FileEntry>>;
  /** Optional predicate to verify a cached hash is still backed by a blob before trusting it */
  readonly canReuseCachedHash?: (hash: string) => boolean;
}

export async function scanWorkspace(
  workspaceDir: string,
  config: TimerTravelConfig,
  options?: ScanOptions,
): Promise<ScannedWorkspace> {
  const maxBytes = Math.floor(config.maxFileSizeMB * 1024 * 1024);
  const customRules: IgnoreRule[] = [];
  for (const pattern of config.ignore) {
    const compiled = compileIgnorePattern(pattern, "");
    if (compiled) customRules.push(compiled);
  }

  const statCache = options?.statCache;
  const canReuse = options?.canReuseCachedHash;
  const files: Record<string, FileEntry> = {};
  let totalBytes = 0;
  let skippedLargeFiles = 0;
  let skippedSensitiveFiles = 0;
  let cacheHits = 0;

  async function walk(
    absDir: string,
    relDirPosix: string,
    parentRules: readonly IgnoreRule[],
  ): Promise<void> {
    let activeRules = parentRules;

    if (config.respectGitignore) {
      const gitignorePath = path.join(absDir, ".gitignore");
      if (existsSync(gitignorePath)) {
        try {
          const text = await readFile(gitignorePath, "utf8");
          const localRules = parseIgnoreFile(text, relDirPosix);
          if (localRules.length > 0) {
            activeRules = [...parentRules, ...localRules];
          }
        } catch {
          // Ignore unreadable .gitignore
        }
      }
    }

    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of entries) {
      const name = dirent.name;
      if (DEFAULT_IGNORE_NAMES.has(name)) continue;

      const relPosix = relDirPosix ? `${relDirPosix}/${name}` : name;
      const absPath = path.join(absDir, name);

      // Avoid following symlinks to prevent loops or escaping the workspace
      if (dirent.isSymbolicLink()) continue;

      const isDir = dirent.isDirectory();
      if (matchesIgnoreRules(relPosix, isDir, activeRules)) continue;

      if (isDir) {
        await walk(absPath, relPosix, activeRules);
        continue;
      }

      if (!dirent.isFile()) continue;

      if (config.excludeSensitiveFiles && isSensitiveFile(relPosix)) {
        skippedSensitiveFiles++;
        continue;
      }

      let fileStat;
      try {
        fileStat = await lstat(absPath);
      } catch {
        continue;
      }
      if (!fileStat.isFile()) continue;

      if (fileStat.size > maxBytes) {
        skippedLargeFiles++;
        continue;
      }

      const mode = normalizeFileMode(fileStat.mode);
      const mtimeMs = Math.trunc(fileStat.mtimeMs);
      const cached = statCache?.[relPosix];

      if (
        cached &&
        cached.size === fileStat.size &&
        cached.mode === mode &&
        cached.mtimeMs !== undefined &&
        cached.mtimeMs === mtimeMs &&
        (!canReuse || canReuse(cached.hash))
      ) {
        files[relPosix] = cached;
        totalBytes += cached.size;
        cacheHits++;
        continue;
      }

      let content: Buffer;
      try {
        content = await readFile(absPath);
      } catch {
        continue;
      }

      const fileHash = createHash("sha256").update(content).digest("hex");
      const entry: FileEntry = {
        path: relPosix,
        hash: fileHash,
        size: content.length,
        mode,
        mtimeMs,
      };
      files[relPosix] = entry;
      totalBytes += content.length;
    }
  }

  await walk(workspaceDir, "", customRules);

  return {
    files,
    fileCount: Object.keys(files).length,
    totalBytes,
    skippedLargeFiles,
    skippedSensitiveFiles,
    cacheHits,
    treeHash: computeTreeHash(files),
  };
}
