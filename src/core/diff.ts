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

function buildLinePreview(beforeText: string, afterText: string, maxLines = 18): string {
  const beforeLines = beforeText.split(/\r?\n/);
  const afterLines = afterText.split(/\r?\n/);

  // Find common prefix and suffix for a fast, readable hunk summary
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

  const out: string[] = [];
  if (start > 0) {
    out.push(`  @@ linea ${start + 1} @@`);
    out.push(`  ${beforeLines[start - 1]}`);
  }

  const removedSlice = beforeLines.slice(start, beforeEnd + 1);
  const addedSlice = afterLines.slice(start, afterEnd + 1);

  for (const line of removedSlice) {
    if (out.length >= maxLines) break;
    out.push(`- ${line}`);
  }
  for (const line of addedSlice) {
    if (out.length >= maxLines) break;
    out.push(`+ ${line}`);
  }

  const remaining =
    Math.max(0, removedSlice.length + addedSlice.length - (out.length - (start > 0 ? 2 : 0)));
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
