// What a git command does to branches and HEAD, read from its argv.

import { basename } from "node:path";

import { commandName } from "./shell.ts";

export interface GitInvocation {
  readonly chdirPaths: readonly string[];
  readonly gitDirFlag: string | undefined;
  /** Global options other than `-C` and `--git-dir`, as typed. */
  readonly globals: readonly string[];
  readonly subcommand: string;
  readonly args: readonly string[];
}

export type GitOperation =
  /** Creates (or resets) a branch from `start`, or from HEAD when undefined. */
  | {
    readonly kind: "create";
    readonly branch: string;
    readonly start: string | undefined;
    /** Checkout and switch also move HEAD onto the new branch. */
    readonly movesHead: boolean;
    /** `worktree add <path>` with no branch named: it creates one only when `branch` does not exist yet. */
    readonly implicit: boolean;
    /** The same arguments with another start-point. */
    readonly withStart: (start: string) => readonly string[];
  }
  /** Moves HEAD. `paths`: the target may be a file instead of a revision. */
  | { readonly kind: "move"; readonly target: string; readonly detach: boolean; readonly paths: boolean }
  /** Moves HEAD to an unborn branch. */
  | { readonly kind: "orphan" }
  /** Brings the current branch up to `from`, or to its upstream when undefined. */
  | { readonly kind: "sync"; readonly from: string | undefined }
  /** Updates local branches from same-named remote ones (`fetch origin main:main`). */
  | { readonly kind: "fetch"; readonly branches: readonly string[] };

const GLOBAL_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-c",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
]);

export function parseGitInvocation(argv: readonly string[]): GitInvocation | undefined {
  if (commandName(argv[0]) !== "git") return undefined;
  const chdirPaths: string[] = [];
  const globals: string[] = [];
  let gitDirFlag: string | undefined;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (["-h", "--help", "-v", "--version", "--"].includes(arg)) return undefined;
    if (arg === "-C") chdirPaths.push(argv[++i] ?? "");
    else if (arg === "--git-dir") gitDirFlag = argv[++i];
    else if (arg.startsWith("--git-dir=")) gitDirFlag = arg.slice("--git-dir=".length);
    else if (GLOBAL_VALUE_OPTS.has(arg)) globals.push(arg, argv[++i] ?? "");
    else if (arg.startsWith("-")) globals.push(arg);
    else return { chdirPaths, gitDirFlag, globals, subcommand: arg, args: argv.slice(i + 1) };
  }
  return undefined;
}

interface OptionSpec {
  /** Long options the caller acts on, plus exact names that would otherwise read as a prefix of one. */
  readonly longs: readonly string[];
  /** Long and short options that take the next word as their value. */
  readonly values: ReadonlySet<string>;
}

interface ParsedArgs {
  /** Options by full name, with their value ("" for a bare flag). */
  readonly options: ReadonlyMap<string, string>;
  /** Words before `--`, with their index in the arguments. */
  readonly positionals: ReadonlyArray<{ readonly text: string; readonly index: number }>;
  readonly afterDashes: ReadonlyArray<{ readonly text: string; readonly index: number }>;
  /** Index of `--`, or the argument count. */
  readonly end: number;
}

/** Parse arguments as git's parse-options does, including unambiguous long-option prefixes. */
function parseArgs(args: readonly string[], spec: OptionSpec): ParsedArgs {
  const options = new Map<string, string>();
  const positionals: Array<{ text: string; index: number }> = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      const afterDashes = args.slice(i + 1).map((text, k) => ({ text, index: i + 1 + k }));
      return { options, positionals, afterDashes, end: i };
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push({ text: arg, index: i });
    } else if (arg.startsWith("--")) {
      const [typed = ""] = arg.split("=", 1);
      // git rejects an ambiguous prefix, so the first match is the only one that runs.
      const name = spec.longs.includes(typed) ? typed : spec.longs.find((long) => long.startsWith(typed)) ?? typed;
      if (arg.length > typed.length) options.set(name, arg.slice(typed.length + 1));
      else options.set(name, spec.values.has(name) ? args[++i] ?? "" : "");
    } else {
      for (let k = 1; k < arg.length; k += 1) {
        const name = `-${arg[k]!}`;
        if (!spec.values.has(name)) {
          options.set(name, "");
          continue;
        }
        options.set(name, arg.slice(k + 1) || (args[++i] ?? ""));
        break;
      }
    }
  }
  return { options, positionals, afterDashes: [], end: args.length };
}

