import type { DiffCounts, FileDiffDetail, FileEntry } from "./types.js";

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function compareFileTrees(
  baseFiles: Readonly<Record<string, FileEntry>>,
  targetFiles: Readonly<Record<string, FileEntry>>,
  maxSamples = 8,
): DiffCounts {
  let added = 0;
  let modified = 0;
  let deleted = 0;
  const sampleFiles: string[] = [];

  const allPaths = Array.from(
    new Set([...Object.keys(baseFiles), ...Object.keys(targetFiles)]),
  ).sort();

  for (const relPath of allPaths) {
    const before = baseFiles[relPath];
    const after = targetFiles[relPath];
    if (!before && after) {
      added++;
      if (sampleFiles.length < maxSamples) sampleFiles.push(`+${relPath}`);
    } else if (before && !after) {
      deleted++;
      if (sampleFiles.length < maxSamples) sampleFiles.push(`-${relPath}`);
    } else if (before && after && (before.hash !== after.hash || before.mode !== after.mode)) {
      modified++;
      if (sampleFiles.length < maxSamples) sampleFiles.push(`~${relPath}`);
    }
  }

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

  // Use true hunk-based LCS diff for normal-sized deltas so scattered edits stay crisp and accurate
  if (midBefore.length * midAfter.length <= 250_000) {
    const ops = computeLcsOps(midBefore, midAfter, start + 1, start + 1);
    const context = 1;
    const changedIndices: number[] = [];
    for (let idx = 0; idx < ops.length; idx++) {
      if (ops[idx]!.kind !== "equal") changedIndices.push(idx);
    }

    if (changedIndices.length === 0) return "";

    // Group changed indices into hunks separated by more than 2 * context equal lines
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
        out.push(`${prefix}${op.line}`);
        emittedOps++;
      }
    }

    const remaining = Math.max(0, totalHunkOps - emittedOps);
    if (remaining > 0) {
      out.push(`  ... (+${remaining} lineas mas)`);
    }
    return out.join("\n");
  }

  // Fallback for very large diffs
  const out: string[] = [];
  if (start > 0) {
    out.push(`  @@ linea ${start + 1} @@`);
    out.push(`  ${beforeLines[start - 1]}`);
  }
  for (const line of midBefore) {
    if (out.length >= maxLines) break;
    out.push(`- ${line}`);
  }
  for (const line of midAfter) {
    if (out.length >= maxLines) break;
    out.push(`+ ${line}`);
  }
  const remaining = Math.max(
    0,
    midBefore.length + midAfter.length - (out.length - (start > 0 ? 2 : 0)),
  );
  if (remaining > 0) {
    out.push(`  ... (+${remaining} lineas mas)`);
  }
  return out.join("\n");
}

export async function buildDetailedDiff(
  baseFiles: Readonly<Record<string, FileEntry>>,
  targetFiles: Readonly<Record<string, FileEntry>>,
  readBase: (entry: FileEntry) => Promise<Buffer | null>,
  readTarget: (entry: FileEntry) => Promise<Buffer | null>,
  maxFiles = 40,
): Promise<readonly FileDiffDetail[]> {
  const allPaths = Array.from(
    new Set([...Object.keys(baseFiles), ...Object.keys(targetFiles)]),
  ).sort();

  const details: FileDiffDetail[] = [];

  for (const relPath of allPaths) {
    if (details.length >= maxFiles) break;

    const before = baseFiles[relPath];
    const after = targetFiles[relPath];

    if (!before && after) {
      const buf = await readTarget(after);
      const isBinary = buf ? isBinaryBuffer(buf) : false;
      const preview = !buf
        ? "(contenido no disponible)"
        : isBinary
          ? `[archivo binario, ${after.size} bytes]`
          : buf
              .toString("utf8")
              .split(/\r?\n/)
              .slice(0, 12)
              .map((line) => `+ ${line}`)
              .join("\n");

      details.push({
        path: relPath,
        status: "added",
        sizeAfter: after.size,
        isBinary,
        preview,
      });
    } else if (before && !after) {
      const buf = await readBase(before);
      const isBinary = buf ? isBinaryBuffer(buf) : false;
      const preview = !buf
        ? "(contenido no disponible)"
        : isBinary
          ? `[archivo binario, ${before.size} bytes]`
          : buf
              .toString("utf8")
              .split(/\r?\n/)
              .slice(0, 12)
              .map((line) => `- ${line}`)
              .join("\n");

      details.push({
        path: relPath,
        status: "deleted",
        sizeBefore: before.size,
        isBinary,
        preview,
      });
    } else if (before && after && (before.hash !== after.hash || before.mode !== after.mode)) {
      const [bufBefore, bufAfter] = await Promise.all([readBase(before), readTarget(after)]);
      const isBinary =
        (bufBefore ? isBinaryBuffer(bufBefore) : false) ||
        (bufAfter ? isBinaryBuffer(bufAfter) : false);

      let preview: string;
      if (before.hash === after.hash && before.mode !== after.mode) {
        preview = `permisos: 0${before.mode.toString(8)} -> 0${after.mode.toString(8)}`;
      } else if (isBinary || !bufBefore || !bufAfter) {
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
