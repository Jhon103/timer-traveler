import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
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

/** VCS/internal directories that are always skipped regardless of ignore rules */
const HARD_IGNORE_NAMES = new Set<string>([".git", ".hg", ".svn", ".timer-travel"]);

const SAFE_ENV_TEMPLATES = new Set<string>([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const SENSITIVE_EXACT_NAMES = new Set<string>([
  ".env",
  ".npmrc",
  ".netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"] as const;

export function isDefaultSensitiveFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(lower)) return true;
  if (lower.startsWith(".env.") && !SAFE_ENV_TEMPLATES.has(lower)) return true;
  return SENSITIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const MAX_SCAN_DEPTH = 128;
const MAX_GITIGNORE_BYTES = 1024 * 1024;
const MAX_IGNORE_LINE_LENGTH = 512;
const MAX_RULES_PER_IGNORE_FILE = 2_000;
const SCAN_FILE_CONCURRENCY = 16;
const READ_CHUNK_BYTES = 64 * 1024;

type SegmentToken =
  | { readonly kind: "star" }
  | { readonly kind: "any" }
  | { readonly kind: "char"; readonly ch: string }
  | {
      readonly kind: "class";
      readonly negated: boolean;
      readonly chars: ReadonlySet<string>;
      readonly ranges: readonly (readonly [number, number])[];
    };

type PatternSegment =
  | { readonly isGlobstar: true }
  | { readonly isGlobstar: false; readonly tokens: readonly SegmentToken[] };

interface IgnoreRule {
  readonly negated: boolean;
  readonly directoryOnly: boolean;
  readonly rootedOrHasSlash: boolean;
  readonly segments: readonly PatternSegment[];
  readonly baseDir: string;
}

function parseCharClass(
  pattern: string,
  startIdx: number,
): { readonly token: SegmentToken; readonly nextIdx: number } | null {
  let i = startIdx + 1;
  if (i >= pattern.length) return null;

  let negated = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negated = true;
    i++;
  }

  const chars = new Set<string>();
  const ranges: Array<readonly [number, number]> = [];
  let first = true;

  while (i < pattern.length) {
    let ch = pattern[i]!;
    if (ch === "]" && !first) {
      return {
        token: { kind: "class", negated, chars, ranges },
        nextIdx: i + 1,
      };
    }
    first = false;

    if (ch === "\\" && i + 1 < pattern.length) {
      i++;
      ch = pattern[i]!;
    }

    // Check for range a-z
    if (i + 2 < pattern.length && pattern[i + 1] === "-" && pattern[i + 2] !== "]") {
      let endIdx = i + 2;
      let endCh = pattern[endIdx]!;
      if (endCh === "\\" && endIdx + 1 < pattern.length) {
        endIdx++;
        endCh = pattern[endIdx]!;
      }
      const lo = ch.charCodeAt(0);
      const hi = endCh.charCodeAt(0);
      if (lo <= hi) {
        ranges.push([lo, hi]);
      } else {
        ranges.push([hi, lo]);
      }
      i = endIdx + 1;
      continue;
    }

    chars.add(ch);
    i++;
  }

  return null;
}

function parseSegmentTokens(segment: string): SegmentToken[] {
  const tokens: SegmentToken[] = [];
  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === "*") {
      // Collapse consecutive '*' into a single star token to prevent redundant work
      if (tokens.length === 0 || tokens[tokens.length - 1]!.kind !== "star") {
        tokens.push({ kind: "star" });
      }
      i++;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "any" });
      i++;
      continue;
    }
    if (ch === "[") {
      const parsed = parseCharClass(segment, i);
      if (parsed) {
        tokens.push(parsed.token);
        i = parsed.nextIdx;
        continue;
      }
      tokens.push({ kind: "char", ch: "[" });
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      tokens.push({ kind: "char", ch: segment[i + 1]! });
      i += 2;
      continue;
    }
    tokens.push({ kind: "char", ch });
    i++;
  }
  return tokens;
}

function tokenMatchesChar(token: SegmentToken, ch: string): boolean {
  if (token.kind === "any") return true;
  if (token.kind === "char") return token.ch === ch;
  if (token.kind === "class") {
    const code = ch.charCodeAt(0);
    let hit = token.chars.has(ch);
    if (!hit) {
      for (const [lo, hi] of token.ranges) {
        if (code >= lo && code <= hi) {
          hit = true;
          break;
        }
      }
    }
    return token.negated ? !hit : hit;
  }
  return false;
}

/**
 * Linear-time non-backtracking wildcard matcher for a single path segment.
 * Worst-case O(|text| * |tokens|); immune to ReDoS.
 */
