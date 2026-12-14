import type { DiffCounts, FileDiffDetail, FileEntry } from "./types.js";

const MAX_TEXT_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_SINGLE_SIDE_PREVIEW_BYTES = 64 * 1024;
const MAX_LCS_SIDE_LINES = 2_000;
const MAX_LCS_CELLS = 250_000;
const MAX_PREVIEW_LINE_CHARS = 240;
const MAX_PREVIEW_TOTAL_CHARS = 8_192;

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function getOwnEntry(
  map: Readonly<Record<string, FileEntry>>,
  key: string,
): FileEntry | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function truncateLine(line: string, maxChars = MAX_PREVIEW_LINE_CHARS): string {
  if (line.length <= maxChars) return line;
  return `${line.slice(0, maxChars)}... (+${line.length - maxChars} chars)`;
}

function capPreview(preview: string): string {
  if (preview.length <= MAX_PREVIEW_TOTAL_CHARS) return preview;
  return `${preview.slice(0, MAX_PREVIEW_TOTAL_CHARS)}\n  ... (vista previa truncada)`;
}

export function compareFileTrees(
  baseFiles: Readonly<Record<string, FileEntry>>,
  targetFiles: Readonly<Record<string, FileEntry>>,
  maxSamples = 8,
): DiffCounts {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  const changed: Array<{ readonly path: string; readonly prefix: "+" | "-" | "~" }> = [];

  for (const relPath of Object.keys(targetFiles)) {
    const after = getOwnEntry(targetFiles, relPath);
    if (!after) continue;
    const before = getOwnEntry(baseFiles, relPath);
    if (!before) {
      added++;
      changed.push({ path: relPath, prefix: "+" });
    } else if (before.hash !== after.hash || before.mode !== after.mode) {
      modified++;
      changed.push({ path: relPath, prefix: "~" });
    }
  }

  for (const relPath of Object.keys(baseFiles)) {
    if (!Object.hasOwn(targetFiles, relPath)) {
      deleted++;
      changed.push({ path: relPath, prefix: "-" });
    }
  }

  changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const sampleFiles = changed.slice(0, maxSamples).map((item) => `${item.prefix}${item.path}`);

  return {
    added,
    modified,
    deleted,
    total: added + modified + deleted,
    sampleFiles,
  };
}

interface DiffOp {
  readonly kind: "equal" | "delete" | "insert";
  readonly line: string;
  readonly oldLine: number;
  readonly newLine: number;
}

function computeLcsOps(
  a: readonly string[],
  b: readonly string[],
  baseOldLine: number,
  baseNewLine: number,
): DiffOp[] {
  const m = a.length;
  const n = b.length;
  const width = n + 1;
  const dp = new Int32Array((m + 1) * width);

  for (let i = m - 1; i >= 0; i--) {
    const row = i * width;
    const nextRow = (i + 1) * width;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1]! + 1;
      } else {
        const down = dp[nextRow + j]!;
        const right = dp[row + j + 1]!;
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: "equal", line: a[i]!, oldLine: baseOldLine + i, newLine: baseNewLine + j });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
      ops.push({ kind: "delete", line: a[i]!, oldLine: baseOldLine + i, newLine: baseNewLine + j });
      i++;
    } else {
      ops.push({ kind: "insert", line: b[j]!, oldLine: baseOldLine + i, newLine: baseNewLine + j });
      j++;
    }
  }
  while (i < m) {
    ops.push({ kind: "delete", line: a[i]!, oldLine: baseOldLine + i, newLine: baseNewLine + j });
    i++;
  }
  while (j < n) {
    ops.push({ kind: "insert", line: b[j]!, oldLine: baseOldLine + i, newLine: baseNewLine + j });
    j++;
  }
  return ops;
}

