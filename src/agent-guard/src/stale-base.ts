// Stale-base detection for git branch creation.
//
// A branch created from a local default branch (`main`, `master`, `dev` or
// `worktrunk.default-branch`) starts from whatever that branch held at the last
// update. In a repository with remotes that denies, unless the same command
// first brought the local branch up to date, or names a remote start-point.
//
// Whether that happened depends on the path the shell takes, so the check walks
// the command's control-flow tree with a set of possible worlds. Each world
// holds a directory, the HEAD of every worktree touched and the branches known
// to be fresh. A command splits a world into success and failure: `&&` follows
// the first, `||` the second and `;` both. Creation denies when any world
// reaching it has a stale base.
//
// HEAD moves and branch updates are files, so they outlive a subshell. The
// directory does not. A failed `cd` counts only for the `||` or `else` that
// handles it; a script that ignores it is read as if the directory exists.

import { isAbsolute, resolve } from "node:path";

import { parseGitInvocation, parseGitOperation, type GitInvocation, type GitOperation } from "./git-ops.ts";
import type { GitRepoInfo, GitRepoReader, GitRepoTarget } from "./git-repo.ts";
import type { Deny } from "./policy.ts";
import { isBypassed } from "./secret-paths.ts";
import { MAX_NESTING, mergeEnv, segmentFromArgv, shellQuote, type Segment } from "./shell.ts";
import { parseShellTree, type ShellNode } from "./shell-tree.ts";

export const STALE_BASE_BYPASS_VAR = "STALE_BASE_OK";
export const DEFAULT_BRANCH_NAMES: readonly string[] = ["main", "master", "dev"];

export interface StaleBaseContext {
  readonly cwd: string | undefined;
  readonly home: string;
  readonly readGitRepo: GitRepoReader;
}

type Env = ReadonlyMap<string, string>;

interface Head {
  /** The default branch HEAD sits on, or undefined for any other commit. */
  readonly base: string | undefined;
  readonly detached: boolean;
}

interface World {
  readonly cwd: string | undefined;
  /** Whether the last command succeeded. */
  readonly ok: boolean;
  /** Set after `exit`, `return` or `break`/`continue`, until the construct it leaves. */
  readonly halt: "exit" | "return" | "loop" | undefined;
  /** The last command was a `cd` that failed. */
  readonly lost: boolean;
  /** HEAD per worktree, where it differs from the file on disk. */
  readonly heads: ReadonlyMap<string, Head>;
  /** Default branches brought up to date, as `<repoId>\0<branch>`. */
  readonly fresh: ReadonlySet<string>;
}

const MAX_WORLDS = 64;
const MAX_STEPS = 20_000;
const LOOP_PASSES = 3;

const TOO_COMPLEX: Deny = {
  kind: "deny",
  policy: "policy_input",
  reason: "This command creates a git branch after more conditional steps than the guard follows. Run the branch creation as its own command.",
};

function either(world: World): World[] {
  return [{ ...world, ok: true }, { ...world, ok: false }];
}

function worldKey(world: World): string {
  return JSON.stringify([world.cwd, world.ok, world.halt, world.lost, [...world.heads], [...world.fresh]]);
}

