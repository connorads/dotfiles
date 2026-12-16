import { lstatSync, mkdtempSync, realpathSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** A private per-session temp directory, identified by inode so disposal never removes a replacement. */
export interface SessionTmpDir {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
}

export type SessionTmpResult =
  | { readonly ok: true; readonly dir: SessionTmpDir }
  | { readonly ok: false; readonly reason: string };

export type DisposeResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const PREFIX = "pi-sandbox-";

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ownershipProblem(stats: Stats): string | null {
  if (stats.isSymbolicLink() || !stats.isDirectory()) return "not a real directory";
  const uid = process.getuid?.();
  if (uid !== undefined && stats.uid !== uid) return `owned by uid ${stats.uid}`;
  if ((stats.mode & 0o777) !== 0o700) return `mode ${(stats.mode & 0o777).toString(8)} is not 700`;
  return null;
}

/** Creates `<parent>/pi-sandbox-XXXXXX` with mode 0700 and records its identity. */
export function createSessionTmpDir(parent: string = tmpdir()): SessionTmpResult {
  let created: string;
  try {
    created = realpathSync(mkdtempSync(path.join(parent, PREFIX)));
  } catch (err) {
    return { ok: false, reason: `could not create session temp dir: ${describeError(err)}` };
  }
  const stats = lstatSync(created);
  const problem = ownershipProblem(stats);
  if (problem) return { ok: false, reason: `session temp dir ${created} ${problem}` };
  return { ok: true, dir: { path: created, dev: stats.dev, ino: stats.ino } };
}

/**
 * Removes the session temp dir only if it is still the directory that was
 * created (same device and inode, owned, 0700). Symlinks inside are unlinked,
 * never followed. Missing directories count as already disposed.
 */
export function disposeSessionTmpDir(dir: SessionTmpDir): DisposeResult {
  let stats: Stats;
  try {
    stats = lstatSync(dir.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
    return { ok: false, reason: describeError(err) };
  }
  if (stats.dev !== dir.dev || stats.ino !== dir.ino) {
    return { ok: false, reason: `session temp dir ${dir.path} was replaced; not removing it` };
  }
  const problem = ownershipProblem(stats);
  if (problem) return { ok: false, reason: `session temp dir ${dir.path} ${problem}; not removing it` };
  try {
    rmSync(dir.path, { recursive: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: describeError(err) };
  }
}