function buildLinePreview(beforeText: string, afterText: string, maxLines = 24): string {
  const beforeLines = beforeText.split(/\r?\n/);
  const afterLines = afterText.split(/\r?\n/);

  let start = 0;
  while (
    start < beforeLines.length &&
    start < afterLines.length &&
    beforeLines[start] === afterLines[start]
  ) {
    start++;
  }

  let beforeEnd = beforeLines.length - 1;
  let afterEnd = afterLines.length - 1;
  while (
    beforeEnd >= start &&
    afterEnd >= start &&
    beforeLines[beforeEnd] === afterLines[afterEnd]
  ) {
    beforeEnd--;
    afterEnd--;
  }

  const midBefore = beforeLines.slice(start, beforeEnd + 1);
  const midAfter = afterLines.slice(start, afterEnd + 1);

  if (midBefore.length === 0 && midAfter.length === 0) {
    return "(solo cambios de fin de línea CRLF/LF)";
  }

  // Use true hunk-based LCS diff only when both sides are non-empty and within bounded complexity
  if (
    midBefore.length > 0 &&
    midAfter.length > 0 &&
    midBefore.length <= MAX_LCS_SIDE_LINES &&
    midAfter.length <= MAX_LCS_SIDE_LINES &&
    midBefore.length * midAfter.length <= MAX_LCS_CELLS
  ) {
    const ops = computeLcsOps(midBefore, midAfter, start + 1, start + 1);
    const context = 1;
    const changedIndices: number[] = [];
    for (let idx = 0; idx < ops.length; idx++) {
      if (ops[idx]!.kind !== "equal") changedIndices.push(idx);
    }

    if (changedIndices.length === 0) return "(solo cambios de fin de línea CRLF/LF)";

    const hunks: Array<{ start: number; end: number }> = [];
    for (const idx of changedIndices) {
      const hStart = Math.max(0, idx - context);
      const hEnd = Math.min(ops.length - 1, idx + context);
      const prev = hunks[hunks.length - 1];
      if (prev && hStart <= prev.end + 1) {
        prev.end = Math.max(prev.end, hEnd);
      } else {
        hunks.push({ start: hStart, end: hEnd });
      }
    }

    const out: string[] = [];
    let emittedOps = 0;
    let totalHunkOps = 0;
    for (const h of hunks) totalHunkOps += h.end - h.start + 1;

    for (const hunk of hunks) {
      if (out.length >= maxLines) break;
      const firstOp = ops[hunk.start]!;
      out.push(`  @@ linea ${firstOp.oldLine} @@`);
      for (let k = hunk.start; k <= hunk.end; k++) {
        if (out.length >= maxLines) break;
        const op = ops[k]!;
        const prefix = op.kind === "delete" ? "- " : op.kind === "insert" ? "+ " : "  ";
        out.push(`${prefix}${truncateLine(op.line)}`);
        emittedOps++;
      }
    }

    const remaining = Math.max(0, totalHunkOps - emittedOps);
    if (remaining > 0) {
      out.push(`  ... (+${remaining} lineas mas)`);
    }
    return capPreview(out.join("\n"));
  }

  // Fallback for one-sided or very large diffs (O(maxLines), zero DP matrix allocation)
  const out: string[] = [];
  let headerLines = 0;
  if (start > 0) {
    out.push(`  @@ linea ${start + 1} @@`);
    out.push(`  ${truncateLine(beforeLines[start - 1]!)}`);
    headerLines = 2;
  }

  const available = Math.max(2, maxLines - headerLines);
  const bothSides = midBefore.length > 0 && midAfter.length > 0;
  const maxDel = bothSides ? Math.min(midBefore.length, Math.ceil(available / 2)) : Math.min(midBefore.length, available);
  const maxIns = Math.min(midAfter.length, available - maxDel);

  for (let i = 0; i < maxDel; i++) {
    out.push(`- ${truncateLine(midBefore[i]!)}`);
  }
  for (let i = 0; i < maxIns; i++) {
    out.push(`+ ${truncateLine(midAfter[i]!)}`);
  }

  const remaining = Math.max(0, midBefore.length + midAfter.length - (maxDel + maxIns));
  if (remaining > 0) {
    out.push(`  ... (+${remaining} lineas mas)`);
  }
  return capPreview(out.join("\n"));
}

function previewSingleFileBuffer(buf: Buffer, prefix: "+" | "-"): string {
  const slice = buf.length > MAX_SINGLE_SIDE_PREVIEW_BYTES ? buf.subarray(0, MAX_SINGLE_SIDE_PREVIEW_BYTES) : buf;
  const lines = slice.toString("utf8").split(/\r?\n/).slice(0, 12);
  const formatted = lines.map((line) => `${prefix} ${truncateLine(line)}`).join("\n");
  return capPreview(formatted);
}

