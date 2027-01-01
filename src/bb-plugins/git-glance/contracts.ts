import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { pickSchema } from './src/recent-picks.ts';

const operationSchema = z.enum(['bisect', 'cherry-pick', 'merge', 'rebase', 'revert']);
const area = z.enum(['conflicted', 'staged', 'unstaged', 'untracked']);
const change = z.object({
  path: z.string(), origPath: z.string().nullable(), area,
  code: z.enum(['A', 'C', 'D', 'M', 'R', 'T', 'U', '?']),
  added: z.number().nullable(), removed: z.number().nullable(),
});
const commit = z.object({
  sha: z.string(), parents: z.array(z.string()), author: z.string(), time: z.number(), subject: z.string(),
  refs: z.array(z.object({ name: z.string(), kind: z.enum(['head', 'local', 'remote', 'tag']) })),
  unpushed: z.boolean(),
});
export const snapshotSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }),
  z.object({
    kind: z.enum(['repo', 'dotfiles']),
    name: z.string(),
    branch: z.object({
      head: z.string().nullable(), oid: z.string().nullable(), upstream: z.string().nullable(),
      ahead: z.number(), behind: z.number(),
    }),
    operation: operationSchema.nullable(),
    /** Newest first; `index` is its current `stash@{n}`. */
    stashes: z.array(z.object({ sha: z.string(), index: z.number(), subject: z.string(), time: z.number() })),
    remotes: z.array(z.string()),
    changes: z.array(change),
    /** Changes past the display cap, which the list omits. */
    hidden: z.number(),
    commits: z.array(commit),
  }),
]);
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Repo = Extract<Snapshot, { kind: 'repo' | 'dotfiles' }>;
export type Change = z.infer<typeof change>;
export type Commit = z.infer<typeof commit>;

const opKind = z.enum(['fetch', 'pull', 'push']);
const stashSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
/** Every mutating action, so each shares one lifecycle: one at a time, progress, a result. */
const opRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('stage'), path: z.string().min(1), area: z.enum(['unstaged', 'untracked']) }),
  z.object({ kind: z.literal('unstage'), path: z.string().min(1) }),
  z.object({ kind: z.literal('create-commit'), message: z.string().min(1).max(65536), head: z.string().nullable(), index: z.string() }),
  z.object({ kind: z.literal('fetch') }), z.object({ kind: z.literal('pull') }), z.object({ kind: z.literal('push') }),
  /** `track`: create a local branch from the remote branch `branch` names. */
  z.object({ kind: z.literal('switch'), branch: z.string().min(1), track: z.boolean() }),
  /** Stashes are named by sha, never `stash@{n}`, which shifts as others are dropped. */
  z.object({ kind: z.literal('stash-apply'), sha: stashSha }),
  z.object({ kind: z.literal('stash-pop'), sha: stashSha }),
  z.object({ kind: z.literal('stash-drop'), sha: stashSha }),
  /** Throw away one file's unstaged edits, or move an untracked path to the Trash. */
  z.object({ kind: z.literal('discard'), path: z.string().min(1), area: z.enum(['unstaged', 'untracked']) }),
]);
export type OpRequest = z.infer<typeof opRequest>;
export const branchSchema = z.object({
  name: z.string(), kind: z.enum(['local', 'remote']), current: z.boolean(), upstream: z.string().nullable(),
  ahead: z.number(), behind: z.number(), gone: z.boolean(), time: z.number(), subject: z.string(),
});
export type Branch = z.infer<typeof branchSchema>;
const failure = z.object({
  reason: z.enum(['auth', 'cancelled', 'conflict', 'diverged', 'dirty', 'locked', 'network', 'no-remote', 'rejected', 'timeout', 'unknown']),
  message: z.string(),
});
export const fetchHealthSchema = z.object({
  lastSucceededAt: z.number().nullable(),
  failure: failure.nullable(),
});
export type FetchHealth = z.infer<typeof fetchHealthSchema>;
const progress = z.object({ phase: z.string(), percent: z.number().nullable() });
const opResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), summary: z.string() }),
  z.object({ ok: z.literal(false), failure }),
]);
const opBase = { id: z.string(), request: opRequest, origin: z.enum(['user', 'auto']), startedAt: z.number() };
export const opStateSchema = z.discriminatedUnion('status', [
  z.object({ ...opBase, status: z.literal('running'), progress: progress.nullable() }),
  z.object({ ...opBase, status: z.literal('succeeded'), summary: z.string(), finishedAt: z.number() }),
  z.object({ ...opBase, status: z.literal('failed'), failure, finishedAt: z.number() }),
]);
export type OpState = z.infer<typeof opStateSchema>;
export type OpKind = z.infer<typeof opKind>;
export type FailureReason = z.infer<typeof failure>['reason'];

