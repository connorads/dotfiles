// Pure: a patch's lines, and the rows BB's diff component draws them on.
import type { DiffViewMode } from '@get-bb/plugin-sdk/app';

export interface HunkLine {
  kind: 'add' | 'del' | 'context';
  /** 1-based; null on the side the line does not exist on. */
  oldLine: number | null;
  newLine: number | null;
  text: string;
}
export type Hunk = readonly HunkLine[];

/** One drawn row. A hunk separator has neither line number. */
export interface Row { hunk: number; oldLine: number | null; newLine: number | null }

/** Changed rows with no context between them. */
export interface ChangeRun {
  first: number;
  last: number;
  additions: number;
  deletions: number;
  /** The run's first new line, or its first old line when it only removes. */
  line: number;
}
export interface RowLayout { rows: Row[]; runs: ChangeRun[] }

export function parseHunks(patch: string): Hunk[] {
  const hunks: HunkLine[][] = [];
  let oldLine = 0, newLine = 0;
  for (const line of patch.split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      hunks.push([]);
      continue;
    }
    const hunk = hunks.at(-1);
    const text = line.slice(1);
    if (!hunk) continue;
    if (line.startsWith('+')) hunk.push({ kind: 'add', oldLine: null, newLine: newLine++, text });
    else if (line.startsWith('-')) hunk.push({ kind: 'del', oldLine: oldLine++, newLine: null, text });
    else if (line.startsWith(' ')) hunk.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text });
  }
  return hunks;
}

/** Split view pairs the nth removal of a run with its nth addition on one row. */
export function layoutRows(hunks: readonly Hunk[], view: DiffViewMode): RowLayout {
  const rows: Row[] = [];
  const runs: ChangeRun[] = [];
  hunks.forEach((lines, hunk) => {
    rows.push({ hunk, oldLine: null, newLine: null });
    let dels: number[] = [], adds: number[] = [];
    const flush = () => {
      const line = adds[0] ?? dels[0];
      if (line === undefined) return;
      const first = rows.length;
      if (view === 'split') {
        for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push({ hunk, oldLine: dels[i] ?? null, newLine: adds[i] ?? null });
      } else {
        for (const oldLine of dels) rows.push({ hunk, oldLine, newLine: null });
        for (const newLine of adds) rows.push({ hunk, oldLine: null, newLine });
      }
      runs.push({ first, last: rows.length - 1, additions: adds.length, deletions: dels.length, line });
      dels = [];
      adds = [];
    };
    for (const { kind, oldLine, newLine } of lines) {
      if (kind === 'del' && oldLine !== null) dels.push(oldLine);
      else if (kind === 'add' && newLine !== null) adds.push(newLine);
      else { flush(); rows.push({ hunk, oldLine, newLine }); }
    }
    flush();
  });
  return { rows, runs };
}