function matchSegmentTokens(tokens: readonly SegmentToken[], text: string): boolean {
  let ti = 0;
  let si = 0;
  let starTi = -1;
  let starSi = 0;

  while (si < text.length) {
    const token = ti < tokens.length ? tokens[ti] : undefined;
    if (token && token.kind === "star") {
      starTi = ti++;
      starSi = si;
      continue;
    }
    if (token && tokenMatchesChar(token, text[si]!)) {
      ti++;
      si++;
      continue;
    }
    if (starTi !== -1) {
      ti = starTi + 1;
      si = ++starSi;
      continue;
    }
    return false;
  }

  while (ti < tokens.length && tokens[ti]!.kind === "star") {
    ti++;
  }
  return ti === tokens.length;
}

function stripTrailingUnescapedSpaces(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw[end - 1] === " ") {
    let backslashes = 0;
    let j = end - 2;
    while (j >= 0 && raw[j] === "\\") {
      backslashes++;
      j--;
    }
    if (backslashes % 2 === 1) {
      break;
    }
    end--;
  }
  return raw.slice(0, end);
}

function compileIgnorePattern(rawLine: string, baseDir: string): IgnoreRule | null {
  let line = stripTrailingUnescapedSpaces(rawLine.replace(/\r$/, ""));
  if (!line || line.length > MAX_IGNORE_LINE_LENGTH) return null;

  // Unescaped leading '#' is a comment
  if (line.startsWith("#")) return null;

  let negated = false;
  if (line.startsWith("!")) {
    negated = true;
    line = line.slice(1);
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
    if (!line) return null;
  }

  const hasSlash = line.includes("/");
  const rawSegments = line.split("/").filter((s) => s.length > 0);
  if (rawSegments.length === 0) return null;

  const segments: PatternSegment[] = [];
  for (const seg of rawSegments) {
    if (seg === "**") {
      // Collapse consecutive '**' segments into a single globstar
      if (segments.length === 0 || !segments[segments.length - 1]!.isGlobstar) {
        segments.push({ isGlobstar: true });
      }
    } else {
      segments.push({ isGlobstar: false, tokens: parseSegmentTokens(seg) });
    }
  }

  return {
    negated,
    directoryOnly,
    rootedOrHasSlash: rooted || hasSlash,
    segments,
    baseDir,
  };
}

function parseIgnoreFile(content: string, baseDir: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  const lines = content.split("\n");
  for (const line of lines) {
    if (rules.length >= MAX_RULES_PER_IGNORE_FILE) break;
    const rule = compileIgnorePattern(line, baseDir);
    if (rule) rules.push(rule);
  }
  return rules;
}

/**
 * Polynomial-time 1D DP segment matcher over path segments.
 * When `strictPrefixOnly` is true (directory-only rules tested against a regular file),
 * matches ONLY if the pattern matches a strict parent directory prefix (never the file basename).
 */
function matchPathSegments(
  patSegs: readonly PatternSegment[],
  pathSegs: readonly string[],
  strictPrefixOnly: boolean,
): boolean {
  const pLen = patSegs.length;
  const sLen = pathSegs.length;
  const maxEnd = strictPrefixOnly ? sLen - 1 : sLen;
  if (maxEnd <= 0) return false;

  let cur = new Uint8Array(pLen + 1);
  cur[0] = 1;
  for (let p = 0; p < pLen && patSegs[p]!.isGlobstar; p++) {
    cur[p + 1] = 1;
  }

  for (let s = 0; s < maxEnd; s++) {
    const segText = pathSegs[s]!;
    const next = new Uint8Array(pLen + 1);
    for (let p = 0; p < pLen; p++) {
      const pat = patSegs[p]!;
      if (pat.isGlobstar) {
        if (cur[p] || cur[p + 1]) {
          next[p + 1] = 1;
        }
      } else if (cur[p] && matchSegmentTokens(pat.tokens, segText)) {
        next[p + 1] = 1;
      }
    }
    // Propagate zero-segment globstars
    for (let p = 0; p < pLen; p++) {
      if (patSegs[p]!.isGlobstar && next[p]) {
        next[p + 1] = 1;
      }
    }
    if (next[pLen]) {
      return true;
    }
    cur = next;
  }

  return cur[pLen] === 1;
}

function ruleMatchesPath(rule: IgnoreRule, relPosix: string, isDir: boolean): boolean {
  const candidate =
    rule.baseDir && relPosix.startsWith(rule.baseDir + "/")
      ? relPosix.slice(rule.baseDir.length + 1)
      : rule.baseDir
        ? null
        : relPosix;
  if (candidate === null || candidate.length === 0) return false;

  const pathSegs = candidate.split("/");
  const strictPrefixOnly = rule.directoryOnly && !isDir;

  if (rule.rootedOrHasSlash) {
    return matchPathSegments(rule.segments, pathSegs, strictPrefixOnly);
  }

  // Unrooted single-segment pattern (no slash)
  const pat = rule.segments[0]!;
  const limit = strictPrefixOnly ? pathSegs.length - 1 : pathSegs.length;
  if (limit <= 0) return false;
  if (pat.isGlobstar) return true;

  for (let i = 0; i < limit; i++) {
    if (matchSegmentTokens(pat.tokens, pathSegs[i]!)) {
      return true;
    }
  }
  return false;
}

