import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { dirname, parse } from 'node:path';

export const hasCode = (error: unknown, code: string) => error instanceof Error && 'code' in error && error.code === code;
async function requireDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Trace parent must be a real directory.');
}

/** Creates `path` and its missing parents for this user only. Any symlink on the way is refused. */
export async function privateDirectory(path: string): Promise<void> {
  const missing: string[] = [];
  for (let current = path; current !== parse(current).root; current = dirname(current)) {
    try { await requireDirectory(current); }
    catch (error) { if (hasCode(error, 'ENOENT')) missing.push(current); else throw error; }
  }
  for (const directory of missing.reverse()) {
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (!hasCode(error, 'EEXIST')) throw error; }
    // Another process can win the race with something other than a directory.
    await requireDirectory(directory);
  }
  await chmod(path, 0o700);
}

/** Creates a new file for this user only. An existing file or symlink is refused. */
export async function writePrivateFile(path: string, content: string): Promise<void> {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(content); } finally { await file.close(); }
}
