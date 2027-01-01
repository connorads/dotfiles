import type { Dirt } from '../contracts.ts';

/** Compact age: "now", "42s", "5m", "3h", "6d", then a date. */
export function age(unixSeconds: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.round(now / 1000 - unixSeconds));
  if (seconds < 10) return 'now';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d`;
  const date = new Date(unixSeconds * 1000);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: '2-digit' }) });
}

/** The same age as a phrase: "just now" for the first minute, "5m ago", then the date alone. */
export function ago(unixSeconds: number, now = Date.now()): string {
  if (now / 1000 - unixSeconds < 60) return 'just now';
  const text = age(unixSeconds, now);
  return /^\d+[mhd]$/.test(text) ? `${text} ago` : text;
}

export function splitPath(path: string): { dir: string; name: string } {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  const slash = trimmed.lastIndexOf('/');
  return slash < 0 ? { dir: '', name: path } : { dir: trimmed.slice(0, slash + 1), name: path.slice(slash + 1) };
}

export function plural(count: number, word: string, many = `${word}s`) { return `${count} ${count === 1 ? word : many}`; }

/** Characters each side of a list's line counts needs, sign included, so the figures line up from row to row. */
export function countColumns(files: readonly { added: number | null; removed: number | null }[]): { added: number; removed: number } {
  const width = (counts: (number | null)[]) => Math.max(0, ...counts.map(count => count ? String(count).length + 1 : 0));
  return { added: width(files.map(file => file.added)), removed: width(files.map(file => file.removed)) };
}

/**
 * Keys whose value is new or different since the previous render, for a one-off
 * highlight. The first render has no previous state, so nothing is fresh.
 */
export function freshKeys(previous: ReadonlyMap<string, string> | null, next: ReadonlyMap<string, string>): Set<string> {
  if (!previous) return new Set();
  return new Set([...next].filter(([key, value]) => previous.get(key) !== value).map(([key]) => key));
}

const compactCount = (count: number) => count > 999 ? '999+' : String(count);

export function describeDirt(dirt: Dirt): { text: string; title: string; danger: boolean } {
  const { files, conflicted, operation } = dirt;
  const areas = (['conflicted', 'staged', 'unstaged', 'untracked'] as const)
    .filter(area => dirt[area] > 0).map(area => `${dirt[area]} ${area}`);
  const summary = `${plural(files, 'uncommitted file')} (${areas.join(', ')})`;
  const warning = 'Archiving the last thread schedules removal of this worktree and its uncommitted work.';
  if (operation) {
    const name = operation.charAt(0).toUpperCase() + operation.slice(1);
    const label = operation === 'cherry-pick' ? 'Pick' : name;
    return {
      text: files ? `${label} · ${compactCount(files)}` : label,
      title: `${name} in progress${files ? `, ${summary}` : ''}. ${warning}`,
      danger: true,
    };
  }
  return {
    text: conflicted ? (conflicted > 999 ? '999+ conflicts' : plural(conflicted, 'conflict')) : `${compactCount(files)} dirty`,
    title: `${summary}. ${warning}`,
    danger: conflicted > 0,
  };
}

function decodeSegment(segment: string): string {
  try { return decodeURIComponent(segment); } catch { return segment; }
}

/** Extract owner and repository name from a GitHub pull request URL. */
export function parsePullRequestRepo(url: string): { owner: string; repo: string } | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length < 4 || parts[2].toLowerCase() !== 'pull' || !/^\d+$/.test(parts[3])) return null;
  const owner = decodeSegment(parts[0]);
  const repo = decodeSegment(parts[1]);
  return owner && repo ? { owner, repo } : null;
}
