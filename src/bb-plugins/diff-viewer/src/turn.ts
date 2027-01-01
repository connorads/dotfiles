// Host-side record of where a thread's latest turn started, for the "Last turn" scope.
//
// A turn's start is a git tree of the whole work tree. It is built with a copy of the index and its
// objects go to a private folder, so the repository's index, objects and refs never change.
//
// <store>/<thread>/turn.json                         the newest recorded start
// <store>/<thread>/objects-<generation>-<random>/    that start's objects
//   now-<tree>/                                      objects of one later read of the checkout
import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import type { TurnRef } from '../contracts.ts';
import { hold, keep, retire, serial } from './holds.ts';
import { git, mapLimited, resolveRepo, type Repo } from './repo.ts';
import { untrackedListArgv } from './scope.ts';
import { parseUntracked } from './stat.ts';
import { chooseUntracked, type Untracked } from './untracked.ts';

/** Records of threads that have been quiet this long are removed. */
const keepMs = 14 * 24 * 60 * 60_000;
/** Reads of the checkout kept for each turn, so a panel can still fetch a file from the diff it shows. */
const keptReads = 3;

const paths = z.array(z.string());
const recordSchema = z.object({
  /** Turns of a thread in order. A capture that finishes late never replaces a newer one. */
  generation: z.number().int(),
  /** The work tree's top level, as git names it. */
  cwd: z.string(),
  tree: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  /** The folder beside the record that holds the tree's own objects. */
  objects: z.string().regex(/^objects-\d+-[A-Za-z0-9]+$/),
  included: paths, large: paths, surplus: paths,
});
/** `objects` is an absolute path here. */
export type Turn = z.infer<typeof recordSchema>;
type WorkTree = Untracked & { tree: string };

const storeOf = (home: string) => join(home, '.cache', 'bb-diff-viewer', 'turns');
const folderOf = (home: string, threadId: string) => join(storeOf(home), createHash('sha256').update(threadId).digest('hex').slice(0, 32));
const recordName = 'turn.json';

export async function readTurn(home: string, threadId: string): Promise<Turn | null> {
  const folder = folderOf(home, threadId);
  const text = await readFile(join(folder, recordName), 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const record = recordSchema.parse(JSON.parse(text));
    return { ...record, objects: join(folder, record.objects) };
  } catch { return null; }
}

/** Use the recorded turn. A turn that starts meanwhile leaves its objects in place until `task` ends. */
export async function withTurn<T>(home: string, threadId: string, task: (turn: Turn | null) => Promise<T>): Promise<T> {
  // Read and held in one step, so publishing cannot retire the objects in between.
  const { turn, release } = await serial(folderOf(home, threadId), async () => {
    const found = await readTurn(home, threadId);
    return { turn: found, release: found && hold(found.objects) };
  });
  try { return await task(turn); } finally { await release?.(); }
}

const readFolder = (turn: Turn, tree: string) => join(turn.objects, `now-${tree}`);

/** Use an earlier read of the checkout, named by its tree, with the turn's start beside the repository's own objects. */
export async function withRead<T>(repo: Repo, turn: Turn, tree: string, task: (repo: Repo) => Promise<T>): Promise<T> {
  const folder = readFolder(turn, tree);
  const release = hold(folder);
  try { return await task({ ...repo, env: { GIT_ALTERNATE_OBJECT_DIRECTORIES: `${turn.objects}:${folder}` } }); } finally { await release(); }
}