function matchesIgnoreRules(
  relPosix: string,
  isDir: boolean,
  rules: readonly IgnoreRule[],
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (ruleMatchesPath(rule, relPosix, isDir)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function isExplicitlyUnignored(
  relPosix: string,
  isDir: boolean,
  customRules: readonly IgnoreRule[],
): boolean {
  let explicitlyUnignored = false;
  for (const rule of customRules) {
    if (ruleMatchesPath(rule, relPosix, isDir)) {
      explicitlyUnignored = rule.negated;
    }
  }
  return explicitlyUnignored;
}

export function normalizeFileMode(rawMode: number): number {
  if (process.platform === "win32") {
    return 0o644;
  }
  return rawMode & 0o777;
}

export type SafeReadResult =
  | {
      readonly kind: "ok";
      readonly hash: string;
      readonly size: number;
      readonly mode: number;
      readonly mtimeMs: number;
      readonly mtimeNs: string;
      readonly ctimeNs: string;
      readonly ino: string;
      readonly content?: Buffer;
    }
  | { readonly kind: "too-large" }
  | { readonly kind: "skip" };

/**
 * Safely opens a regular file without following symlinks (O_NOFOLLOW on POSIX),
 * verifies via fstat that it is a regular file within `maxBytes`, and reads/hashes
 * bounded chunks so growing files or FIFOs cannot exhaust memory or escape workspace.
 */
export async function readRegularFileSafe(
  absPath: string,
  maxBytes: number,
  collectBuffer: boolean,
): Promise<SafeReadResult> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await open(absPath, flags);
  } catch {
    return { kind: "skip" };
  }

  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      return { kind: "skip" };
    }
    if (info.size > BigInt(maxBytes)) {
      return { kind: "too-large" };
    }

    const hash = createHash("sha256");
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);

    while (true) {
      const { bytesRead } = await handle.read(chunkBuf, 0, chunkBuf.length, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        return { kind: "too-large" };
      }
      const slice = chunkBuf.subarray(0, bytesRead);
      hash.update(slice);
      if (collectBuffer) {
        chunks.push(Buffer.from(slice));
      }
    }

    const mtimeNs = info.mtimeNs.toString();
    const ctimeNs = info.ctimeNs.toString();
    const ino = info.ino.toString();
    const mtimeMs = Math.trunc(Number(info.mtimeNs / 1_000_000n));

    return {
      kind: "ok",
      hash: hash.digest("hex"),
      size: totalRead,
      mode: normalizeFileMode(Number(info.mode)),
      mtimeMs,
      mtimeNs,
      ctimeNs,
      ino,
      ...(collectBuffer ? { content: Buffer.concat(chunks, totalRead) } : {}),
    };
  } catch {
    return { kind: "skip" };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readGitignoreSafe(absPath: string): Promise<string | null> {
  const res = await readRegularFileSafe(absPath, MAX_GITIGNORE_BYTES, true);
  if (res.kind !== "ok" || !res.content) return null;
  return res.content.toString("utf8");
}

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = idx++;
      if (current >= items.length) return;
      await worker(items[current]!);
    }
  });
  await Promise.all(runners);
}

export interface ScannedWorkspace {
  readonly files: Readonly<Record<string, FileEntry>>;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skippedLargeFiles: number;
  readonly cacheHits: number;
  readonly treeHash: string;
}

export function computeTreeHash(files: Readonly<Record<string, FileEntry>>): string {
  const hash = createHash("sha256");
  const sortedPaths = Object.keys(files).sort();
  for (const relPath of sortedPaths) {
    const entry = Object.hasOwn(files, relPath) ? files[relPath] : undefined;
    if (!entry) continue;
    hash.update(`${relPath}\0${entry.hash}\0${entry.mode}\n`);
  }
  return hash.digest("hex");
}

export interface ScanOptions {
  /** Previous file entries used to skip re-reading unchanged files via size + mtime/ctime/ino + mode */
  readonly statCache?: Readonly<Record<string, FileEntry>>;
  /** Optional predicate to verify a cached hash is still backed by a blob before trusting it */
  readonly canReuseCachedHash?: (hash: string) => boolean | Promise<boolean>;
  /** Optional callback receiving the exact bytes read for newly hashed files (avoids TOCTOU & double I/O) */
  readonly onFileContent?: (entry: FileEntry, content: Buffer) => Promise<void>;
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
  const onFileContent = options?.onFileContent;
  const files: Record<string, FileEntry> = Object.create(null) as Record<string, FileEntry>;
  let totalBytes = 0;
  let skippedLargeFiles = 0;
  let cacheHits = 0;