/** A directory word as the shell would expand it, or undefined when that depends on unknown values. */
export function resolveDir(raw: string, cwd: string | undefined, home: string): string | undefined {
  // The repository root and the directory inside it find the same repository.
  if (/^(?:\$\(git rev-parse --show-toplevel\)|`git rev-parse --show-toplevel`)$/.test(raw)) return cwd;
  const variable = /^(?:~(?=\/|$)|\$(?:HOME|PWD)(?![A-Za-z0-9_])|\$\{(?:HOME|PWD)\}|\$\(pwd\)|`pwd`)/.exec(raw)?.[0];
  let path = raw;
  if (variable !== undefined) {
    const value = /PWD|pwd/.test(variable) ? cwd : home;
    if (value === undefined) return undefined;
    path = value + raw.slice(variable.length);
  }
  if (/[$`]|^~/.test(path)) return undefined;
  if (isAbsolute(path)) return resolve(path);
  return cwd === undefined ? undefined : resolve(cwd, path);
}

function cdTarget(argv: readonly string[], cwd: string | undefined, home: string): string | undefined {
  let i = 1;
  while (/^-[LPe@]+$/.test(argv[i] ?? "")) i += 1;
  if (argv[i] === "--") i += 1;
  const target = argv[i];
  if (target === undefined) return home;
  return target === "-" ? undefined : resolveDir(target, cwd, home);
}

export function resolveGitTarget(
  invocation: GitInvocation,
  env: Env,
  cwd: string | undefined,
  home: string,
): GitRepoTarget {
  let dir = cwd;
  for (const path of invocation.chdirPaths) dir = resolveDir(path, dir, home);
  const gitDir = invocation.gitDirFlag ?? env.get("GIT_DIR");
  return { cwd: dir, gitDir: gitDir ? resolveDir(gitDir, dir, home) : undefined };
}

function defaultBranches(repo: GitRepoInfo): readonly string[] {
  return repo.worktrunkDefaultBranch === undefined
    ? DEFAULT_BRANCH_NAMES
    : [...DEFAULT_BRANCH_NAMES, repo.worktrunkDefaultBranch];
}

/** The default branch a revision names exactly; `HEAD~2` and the like name an older commit on purpose. */
function baseOf(revision: string | undefined, repo: GitRepoInfo, head: Head): string | undefined {
  const name = (revision ?? "HEAD")
    .replace(/(?:~0+|\^0+|\^\{(?:commit)?\}|@\{0+\})+$/, "")
    .replace(/^(?:refs\/)?heads\//, "");
  if (name === "" || name === "HEAD" || name === "@") return head.base;
  return defaultBranches(repo).includes(name) ? name : undefined;
}

/** Whether a revision is the remote counterpart of a local branch. */
function tracksRemote(revision: string, branch: string, repo: GitRepoInfo): boolean {
  if (revision === "FETCH_HEAD") return true;
  const upstream = /^(.*)@\{(?:u|upstream)\}$/i.exec(revision)?.[1];
  if (upstream !== undefined) return ["", "HEAD", branch].includes(upstream);
  const name = revision.replace(/^(?:refs\/)?remotes\//, "");
  return repo.remotes.some((remote) => name === `${remote}/${branch}`);
}

type Move = Extract<GitOperation, { kind: "move" }>;

/** Where HEAD lands, or undefined when the target is not a revision (`git checkout file.txt`). */
function landing(move: Move, repo: GitRepoInfo, head: Head): Head | undefined {
  const { target } = move;
  if (target === "-" || target.startsWith("@{-")) {
    // The previous branch is not tracked. Away from a default branch, assume it was one.
    const previous = head.base === undefined ? defaultBranches(repo).findLast((name) => repo.hasRef(`refs/heads/${name}`)) : undefined;
    return { base: previous, detached: false };
  }
  const base = baseOf(target, repo, head);
  if (move.detach) return { base, detached: true };
  if (target === "HEAD" || target === "@") return head;
  if (repo.hasRef(`refs/heads/${target}`)) return { base, detached: false };
  // git creates a missing local branch from its remote namesake.
  if (repo.remotes.some((remote) => repo.hasRef(`refs/remotes/${remote}/${target}`))) {
    return { base: undefined, detached: false };
  }
  const revision = base !== undefined
    || /[~^:]|@\{|^[0-9a-f]{7,64}$|^(?:FETCH|ORIG)_HEAD$/.test(target)
    || ["refs/tags/", "refs/remotes/"].some((prefix) => repo.hasRef(prefix + target))
    || (target.startsWith("refs/") && repo.hasRef(target));
  return revision || !move.paths ? { base, detached: true } : undefined;
}

interface StaleCreation {
  readonly base: string;
  readonly repo: GitRepoInfo;
  readonly invocation: GitInvocation;
  readonly operation: Extract<GitOperation, { kind: "create" }>;
  readonly target: GitRepoTarget;
}

function staleBaseDeny(creation: StaleCreation, callerCwd: string | undefined): Deny {
  const { base, repo, invocation, operation, target } = creation;
  const only = repo.remotes.length === 1 ? { remote: repo.remotes[0]!, branch: base } : undefined;
  const upstream = repo.upstreams.get(base) ?? only;
  const git = [
    "git",
    ...(target.cwd === undefined || target.cwd === callerCwd ? [] : ["-C", target.cwd]),
    ...(target.gitDir === undefined ? [] : ["--git-dir", target.gitDir]),
    ...invocation.globals,
  ];
  let advice = `Fetch the remote that holds the current \`${base}\`, then create the branch with that remote ref as an explicit start-point. `;
  if (upstream) {
    const start = `${upstream.remote}/${upstream.branch}`;
    const fetch = [...git, "fetch", upstream.remote, upstream.branch];
    const create = [...git, invocation.subcommand, ...operation.withStart(start)];
    // An unexpanded `$name` would be quoted into a literal, so show no command for it.
    if (![...fetch, ...create].some((word) => /[$`]/.test(word))) {
      const command = [fetch, create].map((words) => words.map(shellQuote).join(" ")).join(" && ");
      advice = `Fetch and branch from the remote ref instead: \`${command}\`. `;
    }
  }
  return {
    kind: "deny",
    policy: "git_stale_base",
    reason:
      `Blocked creating branch ${shellQuote(operation.branch)} from potentially stale local \`${base}\`. ${advice}`
      + `For offline work or an intentional local base, re-run with \`${STALE_BASE_BYPASS_VAR}=1\`.`,
    bypass: STALE_BASE_BYPASS_VAR,
  };
}

class Walker {
  denial: Deny | undefined;
  exhausted = false;
  private steps = 0;
  /** Shell functions being run. */
  private calls = 0;
  private readonly ctx: StaleBaseContext;
  private readonly functions = new Map<string, ShellNode>();
  private readonly trees = new Map<string, ShellNode>();
  private readonly repos = new Map<string, GitRepoInfo | undefined>();

  constructor(ctx: StaleBaseContext) {
    this.ctx = ctx;
  }

  source(text: string, worlds: readonly World[], env: Env, depth: number): World[] {
    // decide() already denies commands nested past MAX_NESTING.
    if (depth > MAX_NESTING) return [...worlds];
    let root = this.trees.get(text);
    if (!root) {
      const tree = parseShellTree(text);
      if (tree.tooDeep) this.exhausted = true;
      root = tree.root;
      this.trees.set(text, root);
    }
    return this.run(root, worlds, env, depth);
  }

  private unique(worlds: readonly World[]): World[] {
    const distinct = [...new Map(worlds.map((world) => [worldKey(world), world])).values()];
    if (distinct.length > MAX_WORLDS) this.exhausted = true;
    return distinct.slice(0, MAX_WORLDS);
  }

  /** Run a node in every world that has not halted. */
  private run(node: ShellNode, worlds: readonly World[], env: Env, depth: number): World[] {
    if (this.exhausted || this.denial) return [...worlds];
    const halted = worlds.filter((world) => world.halt);
    const live = worlds.filter((world) => !world.halt);
    return live.length === 0 ? halted : this.unique([...halted, ...this.step(node, live, env, depth)]);
  }

  private step(node: ShellNode, worlds: readonly World[], env: Env, depth: number): World[] {
    const run = (next: ShellNode, from: readonly World[]): World[] => this.run(next, from, env, depth);
    /** Run `next` in the worlds that qualify and keep the others as they are. */
    const runWhere = (next: ShellNode, from: readonly World[], when: (world: World) => boolean): World[] => [
      ...from.filter((world) => !world.halt && !when(world)),
      ...run(next, from.filter((world) => world.halt || when(world))),
    ];
    switch (node.kind) {
      case "simple":
        return worlds.flatMap((world) => this.command(node.segment, world, env, depth));
      case "list":
        return node.items.reduce<World[]>(
          (current, item) => run(item, current.filter((world) => !world.lost)),
          worlds.map((world) => ({ ...world, lost: false })),
        );
      case "and":
        return runWhere(node.right, run(node.left, worlds), (world) => world.ok);
      case "or":
        return runWhere(node.right, run(node.left, worlds), (world) => !world.ok);
      case "not":
        return run(node.body, worlds).map((world) => (world.halt ? world : { ...world, ok: !world.ok }));
      case "subshell":
        return worlds.flatMap((world) => this.isolated(world, (inner) => run(node.body, inner)));
      case "background":
        // It may finish at any later point, or never.
        return worlds.flatMap((world) =>
          [world, ...this.isolated(world, (inner) => run(node.body, inner))].map((after) => ({ ...after, ok: true })));
      case "pipeline":
        return worlds.flatMap((world) => {
          // Parts run at once, and only the last one's status is seen.
          let reached: readonly World[] = [world];
          for (const part of node.parts.slice(0, -1)) {
            reached = this.unique([...reached, ...reached.flatMap((from) => this.isolated(from, (inner) => run(part, inner)))]);
          }
          return reached.flatMap((from) => this.isolated(from, (inner) => run(node.parts.at(-1)!, inner)));
        });
      case "if": {
        const tested = run(node.condition, worlds);
        // run() passes halted worlds through, so they need sending down one arm only.
        const skipped = tested.filter((world) => !world.halt && !world.ok);
        return [
          ...run(node.body, tested.filter((world) => world.halt || world.ok)),
          ...(node.otherwise ? run(node.otherwise, skipped) : skipped.map((world) => ({ ...world, ok: true }))),
        ];
      }
      case "loop": {
        let reached: readonly World[] = worlds;
        for (let pass = 0; pass < LOOP_PASSES; pass += 1) {
          const after = run(node.body, run(node.head, reached));
          reached = this.unique([
            ...reached,
            ...after.map((world) => (world.halt === "loop" ? { ...world, halt: undefined } : world)),
          ]);
        }
        return reached.flatMap((world) => (world.halt ? [world] : either(world)));
      }
      case "case": {
        const tested = run(node.head, worlds);
        return [...tested, ...node.arms.flatMap((arm) => run(arm, tested))];
      }
      case "function":
        this.functions.set(node.name, node.body);
        return worlds.map((world) => ({ ...world, ok: true }));
    }
  }

  /** Run in a child shell: files it changes stay changed, its directory and `exit` do not. */
  private isolated(world: World, body: (worlds: readonly World[]) => World[]): World[] {
    return body([world]).map((after) => ({ ...after, cwd: world.cwd, halt: undefined, lost: false }));
  }

  private command(segment: Segment, start: World, inherited: Env, depth: number): World[] {
    this.steps += 1;
    if (this.steps > MAX_STEPS) this.exhausted = true;
    if (this.exhausted) return [start];

    let worlds: World[] = [{ ...start, lost: false }];
    for (const text of segment.substitutions) {
      worlds = worlds.flatMap((world) =>
        this.isolated(world, (inner) => this.source(text, inner, inherited, depth + 1)));
    }
    if (segment.argv.length === 0 && segment.nested.length === 0) {
      // A bare assignment reports the status of its last substitution.
      return segment.substitutions.length > 0 ? worlds : worlds.map((world) => ({ ...world, ok: true }));
    }
    const env = mergeEnv(inherited, segment.env);
    return worlds.flatMap((world) => {
      const cwd = segment.chdir.reduce<string | undefined>((dir, path) => resolveDir(path, dir, this.ctx.home), world.cwd);
      const after = this.invoke(segment, { ...world, cwd }, env, depth);
      return segment.chdir.length === 0 ? after : after.map((next) => ({ ...next, cwd: world.cwd }));
    });
  }

  private invoke(segment: Segment, world: World, env: Env, depth: number): World[] {
    const [name = "", operand] = segment.argv;
    if (segment.nested.length > 0) return this.nested(segment, world, env, depth);
    const body = this.functions.get(name);
    if (body) {
      if (depth >= MAX_NESTING) return either(world);
      this.calls += 1;
      const after = this.run(body, [world], env, depth + 1);
      this.calls -= 1;
      return after.map((next) => (next.halt === "return" ? { ...next, halt: undefined } : next));
    }
    switch (name) {
      case "cd":
        return [
          { ...world, ok: true, cwd: cdTarget(segment.argv, world.cwd, this.ctx.home) },
          { ...world, ok: false, lost: true },
        ];
      case "exit":
      case "return": {
        const halted: World = { ...world, ok: operand === undefined ? world.ok : operand === "0", halt: name };
        // Outside a function zsh stops at `return`, while bash reports an error and carries on.
        return name === "return" && this.calls === 0 ? [halted, { ...world, ok: false }] : [halted];
      }
      case "break":
      case "continue":
        return [{ ...world, ok: true, halt: "loop" }];
      default:
        return this.git(segment.argv, world, env);
    }
  }

  private nested(segment: Segment, world: World, env: Env, depth: number): World[] {
    let worlds: World[] = [world];
    for (const nested of segment.nested) {
      if (nested.kind === "argv") {
        // find and xargs run their command any number of times, including none.
        const inner = segmentFromArgv(nested.argv);
        const after = depth >= MAX_NESTING ? [] : worlds.flatMap((from) =>
          this.isolated(from, (isolated) => isolated.flatMap((next) => this.command(inner, next, env, depth + 1))));
        worlds = this.unique([...worlds, ...after].flatMap(either));
      } else if (segment.argv[0] === "eval") {
        worlds = this.source(nested.text, worlds, env, depth + 1);
      } else {
        worlds = worlds.flatMap((from) =>
          this.isolated(from, (inner) => this.source(nested.text, inner, env, depth + 1)));
      }
    }
    return worlds;
  }

  private repo(target: GitRepoTarget): GitRepoInfo | undefined {
    const key = `${target.cwd ?? ""}\0${target.gitDir ?? ""}`;
    if (!this.repos.has(key)) this.repos.set(key, this.ctx.readGitRepo(target));
    return this.repos.get(key);
  }

  private git(argv: readonly string[], world: World, env: Env): World[] {
    const invocation = parseGitInvocation(argv);
    const operation = invocation && parseGitOperation(invocation.subcommand, invocation.args);
    if (!operation) return either(world);
    const target = resolveGitTarget(invocation, env, world.cwd, this.ctx.home);
    const repo = this.repo(target);
    if (!repo) return either(world);

    const head: Head = world.heads.get(repo.worktreeId) ?? {
      base: repo.headBranch && baseOf(`refs/heads/${repo.headBranch}`, repo, { base: undefined, detached: true }),
      detached: repo.headBranch === undefined,
    };
    const freshKey = (branch: string): string => `${repo.repoId}\0${branch}`;
    const succeed = (next: Head, updated: readonly string[] = []): World[] => [
      {
        ...world,
        ok: true,
        heads: new Map(world.heads).set(repo.worktreeId, next),
        fresh: new Set([...world.fresh, ...updated.filter((name) => defaultBranches(repo).includes(name)).map(freshKey)]),
      },
      { ...world, ok: false },
    ];

    switch (operation.kind) {
      case "move": {
        const next = landing(operation, repo, head);
        return next ? succeed(next) : either(world);
      }
      case "orphan":
        return succeed({ base: undefined, detached: false });
      case "fetch":
        return succeed(head, operation.branches);
      case "sync": {
        const { base, detached } = head;
        const synced = base !== undefined && !detached && (operation.from === undefined || tracksRemote(operation.from, base, repo));
        return succeed(head, synced ? [base] : []);
      }
      case "create": {
        const { branch, start } = operation;
        if (operation.implicit && repo.hasRef(`refs/heads/${branch}`)) return either(world);
        const base = baseOf(start, repo, head);
        if (
          base !== undefined
          && repo.remotes.length > 0
          && !world.fresh.has(freshKey(base))
          && !isBypassed(env, STALE_BASE_BYPASS_VAR)
        ) {
          this.denial ??= staleBaseDeny({ base, repo, invocation, operation, target }, this.ctx.cwd);
        }
        const created: Head = { base: defaultBranches(repo).includes(branch) ? branch : undefined, detached: false };
        const updated = start !== undefined && tracksRemote(start, branch, repo) ? [branch] : [];
        return succeed(operation.movesHead ? created : head, updated);
      }
    }
  }
}

/** Whether a command may create a branch, so the walk is worth running. */
export function createsBranch(argv: readonly string[]): boolean {
  const invocation = parseGitInvocation(argv);
  return invocation !== undefined && parseGitOperation(invocation.subcommand, invocation.args)?.kind === "create";
}

export function checkStaleBase(command: string, ctx: StaleBaseContext): Deny | undefined {
  const walker = new Walker(ctx);
  const start: World = {
    cwd: ctx.cwd, ok: true, halt: undefined, lost: false, heads: new Map(), fresh: new Set(),
  };
  walker.source(command, [start], new Map(), 0);
  return walker.denial ?? (walker.exhausted ? TOO_COMPLEX : undefined);
}