export async function buildDetailedDiff(
  baseFiles: Readonly<Record<string, FileEntry>>,
  targetFiles: Readonly<Record<string, FileEntry>>,
  readBase: (entry: FileEntry) => Promise<Buffer | null>,
  readTarget: (entry: FileEntry) => Promise<Buffer | null>,
  maxFiles = 40,
): Promise<readonly FileDiffDetail[]> {
  // Collect only changed paths in O(N) instead of sorting all unchanged paths
  const changedPaths: string[] = [];
  for (const relPath of Object.keys(targetFiles)) {
    const after = getOwnEntry(targetFiles, relPath);
    if (!after) continue;
    const before = getOwnEntry(baseFiles, relPath);
    if (!before || before.hash !== after.hash || before.mode !== after.mode) {
      changedPaths.push(relPath);
    }
  }
  for (const relPath of Object.keys(baseFiles)) {
    if (!Object.hasOwn(targetFiles, relPath)) {
      changedPaths.push(relPath);
    }
  }
  changedPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const details: FileDiffDetail[] = [];

  for (const relPath of changedPaths) {
    if (details.length >= maxFiles) break;

    const before = getOwnEntry(baseFiles, relPath);
    const after = getOwnEntry(targetFiles, relPath);

    if (!before && after) {
      if (after.size > MAX_TEXT_DIFF_BYTES) {
        details.push({
          path: relPath,
          status: "added",
          sizeAfter: after.size,
          isBinary: false,
          preview: `[archivo grande: ${after.size} bytes]`,
        });
        continue;
      }
      const buf = await readTarget(after);
      const isBinary = buf ? isBinaryBuffer(buf) : false;
      const preview = !buf
        ? "(contenido no disponible)"
        : isBinary
          ? `[archivo binario, ${after.size} bytes]`
          : previewSingleFileBuffer(buf, "+");

      details.push({
        path: relPath,
        status: "added",
        sizeAfter: after.size,
        isBinary,
        preview,
      });
    } else if (before && !after) {
      if (before.size > MAX_TEXT_DIFF_BYTES) {
        details.push({
          path: relPath,
          status: "deleted",
          sizeBefore: before.size,
          isBinary: false,
          preview: `[archivo grande: ${before.size} bytes]`,
        });
        continue;
      }
      const buf = await readBase(before);
      const isBinary = buf ? isBinaryBuffer(buf) : false;
      const preview = !buf
        ? "(contenido no disponible)"
        : isBinary
          ? `[archivo binario, ${before.size} bytes]`
          : previewSingleFileBuffer(buf, "-");

      details.push({
        path: relPath,
        status: "deleted",
        sizeBefore: before.size,
        isBinary,
        preview,
      });
    } else if (before && after && (before.hash !== after.hash || before.mode !== after.mode)) {
      // Permission-only change: skip reading blobs completely
      if (before.hash === after.hash && before.mode !== after.mode) {
        details.push({
          path: relPath,
          status: "modified",
          sizeBefore: before.size,
          sizeAfter: after.size,
          isBinary: false,
          preview: `permisos: 0${before.mode.toString(8)} -> 0${after.mode.toString(8)}`,
        });
        continue;
      }

      if (before.size > MAX_TEXT_DIFF_BYTES || after.size > MAX_TEXT_DIFF_BYTES) {
        details.push({
          path: relPath,
          status: "modified",
          sizeBefore: before.size,
          sizeAfter: after.size,
          isBinary: false,
          preview: `[archivo grande: ${before.size} -> ${after.size} bytes]`,
        });
        continue;
      }

      const [bufBefore, bufAfter] = await Promise.all([readBase(before), readTarget(after)]);
      const isBinary =
        (bufBefore ? isBinaryBuffer(bufBefore) : false) ||
        (bufAfter ? isBinaryBuffer(bufAfter) : false);

      let preview: string;
      if (!bufBefore || !bufAfter) {
        preview = "(contenido no disponible)";
      } else if (isBinary) {
        preview = `[archivo binario: ${before.size} -> ${after.size} bytes]`;
      } else {
        preview = buildLinePreview(bufBefore.toString("utf8"), bufAfter.toString("utf8"));
      }

      details.push({
        path: relPath,
        status: "modified",
        sizeBefore: before.size,
        sizeAfter: after.size,
        isBinary,
        preview,
      });
    }
  }

  return details;
}