const sha = z.string().regex(/^[0-9a-f]{4,64}$/);
/** A file's change either in the working tree (by area) or in one commit. */
const diffInput = {
  path: z.string(), origPath: z.string().nullable(),
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('work-tree'), area }),
    z.object({ kind: z.literal('commit'), sha }),
  ]),
};
export type DiffSource = z.infer<typeof diffInput.source>;
export const commitDetailSchema = z.object({
  sha: z.string(), parents: z.array(z.string()), subject: z.string(), body: z.string(),
  author: z.string(), authorEmail: z.string(), authoredAt: z.number(),
  committer: z.string(), committedAt: z.number(),
  files: z.array(z.object({
    path: z.string(), origPath: z.string().nullable(), code: z.enum(['A', 'C', 'D', 'M', 'R', 'T']),
    added: z.number().nullable(), removed: z.number().nullable(),
  })),
  /** Files past the display cap, which the list omits. */
  hidden: z.number(),
});
export type CommitDetail = z.infer<typeof commitDetailSchema>;
const diffOutput = z.object({ patch: z.string(), truncated: z.boolean(),
  images: z.object({ before: z.string().nullable(), after: z.string().nullable() }).optional(),
});
const root = z.string().min(1);
export const checkoutTargetSchema = z.object({ hostId: z.string().min(1), path: root });
const commitLookupSchema = z.object({
  matches: z.array(z.object({ root, sha })), unchecked: z.number().int().nonnegative(),
});
export type CommitLookup = z.infer<typeof commitLookupSchema>;

const folderList = z.object({
  root,
  base: root,
  home: root,
  parent: root.nullable(),
  dotfiles: z.boolean(),
  path: z.string(),
  repository: z.boolean(),
  repoKind: z.enum(['repo', 'dotfiles']).nullable(),
  folders: z.array(z.object({ name: z.string(), repository: z.boolean() })),
  worktrees: z.array(z.object({ path: root, branch: z.string().nullable() })),
});
export type FolderList = z.infer<typeof folderList>;
const repositoryList = z.object({ repositories: z.array(z.string()), truncated: z.boolean(), skipped: z.boolean().optional() });
export type RepositoryList = z.infer<typeof repositoryList>;
export const hostRepoSchema = z.object({
  path: root,
  label: z.string().min(1).optional(),
  source: z.enum(['recent', 'project']),
});
export type HostRepo = z.infer<typeof hostRepoSchema>;

export const reviewSchema = z.object({ head: z.string().nullable(), index: z.string(), count: z.number(), blocked: z.string().nullable(), draftKey: z.string() });
export type CommitReview = z.infer<typeof reviewSchema>;

const draftInput = { head: z.string().nullable(), index: z.string(), draftKey: z.string() };
const draftOutput = z.object({ message: z.string().min(1).max(8192) });

const count = z.number().int().nonnegative();
/** A path can contribute to both staged and unstaged, but only once to files. */
const dirtSchema = z.object({
  files: count, conflicted: count, staged: count, unstaged: count, untracked: count,
  operation: operationSchema.nullable(),
});
export type Dirt = z.infer<typeof dirtSchema>;
const workingFileSchema = z.object({ path: z.string(), signature: z.string() });
const workingStateSchema = z.object({
  kind: z.enum(['repo', 'dotfiles']),
  name: z.string(),
  root,
  files: z.array(workingFileSchema),
}).nullable();
export type WorkingFile = z.infer<typeof workingFileSchema>;
export type WorkingState = NonNullable<z.infer<typeof workingStateSchema>>;
const worktreeSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('unknown') }),
  z.object({ state: z.literal('clean') }),
  z.object({ state: z.literal('dirty'), dirt: dirtSchema }),
]);
export type Worktree = z.infer<typeof worktreeSchema>;
export const worktreeLimit = 200;
export const worktreeTag = (environmentId: string) => `worktree:${environmentId}`;

