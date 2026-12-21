// Positional Myers line-diff helper for diff-scoped auditing (`changedLines` / `gitDiff`).
// Pure and dependency-free so both the LSP server and CLI share identical scoping.

const MAX_EDIT_DISTANCE = 2000;

/**
 * Compute the set of 0-based line indices in `current` that were added or
 * modified relative to `baseline`.
 *
 * Strips identical leading/trailing lines first, then runs Myers O((N+M)D)
 * shortest-edit-script on trimmed line contents (so CRLF or indentation-only
 * changes do not inflate diffs). Empty/whitespace-only lines are excluded.
 */
export function computeChangedLines(baseline: string, current: string): Set<number> {
  const baseLines = baseline.split(/\r?\n/).map(l => l.trim());
  const currLines = current.split(/\r?\n/).map(l => l.trim());

  let prefix = 0;
  const minLen = Math.min(baseLines.length, currLines.length);
  while (prefix < minLen && baseLines[prefix] === currLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < baseLines.length - prefix &&
    suffix < currLines.length - prefix &&
    baseLines[baseLines.length - 1 - suffix] === currLines[currLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const a = baseLines.slice(prefix, baseLines.length - suffix);
  const b = currLines.slice(prefix, currLines.length - suffix);
  const n = a.length;
  const m = b.length;

  const changed = new Set<number>();
  if (m === 0) {
    return changed;
  }
  if (n === 0) {
    for (let j = 0; j < m; j++) {
      if (b[j] !== '') {
        changed.add(prefix + j);
      }
    }
    return changed;
  }

  const maxD = Math.min(n + m, MAX_EDIT_DISTANCE);
  // snapshots[d] stores the frontier for edit distance d, indexed by k + d
  // where diagonal k = x - y in [-d, d].
  const snapshots: Int32Array[] = [];

  let x0 = 0;
  let y0 = 0;
  while (x0 < n && y0 < m && a[x0] === b[y0]) {
    x0++;
    y0++;
  }
  snapshots.push(new Int32Array([x0]));

  if (x0 >= n && y0 >= m) {
    return changed;
  }

  let foundD = -1;
  for (let d = 1; d <= maxD; d++) {
    const prev = snapshots[d - 1];
    const curr = new Int32Array(2 * d + 1);

    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && prev[k - 1 + (d - 1)] < prev[k + 1 + (d - 1)])) {
        x = prev[k + 1 + (d - 1)];
      } else {
        x = prev[k - 1 + (d - 1)] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      curr[k + d] = x;

      if (x >= n && y >= m) {
        snapshots.push(curr);
        foundD = d;
        break;
      }
    }

    if (foundD !== -1) {
      break;
    }
    snapshots.push(curr);
  }

  if (foundD === -1) {
    // Huge diff beyond MAX_EDIT_DISTANCE: fall back to flagging all non-empty
    // lines in the differing middle slice rather than spending quadratic time.
    for (let j = 0; j < m; j++) {
      if (b[j] !== '') {
        changed.add(prefix + j);
      }
    }
    return changed;
  }

  let x = n;
  let y = m;
  for (let d = foundD; d >= 1; d--) {
    const prev = snapshots[d - 1];
    const k = x - y;

    const isInsert =
      k === -d || (k !== d && prev[k - 1 + (d - 1)] < prev[k + 1 + (d - 1)]);
    const prevK = isInsert ? k + 1 : k - 1;
    const prevX = prev[prevK + (d - 1)];
    const prevY = prevX - prevK;

    if (isInsert && b[prevY] !== '') {
      changed.add(prefix + prevY);
    }

    x = prevX;
    y = prevY;
  }

  return changed;
}

export interface DiffSnippetOptions {
  /** Number of context lines included before and after each changed line. Default: 20. */
  contextLines?: number;
  /** Files with line count <= this threshold are sent in full. Default: 120. */
  fullFileThreshold?: number;
  /** Max top-of-file lines scanned to retain import/require headers. Default: 40. */
  headerImportLines?: number;
}

export interface NumberedSnippetResult {
  text: string;
  scoped: boolean;
}

const IMPORT_HEADER_RE = /^\s*(?:import\b|export\s+(?:type\s+)?\{?[^}]*\}?\s+from\b|const\s+\w+\s*=\s*require\(|type\s+\w+|interface\s+\w+|\/\/|\/\*|\*)/;