function hasAny(parsed: ParsedArgs, names: Iterable<string>): boolean {
  for (const name of names) if (parsed.options.has(name)) return true;
  return false;
}

/** Rebuild the arguments around another start-point: in place of the given one, or at `end`. */
function insertStart(
  args: readonly string[],
  given: { readonly index: number } | undefined,
  end: number,
): (start: string) => readonly string[] {
  return (start) => (given ? args.with(given.index, start) : [...args.slice(0, end), start, ...args.slice(end)]);
}

const HEAD_SPECS = {
  checkout: {
    create: ["-b", "-B"],
    spec: {
      longs: ["--detach", "--orphan", "--help", "--track", "--patch", "--conflict", "--unified", "--inter-hunk-context", "--pathspec-from-file"],
      values: new Set(["-b", "-B", "-U", "--orphan", "--conflict", "--unified", "--inter-hunk-context", "--pathspec-from-file"]),
    },
  },
  switch: {
    create: ["-c", "-C", "--create", "--force-create"],
    spec: {
      longs: ["--force", "--detach", "--orphan", "--help", "--track", "--conflict", "--create", "--force-create"],
      values: new Set(["-c", "-C", "--create", "--force-create", "--orphan", "--conflict"]),
    },
  },
} as const;

/** `checkout` and `switch`. */
function parseHeadCommand(subcommand: "checkout" | "switch", args: readonly string[]): GitOperation | undefined {
  const { create, spec } = HEAD_SPECS[subcommand];
  const parsed = parseArgs(args, spec);
  const { options, end } = parsed;
  if (hasAny(parsed, ["-h", "--help", "-p", "--patch"])) return undefined;
  if (options.has("--orphan")) return { kind: "orphan" };

  // After `--`, checkout reads paths and switch reads more operands.
  const operands = subcommand === "switch" ? [...parsed.positionals, ...parsed.afterDashes] : parsed.positionals;
  const [first] = operands;
  const detach = hasAny(parsed, ["-d", "--detach"]);
  const created = create.map((name) => options.get(name)).find(Boolean);
  if (created !== undefined) {
    if (detach) return undefined;
    const withStart = insertStart(args, first, end);
    return { kind: "create", branch: created, start: first?.text, movesHead: true, implicit: false, withStart };
  }
  if (subcommand === "checkout" && (operands.length > 1 || parsed.afterDashes.length > 0)) return undefined;
  if (first && hasAny(parsed, ["-t", "--track"])) {
    const branch = first.text.replace(/^(?:refs\/)?remotes\//, "").replace(/^[^/]*\//, "");
    const withStart = insertStart(args, first, end);
    return { kind: "create", branch, start: first.text, movesHead: true, implicit: false, withStart };
  }
  if (!first && !detach) return undefined;
  const paths = subcommand === "checkout" && !detach && end === args.length;
  return { kind: "move", target: first?.text ?? "HEAD", detach, paths };
}

const BRANCH_NON_CREATION: readonly string[] = [
  "--help", "--list", "--all", "--remotes", "--verbose", "--show-current", "--delete", "--move", "--copy",
  "--set-upstream-to", "--unset-upstream", "--edit-description", "--merged", "--no-merged", "--contains",
  "--no-contains", "--points-at", "--format", "--sort", "--column", "--delete-merged", "--forked", "--omit-empty",
  "--ignore-case", "-d", "-D", "-m", "-M", "-c", "-C", "-l", "-a", "-r", "-v", "-u", "-i", "-h",
];
const BRANCH_SPEC: OptionSpec = {
  longs: BRANCH_NON_CREATION.filter((name) => name.startsWith("--")),
  values: new Set(),
};

function parseBranchCommand(args: readonly string[]): GitOperation | undefined {
  const parsed = parseArgs(args, BRANCH_SPEC);
  if (hasAny(parsed, BRANCH_NON_CREATION)) return undefined;
  const [branch, start, extra] = [...parsed.positionals, ...parsed.afterDashes];
  if (!branch || extra) return undefined;
  const withStart = insertStart(args, start, args.length);
  return { kind: "create", branch: branch.text, start: start?.text, movesHead: false, implicit: false, withStart };
}

const WORKTREE_SPEC: OptionSpec = {
  longs: ["--detach", "--orphan", "--help", "--reason"],
  values: new Set(["-b", "-B", "--reason"]),
};

function parseWorktreeCommand(args: readonly string[]): GitOperation | undefined {
  if (args[0] !== "add") return undefined;
  const parsed = parseArgs(args, WORKTREE_SPEC);
  if (hasAny(parsed, ["-h", "--help", "-d", "--detach", "--orphan"])) return undefined;
  const [, path, start] = [...parsed.positionals, ...parsed.afterDashes];
  const named = parsed.options.get("-b") || parsed.options.get("-B");
  if (named) {
    const withStart = insertStart(args, start, args.length);
    return { kind: "create", branch: named, start: start?.text, movesHead: false, implicit: false, withStart };
  }
  if (!path || start) return undefined;
  const branch = basename(path.text);
  const withStart = (from: string): readonly string[] => ["add", "-b", branch, ...args.slice(1), from];
  return { kind: "create", branch, start: undefined, movesHead: false, implicit: true, withStart };
}

const SYNC_SPEC: OptionSpec = {
  longs: ["--dry-run", "--help", "--onto"],
  values: new Set([
    "-m", "-s", "-X", "-F", "-o", "-j", "-x", "--message", "--strategy", "--strategy-option", "--file", "--depth",
    "--deepen", "--shallow-since", "--shallow-exclude", "--jobs", "--upload-pack", "--refmap", "--server-option",
    "--negotiation-tip", "--exec", "--onto", "--pathspec-from-file",
  ]),
};

function shortBranch(ref: string): string {
  return ref.replace(/^\+/, "").replace(/^refs\/heads\//, "");
}

/** `pull`, `fetch`, and a merge, rebase or reset onto one revision. */
function parseSyncCommand(subcommand: string, args: readonly string[]): GitOperation | undefined {
  const parsed = parseArgs(args, SYNC_SPEC);
  if (hasAny(parsed, ["-h", "--help", "--dry-run", "--onto"]) || parsed.afterDashes.length > 0) return undefined;
  const words = parsed.positionals.map(({ text }) => text);
  const [remote, ...refspecs] = words;
  if (subcommand === "fetch") {
    const branches = refspecs.flatMap((refspec) => {
      const [source = "", destination] = refspec.split(":").map(shortBranch);
      return remote !== "." && source === destination ? [source] : [];
    });
    return { kind: "fetch", branches };
  }
  if (subcommand === "pull") {
    if (remote === "." || refspecs.length > 1) return undefined;
    return { kind: "sync", from: refspecs[0] && `${remote}/${shortBranch(refspecs[0])}` };
  }
  return words.length === 1 ? { kind: "sync", from: remote } : undefined;
}

export function parseGitOperation(subcommand: string, args: readonly string[]): GitOperation | undefined {
  switch (subcommand) {
    case "checkout":
    case "switch":
      return parseHeadCommand(subcommand, args);
    case "branch":
      return parseBranchCommand(args);
    case "worktree":
      return parseWorktreeCommand(args);
    case "pull":
    case "fetch":
    case "merge":
    case "rebase":
    case "reset":
      return parseSyncCommand(subcommand, args);
    default:
      return undefined;
  }
}