export const hostContract = defineRpcContract({
  dirt: { input: z.object({ root }), output: dirtSchema, experimental_retryable: true },
  workingState: { input: z.object({ root }), output: workingStateSchema, experimental_retryable: true },
  checkout: { input: z.object({ root }), output: z.object({ root }) },
  generateMessage: { input: z.object({ root, ...draftInput, model: z.string().min(1).max(200), executable: z.string().min(1).max(4096) }), output: draftOutput },
  folders: { input: z.object({ root, path: z.string() }), output: folderList },
  repositories: { input: z.object({ root, path: z.string() }), output: repositoryList },
  select: { input: z.object({ root, path: z.string(), worktree: root.optional() }), output: z.object({ root }) },
  /** Start watching (idempotent) and return the current snapshot. */
  watch: { input: z.object({ root }), output: snapshotSchema },
  unwatch: { input: z.object({ root }), output: z.object({}) },
  diff: { input: z.object({ root, ...diffInput }), output: diffOutput },
  commit: { input: z.object({ root, sha }), output: commitDetailSchema },
  findCommit: { input: z.object({ roots: z.array(root).max(128), sha }), output: commitLookupSchema },
  run: { input: z.object({ root, request: opRequest, opId: z.string() }), output: opResult },
  review: { input: z.object({ root }), output: reviewSchema },
  branches: { input: z.object({ root }), output: z.array(branchSchema) },
});
export const hostSignals = {
  snapshot: { payload: z.object({ root, snapshot: snapshotSchema }) },
  progress: { payload: z.object({ root, opId: z.string(), progress }) },
};

/**
 * The New thread screen has no thread, so its chip names the composer's picked
 * project instead. `threadId` fields carry either a thread ID or this subject.
 */
const projectPrefix = 'project:';
export const projectSubject = (projectId: string) => `${projectPrefix}${projectId}`;
export const subjectProject = (threadId: string) => threadId.startsWith(projectPrefix) ? threadId.slice(projectPrefix.length) : null;

const thread = { threadId: z.string().min(1) };
/** Identifies one app window's interest in one thread, for leases. */
const holder = { ...thread, clientId: z.string().min(1) };
export const rpcContract = defineRpcContract({
  worktrees: {
    input: z.object({ keys: z.array(z.string().min(1)).max(worktreeLimit) }),
    output: z.record(z.string(), worktreeSchema),
    keyTags: key => [worktreeTag(key)],
  },
  reviewTarget: { input: z.object({ ...thread, root }), output: checkoutTargetSchema },
  openCheckout: { input: checkoutTargetSchema.extend(thread), output: z.object({}) },
  generateMessage: { input: z.object({ ...thread, ...draftInput, requestId: z.string().min(1).max(100) }), output: draftOutput },
  cancelMessage: { input: z.object({ ...thread, requestId: z.string().min(1).max(100) }), output: z.object({}) },
  folders: { input: z.object({ ...thread, path: z.string() }), output: folderList },
  repositories: { input: z.object({ ...thread, path: z.string() }), output: repositoryList },
  recentPicks: { input: z.object(thread), output: z.object({ picks: z.array(pickSchema), host: z.array(hostRepoSchema) }) },
  select: { input: z.object({ ...thread, path: z.string().nullable(), worktree: root.optional() }), output: z.object({}) },
  watch: { input: z.object(holder), output: z.object({ root: root.nullable(), selected: z.boolean(), snapshot: snapshotSchema, op: opStateSchema.nullable(), fetch: fetchHealthSchema }) },
  unwatch: { input: z.object(holder), output: z.object({}) },
  diff: { input: z.object({ ...thread, ...diffInput }), output: diffOutput },
  commit: { input: z.object({ ...thread, sha }), output: commitDetailSchema },
  findCommit: { input: z.object({ ...thread, sha }), output: commitLookupSchema.extend({ hostId: z.string() }) },
  run: { input: z.object({ ...thread, root, request: opRequest, origin: z.enum(['user', 'auto']) }), output: z.object({ op: opStateSchema.nullable() }) },
  review: { input: z.object(thread), output: reviewSchema },
  branches: { input: z.object(thread), output: z.array(branchSchema) },
  cancel: { input: z.object({ ...thread, root }), output: z.object({}) },
});

/** Realtime payloads; BB broadcasts to every window, so each names its threads. */
export type SnapshotMessage = { threadIds: string[]; root: string; snapshot: Snapshot };
export type OpMessage = { threadIds: string[]; root: string; op: OpState; fetch: FetchHealth };
