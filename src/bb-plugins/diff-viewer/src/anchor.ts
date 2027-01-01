// Pure: find a linked file and line in a diff that may have changed since the link was written.
import type { Anchor } from '../contracts.ts';
import type { Hunk, HunkLine, RowLayout } from './hunks.ts';

export interface Located {
  side: 'old' | 'new';
  line: number;
  /** Found by its text, by its text without the indentation, by its number, or only near its number because the diff does not show that line. */
  match: 'exact' | 'trimmed' | 'line' | 'near';
}

const kinds = ['add', 'del', 'context'] as const;
const place = (line: HunkLine): { side: 'old' | 'new'; line: number } | null =>
  line.newLine !== null ? { side: 'new', line: line.newLine } : line.oldLine !== null ? { side: 'old', line: line.oldLine } : null;

function nearest(places: { side: 'old' | 'new'; line: number }[], line: number | null) {
  const distance = (at: { line: number }) => line === null ? 0 : Math.abs(at.line - line);
  return places.reduce<{ side: 'old' | 'new'; line: number } | null>((best, at) => best && distance(best) <= distance(at) ? best : at, null);
}

/** Exact text first, then text without its indentation, then the line number. */
export function locate(hunks: readonly Hunk[], { line, text }: Pick<Anchor, 'line' | 'text'>): Located | null {
  const lines = hunks.flat();
  const wanted = text?.trim();
  if (text && wanted) {
    for (const match of ['exact', 'trimmed'] as const) {
      for (const kind of kinds) {
        const same = lines.filter(at => at.kind === kind && (match === 'exact' ? at.text === text : at.text.trim() === wanted));
        const found = nearest(same.flatMap(at => place(at) ?? []), line);
        if (found) return { ...found, match };
      }
    }
  }
  if (line === null) return null;
  const current = lines.filter(at => at.newLine !== null);
  const found = nearest((current.length ? current : lines).flatMap(at => place(at) ?? []), line);
  return found && { ...found, match: found.line === line ? 'line' : 'near' };
}

/** Whether a line found in part of a patch is the linked one for certain. Otherwise the rest of the patch can hold a better match. */
export const certain = (at: Located, { line, text }: Pick<Anchor, 'line' | 'text'>) =>
  at.line === line && at.match === (text?.trim() ? 'exact' : 'line');

export function rowOf(layout: RowLayout, at: Located): number | null {
  const row = layout.rows.findIndex(candidate => (at.side === 'new' ? candidate.newLine : candidate.oldLine) === at.line);
  return row < 0 ? null : row;
}

export function findFile<T extends { path: string; oldPath: string | null }>(files: readonly T[], wanted: string): T | null {
  const path = wanted.replace(/^\.\//, '');
  const exact = files.find(file => file.path === path) ?? files.find(file => file.oldPath === path);
  if (exact) return exact;
  const ending = files.filter(file => file.path.endsWith(`/${path}`));
  return ending.length === 1 ? ending[0]! : null;
}