/** Write the work tree as a tree object into `objects`. With `start`, a file left out matches the start, so it never reads as a change. */
async function writeWorkTree(repo: Repo, objects: string, start: Turn | null): Promise<WorkTree> {
  const pathOf = async (name: string) => resolve(repo.cwd, (await git(repo, ['rev-parse', '--git-path', name])).trimEnd());
  const [index, ownObjects] = await Promise.all([pathOf('index'), pathOf('objects')]);
  const scratch = await mkdtemp(join(objects, 'index-'));
  try {
    const copy = join(scratch, 'index');
    // Keeps the stat cache, so only changed files are read. A new repository has no index yet.
    await copyFile(index, copy).catch((cause: NodeJS.ErrnoException) => { if (cause.code !== 'ENOENT') throw cause; });
    const apart: Repo = {
      ...repo, select: [...repo.select, '-c', 'core.hooksPath=/dev/null', '-c', 'core.safecrlf=false'],
      env: { GIT_INDEX_FILE: copy, GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: start ? `${ownObjects}:${start.objects}` : ownObjects },
    };
    const updateIndex = async (args: string[], lines: readonly string[]) => {
      if (lines.length) await git(apart, ['update-index', '-z', ...args], [0], lines.map(line => `${line}\0`).join(''));
    };
    // The home checkout is all of ~; its untracked files are never scanned.
    const others = repo.kind === 'repo' ? parseUntracked(await git(repo, untrackedListArgv)) : [];
    const chosen = chooseUntracked(await mapLimited(others, 32,
      async ({ path }) => ({ path, size: await lstat(join(repo.cwd, path)).then(info => info.size, () => 0) })), start);
    await git(apart, ['add', '-u']);
    // --remove tolerates a file that vanished since the listing.
    await updateIndex(['--add', '--remove', '--stdin'], chosen.included);
    const omitted = [...chosen.large, ...chosen.surplus];
    if (start && omitted.length) {
      const entries = (await git(apart, ['ls-tree', '-r', '-z', start.tree])).split('\0').filter(Boolean);
      const atStart = new Map(entries.map(entry => [entry.slice(entry.indexOf('\t') + 1), entry]));
      // Mode 0 removes a path.
      await updateIndex(['--index-info'], omitted.map(path => atStart.get(path) ?? `0 ${'0'.repeat(start.tree.length)}\t${path}`));
    }
    return { tree: (await git(apart, ['write-tree'])).trim(), ...chosen };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** Read the checkout in its current state, and use the tree beside the turn's start. */
export async function compareNow<T>(repo: Repo, turn: Turn, task: (now: WorkTree, repo: Repo) => Promise<T>): Promise<T> {
  const fresh = await mkdtemp(join(turn.objects, 'fresh-'));
  try {
    const now = await writeWorkTree(repo, fresh, turn);
    return await withRead(repo, turn, now.tree, async both => {
      await serial(turn.objects, () => storeRead(turn, fresh, readFolder(turn, now.tree)));
      return task(now, both);
    });
  } finally { await rm(fresh, { recursive: true, force: true }); }
}

/** Keep a finished read as the newest, and retire the oldest ones. */
async function storeRead(turn: Turn, fresh: string, folder: string) {
  keep(folder);
  // An earlier read of the same content already has these objects.
  await rename(fresh, folder).catch((cause: NodeJS.ErrnoException) => { if (cause.code !== 'ENOTEMPTY' && cause.code !== 'EEXIST') throw cause; });
  await utimes(folder, new Date(), new Date());
  const reads = (await readdir(turn.objects)).filter(name => name.startsWith('now-')).map(name => join(turn.objects, name));
  const aged = await Promise.all(reads.map(async path => ({ path, at: await stat(path).then(info => info.mtimeMs, () => 0) })));
  for (const { path } of aged.sort((a, b) => b.at - a.at).slice(keptReads)) await retire(path);
}

/** Remove what this thread's earlier turns left, and other threads' old records. */
async function prune(home: string, folder: string, generation: number) {
  for (const name of await readdir(folder)) {
    // A newer capture may still be writing beside this one.
    if (name.startsWith('objects-') && Number(/^objects-(\d+)-/.exec(name)?.[1] ?? -1) < generation) await retire(join(folder, name));
  }
  const store = storeOf(home);
  for (const name of await readdir(store)) {
    const other = join(store, name);
    if (other === folder) continue;
    const info = await stat(other).catch(() => null);
    if (info && Date.now() - info.mtimeMs > keepMs) await rm(other, { recursive: true, force: true });
  }
}

/** Record the checkout as the start of a thread's turn. False when it is not a git work tree, or a newer turn is already recorded. */
export async function startTurn(root: string, home: string, { threadId, generation }: Pick<TurnRef, 'threadId' | 'generation'>): Promise<boolean> {
  const repo = await resolveRepo(root, home);
  if (!repo) return false;
  const folder = folderOf(home, threadId);
  // The objects hold file contents, so only this user may read them.
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const objects = await mkdtemp(join(folder, `objects-${generation}-`));
  const release = hold(objects);
  let published = false;
  try {
    const record: Turn = { generation, cwd: repo.cwd, objects: basename(objects), ...await writeWorkTree(repo, objects, null) };
    published = await serial(folder, async () => {
      const newest = await readTurn(home, threadId);
      if (newest && newest.generation >= generation) return false;
      const next = `${objects}.json`;
      await writeFile(next, JSON.stringify(record), { mode: 0o600 });
      // One rename, so a reader sees the old turn or the new one.
      await rename(next, join(folder, recordName));
      return true;
    });
  } finally {
    if (!published) await retire(objects);
    await release();
  }
  if (published) await prune(home, folder, generation);
  return published;
}
