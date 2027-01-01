// Pure: which untracked files a turn's trees hold, and what is said about the rest.

/** Untracked files over this, or past the count, are left out: logs and dumps would fill the record. */
export const untrackedBytes = 512 * 1024;
export const untrackedFiles = 2_000;

export interface Untracked {
  included: string[];
  /** Left out for their size. */
  large: string[];
  /** Left out because the count was reached. */
  surplus: string[];
}

/**
 * A file left out at the turn's start stays out, because there is nothing to compare it with.
 * Files that were in the start take the places first, so new files cannot push them out.
 */
export function chooseUntracked(files: readonly { path: string; size: number }[], start: Untracked | null): Untracked {
  const before = new Set(start?.included), out = new Set([...start?.large ?? [], ...start?.surplus ?? []]);
  const open = files.filter(file => !out.has(file.path));
  const small = open.filter(file => file.size <= untrackedBytes).map(file => file.path);
  const ordered = [...small.filter(path => before.has(path)), ...small.filter(path => !before.has(path))];
  return {
    included: ordered.slice(0, untrackedFiles),
    large: [...start?.large ?? [], ...open.filter(file => file.size > untrackedBytes).map(file => file.path)],
    surplus: [...start?.surplus ?? [], ...ordered.slice(untrackedFiles)],
  };
}

export function omittedNote({ large, surplus }: Untracked): string | null {
  const count = (paths: readonly string[], why: string) => paths.length ? [`${paths.length} untracked ${paths.length === 1 ? 'file' : 'files'} ${why}`] : [];
  const parts = [...count(large, 'over 512 KB'), ...count(surplus, `past the first ${untrackedFiles.toLocaleString('en-GB')}`)];
  return parts.length ? `Not compared: ${parts.join(' and ')}.` : null;
}
