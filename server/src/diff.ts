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
