// Structural destructive-command checks, read from a resolved argv.
//
// Static prefix rules miss `git -C . push --force`, `git -c a=b push -f` and
// `rm -r -f x`. These checks skip git's global options to reach the
// subcommand and read flags in any order or grouping.
//
// - git/dotfiles push with --force, -f (alone or grouped, -uf) or a +refspec.
//   --force-with-lease and --force-if-includes pass.
// - rm with recursive (-r, -R, --recursive) and force (-f, --force).
// - git/dotfiles add sweeps (-A, --all, `.`), which stage unintended changes.

import { commandName } from "./shell.ts";
import type { Deny } from "./policy.ts";

const GIT_COMMANDS: ReadonlySet<string> = new Set(["git", "dotfiles"]);

// git global options that take the next word as their value.
const GIT_VALUE_OPTS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--exec-path",
]);

export const FORCE_PUSH_REASON =
  "force-pushes, which rewrites remote history. Use --force-with-lease only when the user asks, or ask the user to run the push.";
export const RM_REASON =
  "is a recursive force delete. Outside temporary directories, move the target with `trash`; inside them, leave it for system cleanup.";
export const ADD_SWEEP_REASON =
  "stages sweepingly (git add -A/--all/.), which picks up unintended changes. Stage explicit paths, or stage hunks with `git hunks add`.";

/** Subcommand and its args after git's global options, or undefined. */
export function gitSubcommand(args: readonly string[]): readonly [string, readonly string[]] | undefined {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) i += GIT_VALUE_OPTS.has(args[i]!) ? 2 : 1;
  if (i >= args.length) return undefined;
  return [args[i]!, args.slice(i + 1)];
}

export function isGitCommand(argv: readonly string[]): boolean {
  return GIT_COMMANDS.has(commandName(argv[0]));
}

/** `git commit` / `dotfiles commit` after global options. */
export function isCommit(argv: readonly string[]): boolean {
  if (!isGitCommand(argv)) return false;
  return gitSubcommand(argv.slice(1))?.[0] === "commit";
}

function isForcePush(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--force") return true;
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("f")) return true;
  }
  return args.some((arg) => arg !== "--" && arg.startsWith("+"));
}

function isRecursiveForceRm(args: readonly string[]): boolean {
  let recursive = false;
  let force = false;
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "--recursive") recursive = true;
    else if (arg === "--force") force = true;
    else if (arg.startsWith("-") && !arg.startsWith("--")) {
      if (arg.includes("r") || arg.includes("R")) recursive = true;
      if (arg.includes("f")) force = true;
    }
  }
  return recursive && force;
}

function isAddSweep(args: readonly string[]): boolean {
  let options = true;
  for (const arg of args) {
    if (options && arg === "--") options = false;
    else if (arg === "." || arg === "./") return true;
    else if (options && arg === "--all") return true;
    else if (options && arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("A")) return true;
  }
  return false;
}

function deny(policy: "destructive" | "git_add_sweep", detail: string): Deny {
  return { kind: "deny", policy, reason: `This command ${detail}` };
}

export function checkDestructive(argv: readonly string[]): Deny | undefined {
  const name = commandName(argv[0]);
  if (GIT_COMMANDS.has(name)) {
    const sub = gitSubcommand(argv.slice(1));
    if (sub?.[0] === "push" && isForcePush(sub[1])) return deny("destructive", FORCE_PUSH_REASON);
    if (sub?.[0] === "add" && isAddSweep(sub[1])) return deny("git_add_sweep", ADD_SWEEP_REASON);
  } else if (name === "rm" && isRecursiveForceRm(argv.slice(1))) {
    return deny("destructive", RM_REASON);
  }
  return undefined;
}