function findImportHeaderEnd(lines: string[], maxScan: number): number {
  const limit = Math.min(lines.length, maxScan);
  let lastImport = -1;
  let inBlockComment = false;
  for (let i = 0; i < limit; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '') {
      continue;
    }
    if (inBlockComment) {
      if (trimmed.includes('*/')) {
        inBlockComment = false;
      }
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) {
        inBlockComment = true;
      }
      continue;
    }
    if (IMPORT_HEADER_RE.test(lines[i])) {
      lastImport = i;
      continue;
    }
    // Continuation of multi-line import statements (e.g., indented specifiers before `from '...'`).
    if (lastImport >= 0 && (trimmed.startsWith('}') || trimmed.endsWith(',') || trimmed.includes(' from '))) {
      lastImport = i;
      continue;
    }
    break;
  }
  return lastImport;
}

function mergeRanges(ranges: Array<[number, number]>, minGapToOmit = 3): Array<[number, number]> {
  if (ranges.length === 0) {
    return [];
  }
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const [start, end] = sorted[i];
    const last = merged[merged.length - 1];
    if (start <= last[1] + minGapToOmit + 1) {
      last[1] = Math.max(last[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

function renderNumberedRanges(lines: string[], ranges: Array<[number, number]>): string {
  const out: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start > cursor) {
      out.push(`... [lines ${cursor + 1}-${start} omitted] ...`);
    }
    for (let i = start; i <= end; i++) {
      out.push(`${i + 1}: ${lines[i]}`);
    }
    cursor = end + 1;
  }
  if (cursor < lines.length) {
    out.push(`... [lines ${cursor + 1}-${lines.length} omitted] ...`);
  }
  return out.join('\n');
}

/**
 * Build a 1-based line-numbered code snippet scoped to `changedLines` plus
 * surrounding context and top-of-file imports. Falls back to full-file numbering
 * for small files or when no `changedLines` set is provided.
 */
export function buildDiffScopedNumberedCode(
  code: string,
  changedLines?: Set<number>,
  opts: DiffSnippetOptions = {}
): NumberedSnippetResult {
  const lines = code.split('\n');
  const fullFileThreshold = opts.fullFileThreshold ?? 120;
  const contextLines = opts.contextLines ?? 20;
  const headerImportLines = opts.headerImportLines ?? 40;

  if (!changedLines || changedLines.size === 0 || lines.length <= fullFileThreshold) {
    return {
      text: lines.map((l, i) => `${i + 1}: ${l}`).join('\n'),
      scoped: false,
    };
  }

  const rawRanges: Array<[number, number]> = [];
  const headerEnd = findImportHeaderEnd(lines, headerImportLines);
  if (headerEnd >= 0) {
    rawRanges.push([0, headerEnd]);
  }

  for (const idx of changedLines) {
    if (idx < 0 || idx >= lines.length) {
      continue;
    }
    rawRanges.push([
      Math.max(0, idx - contextLines),
      Math.min(lines.length - 1, idx + contextLines),
    ]);
  }

  if (rawRanges.length === 0) {
    return {
      text: lines.map((l, i) => `${i + 1}: ${l}`).join('\n'),
      scoped: false,
    };
  }

  const merged = mergeRanges(rawRanges);
  if (merged.length === 1 && merged[0][0] === 0 && merged[0][1] === lines.length - 1) {
    return {
      text: lines.map((l, i) => `${i + 1}: ${l}`).join('\n'),
      scoped: false,
    };
  }

  return {
    text: renderNumberedRanges(lines, merged),
    scoped: true,
  };
}

/**
 * Build a 1-based line-numbered snippet focused on a 0-based `[startLine, endLine]`
 * user selection, preserving imports and surrounding context lines.
 */
export function buildLineRangeNumberedCode(
  code: string,
  startLine: number,
  endLine: number,
  contextLines = 15,
  headerImportLines = 40
): NumberedSnippetResult {
  const lines = code.split('\n');
  const clampedStart = Math.max(0, Math.min(lines.length - 1, Math.min(startLine, endLine)));
  const clampedEnd = Math.max(0, Math.min(lines.length - 1, Math.max(startLine, endLine)));

  const rawRanges: Array<[number, number]> = [];
  const headerEnd = findImportHeaderEnd(lines, headerImportLines);
  if (headerEnd >= 0) {
    rawRanges.push([0, headerEnd]);
  }
  rawRanges.push([
    Math.max(0, clampedStart - contextLines),
    Math.min(lines.length - 1, clampedEnd + contextLines),
  ]);

  const merged = mergeRanges(rawRanges);
  const isFull = merged.length === 1 && merged[0][0] === 0 && merged[0][1] === lines.length - 1;
  return {
    text: isFull ? lines.map((l, i) => `${i + 1}: ${l}`).join('\n') : renderNumberedRanges(lines, merged),
    scoped: !isFull,
  };
}

