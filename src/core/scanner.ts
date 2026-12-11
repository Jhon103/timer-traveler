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
      // Directory-only rule still matches children inside that directory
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

export interface ScannedWorkspace {
  readonly files: Readonly<Record<string, FileEntry>>;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skippedLargeFiles: number;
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
  /** Called for each scanned file when caller wants to store blobs in the same pass */
  readonly onFileContent?: (entry: FileEntry, content: Buffer) => Promise<void> | void;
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

  const files: Record<string, FileEntry> = {};
  let totalBytes = 0;
  let skippedLargeFiles = 0;

  async function walk(absDir: string, relDirPosix: string, parentRules: readonly IgnoreRule[]): Promise<void> {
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

      let content: Buffer;
      try {
        content = await readFile(absPath);
      } catch {
        continue;
      }

      const fileHash = createHash("sha256").update(content).digest("hex");
      const mode = fileStat.mode & 0o777;
      const entry: FileEntry = {
        path: relPosix,
        hash: fileHash,
        size: content.length,
        mode,
      };
      files[relPosix] = entry;
      totalBytes += content.length;

      if (options?.onFileContent) {
        await options.onFileContent(entry, content);
      }
    }
  }

  await walk(workspaceDir, "", customRules);

  return {
    files,
    fileCount: Object.keys(files).length,
    totalBytes,
    skippedLargeFiles,
    treeHash: computeTreeHash(files),
  };
}