  async function walk(
    absDir: string,
    relDirPosix: string,
    parentRules: readonly IgnoreRule[],
    depth: number,
  ): Promise<void> {
    if (depth > MAX_SCAN_DEPTH) return;

    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    let activeRules = parentRules;

    if (config.respectGitignore) {
      const gitignoreDirent = entries.find((e) => e.name === ".gitignore");
      if (gitignoreDirent && !gitignoreDirent.isSymbolicLink() && gitignoreDirent.isFile()) {
        const text = await readGitignoreSafe(path.join(absDir, ".gitignore"));
        if (text !== null) {
          const localRules = parseIgnoreFile(text, relDirPosix);
          if (localRules.length > 0) {
            activeRules = [...parentRules, ...localRules];
          }
        }
      }
    }

    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const subdirs: Array<{ readonly absPath: string; readonly relPosix: string }> = [];
    const regularFiles: Array<{ readonly absPath: string; readonly relPosix: string }> = [];

    for (const dirent of entries) {
      const name = dirent.name;
      if (HARD_IGNORE_NAMES.has(name)) continue;

      // Never follow symlinks to prevent loops or escaping the workspace
      if (dirent.isSymbolicLink()) continue;

      const isDir = dirent.isDirectory();
      const relPosix = relDirPosix ? `${relDirPosix}/${name}` : name;
      const absPath = path.join(absDir, name);

      if (
        (DEFAULT_IGNORE_NAMES.has(name) || (!isDir && isDefaultSensitiveFile(name))) &&
        !isExplicitlyUnignored(relPosix, isDir, customRules)
      ) {
        continue;
      }

      if (matchesIgnoreRules(relPosix, isDir, activeRules)) continue;

      if (isDir) {
        subdirs.push({ absPath, relPosix });
      } else if (dirent.isFile()) {
        regularFiles.push({ absPath, relPosix });
      }
    }

    // Process regular files in this directory with bounded concurrency
    await runBounded(regularFiles, SCAN_FILE_CONCURRENCY, async ({ absPath, relPosix }) => {
      let fileStat;
      try {
        fileStat = await lstat(absPath, { bigint: true });
      } catch {
        return;
      }
      if (!fileStat.isFile()) return;

      if (fileStat.size > BigInt(maxBytes)) {
        skippedLargeFiles++;
        return;
      }

      const size = Number(fileStat.size);
      const mode = normalizeFileMode(Number(fileStat.mode));
      const mtimeNs = fileStat.mtimeNs.toString();
      const ctimeNs = fileStat.ctimeNs.toString();
      const ino = fileStat.ino.toString();
      const mtimeMs = Math.trunc(Number(fileStat.mtimeNs / 1_000_000n));
      const cached =
        statCache && Object.hasOwn(statCache, relPosix) ? statCache[relPosix] : undefined;

      const timestampsMatch =
        cached !== undefined &&
        (cached.mtimeNs !== undefined
          ? cached.mtimeNs === mtimeNs && cached.ctimeNs === ctimeNs && cached.ino === ino
          : cached.mtimeMs !== undefined && cached.mtimeMs === mtimeMs);

      if (
        cached &&
        cached.size === size &&
        cached.mode === mode &&
        timestampsMatch &&
        (!canReuse || (await canReuse(cached.hash)))
      ) {
        files[relPosix] = cached;
        totalBytes += cached.size;
        cacheHits++;
        return;
      }

      const readRes = await readRegularFileSafe(absPath, maxBytes, Boolean(onFileContent));
      if (readRes.kind === "too-large") {
        skippedLargeFiles++;
        return;
      }
      if (readRes.kind !== "ok") {
        return;
      }

      const entry: FileEntry = {
        path: relPosix,
        hash: readRes.hash,
        size: readRes.size,
        mode: readRes.mode,
        mtimeMs: readRes.mtimeMs,
        mtimeNs: readRes.mtimeNs,
        ctimeNs: readRes.ctimeNs,
        ino: readRes.ino,
      };

      if (onFileContent && readRes.content) {
        await onFileContent(entry, readRes.content);
      }

      files[relPosix] = entry;
      totalBytes += entry.size;
    });

    for (const subdir of subdirs) {
      await walk(subdir.absPath, subdir.relPosix, activeRules, depth + 1);
    }
  }

  await walk(workspaceDir, "", customRules, 0);

  return {
    files,
    fileCount: Object.keys(files).length,
    totalBytes,
    skippedLargeFiles,
    cacheHits,
    treeHash: computeTreeHash(files),
  };
}
