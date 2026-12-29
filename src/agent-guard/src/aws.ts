// AWS/Granted bypass checks (tier 1 hard deny): block direct AWS login,
// configuration, Granted credential minting and mutating BB AWS plugin RPCs.
//
// AWS profile selection and sign-in belong to the user in BB (Option+W) or
// their own terminal. Ordinary AWS API calls (`aws sts get-caller-identity`,
// `aws s3 ls`), read-only BB AWS RPCs (`state`, `thread`) and explicit
// help/version flags remain allowed.

import { BB_COMMANDS, commandName } from "./shell.ts";
import { rawHttpWriteUrls } from "./github.ts";
import type { Deny } from "./policy.ts";

const AWS_OWNERSHIP_TAIL =
  "AWS profile selection and sign-in belong to the user in BB (Option+W) or their own terminal.";

export const GRANTED_REASON =
  `invokes \`granted\`, which accesses AWS SSO tokens or Keychain credentials. ${AWS_OWNERSHIP_TAIL}`;
export const ASSUME_REASON =
  `invokes Granted \`assume\`, which selects an AWS profile or mints credentials. ${AWS_OWNERSHIP_TAIL}`;
export const AWS_AUTH_REASON =
  `runs AWS CLI sign-in or configuration (\`aws sso login/logout\` or \`aws configure\`). ${AWS_OWNERSHIP_TAIL}`;
export const BB_AWS_RPC_REASON =
  `changes a thread's AWS profile or triggers AWS sign-in (\`bb plugin rpc aws setChoice/signIn\`). ${AWS_OWNERSHIP_TAIL}`;

const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);
const HELP_VERSION_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-v"]);
const ASSUME_COMMANDS: ReadonlySet<string> = new Set(["assume", "assumego"]);
const SOURCE_BUILTINS: ReadonlySet<string> = new Set([".", "source"]);
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
const SHELL_VALUE_OPTS: ReadonlySet<string> = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

// AWS CLI v2 global options that take the next token as their value.
const AWS_GLOBAL_VALUE_OPTS: ReadonlySet<string> = new Set([
  "--endpoint-url",
  "--output",
  "--query",
  "--profile",
  "--region",
  "--color",
  "--ca-bundle",
  "--cli-read-timeout",
  "--cli-connect-timeout",
  "--cli-binary-format",
  "--cli-error-format",
]);

const AWS_SSO_DENIED_VERBS: ReadonlySet<string> = new Set(["login", "logout"]);
const BB_AWS_DENIED_METHODS: ReadonlySet<string> = new Set(["setChoice", "signIn"]);
const BB_RPC_VALUE_OPTS: ReadonlySet<string> = new Set(["--input-file", "--input", "-f", "-i"]);

function deny(detail: string): Deny {
  return { kind: "deny", policy: "aws_bypass", reason: `This command ${detail}` };
}

function isAssumeHelpOrVersion(args: readonly string[]): boolean {
  return args.length === 1 && HELP_VERSION_FLAGS.has(args[0]!);
}

function isGrantedHelpOrVersion(args: readonly string[]): boolean {
  if (args.length === 0) return false;
  if (args.length === 1) {
    const arg = args[0]!;
    return HELP_VERSION_FLAGS.has(arg) || arg === "help";
  }
  if (args[0] === "help") {
    return args.slice(1).every((arg) => !arg.startsWith("-"));
  }
  const last = args[args.length - 1]!;
  if (HELP_FLAGS.has(last)) {
    return args.slice(0, -1).every((arg) => !arg.startsWith("-"));
  }
  return false;
}

/** Script operand and its args when a shell runs a file directly (not `-c`). */
function shellScriptTarget(argv: readonly string[]): readonly [string, readonly string[]] | undefined {
  let j = 1;
  while (j < argv.length) {
    const word = argv[j]!;
    if (word === "--" || word === "-") {
      j += 1;
      break;
    }
    if (word === "--command" || word.startsWith("--command=")) return undefined;
    if (!word.startsWith("-") && !word.startsWith("+")) break;
    if (SHELL_VALUE_OPTS.has(word)) {
      j += 2;
      continue;
    }
    if (!word.startsWith("--") && word.slice(1).includes("c")) return undefined;
    j += 1;
  }
  if (j >= argv.length) return undefined;
  return [commandName(argv[j]), argv.slice(j + 1)];
}

function skipAwsGlobalOptions(
  args: readonly string[],
  start: number,
): { readonly helpOrVersion: boolean; readonly index: number } {
  let i = start;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--") return { helpOrVersion: false, index: i + 1 };
    if (!arg.startsWith("-") || arg === "-") break;
    if (arg === "--help" || arg === "-h" || arg === "--version") {
      return { helpOrVersion: true, index: i };
    }
    if (!arg.includes("=") && AWS_GLOBAL_VALUE_OPTS.has(arg)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return { helpOrVersion: false, index: i };
}

/** True when `args` only passes optional global options and an explicit help/version flag. */
function isAwsHelpOrVersion(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h" || arg === "--version") return true;
    if (arg === "help" && i === args.length - 1) return true;
    if (arg.startsWith("--") && arg.includes("=") && AWS_GLOBAL_VALUE_OPTS.has(arg.slice(0, arg.indexOf("=")))) {
      i += 1;
      continue;
    }
    if (AWS_GLOBAL_VALUE_OPTS.has(arg)) {
      i += 2;
      continue;
    }
    return false;
  }
  return false;
}

function checkAwsCli(args: readonly string[]): Deny | undefined {
  const first = skipAwsGlobalOptions(args, 0);
  if (first.helpOrVersion || first.index >= args.length) return undefined;
  const service = args[first.index]!;
  if (service === "help") return undefined;

  if (service === "configure") {
    const tail = args.slice(first.index + 1);
    if (isAwsHelpOrVersion(tail)) return undefined;
    const sub = skipAwsGlobalOptions(tail, 0);
    if (sub.helpOrVersion) return undefined;
    if (sub.index < tail.length && !tail[sub.index]!.startsWith("-") && isAwsHelpOrVersion(tail.slice(sub.index + 1))) {
      return undefined;
    }
    return deny(AWS_AUTH_REASON);
  }

  if (service === "sso") {
    const second = skipAwsGlobalOptions(args, first.index + 1);
    if (second.helpOrVersion || second.index >= args.length) return undefined;
    const verb = args[second.index]!;
    if (AWS_SSO_DENIED_VERBS.has(verb) && !isAwsHelpOrVersion(args.slice(second.index + 1))) {
      return deny(AWS_AUTH_REASON);
    }
  }

  return undefined;
}

/** `bb [global flags] plugin rpc [call] [flags] aws setChoice|signIn ...` */
function isBbAwsBypass(argv: readonly string[]): boolean {
  const positionals: string[] = [];
  let inRpc = false;
  let options = true;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (inRpc && !arg.includes("=") && BB_RPC_VALUE_OPTS.has(arg)) i += 1;
      continue;
    }
    positionals.push(arg);
    if (positionals.length >= 2 && positionals[positionals.length - 2] === "plugin" && arg === "rpc") {
      inRpc = true;
    }
  }
  for (let p = 0; p + 1 < positionals.length; p += 1) {
    if (positionals[p] !== "plugin" || positionals[p + 1] !== "rpc") continue;
    const target = positionals[p + 2] === "call" ? p + 3 : p + 2;
    if (positionals[target] === "aws" && BB_AWS_DENIED_METHODS.has(positionals[target + 1] ?? "")) {
      return true;
    }
  }
  return false;
}

const BB_AWS_RPC_API_RE = /(?:^|\/)api\/v1\/plugins\/aws\/rpc\/([^/]+)\/?$/;

export function checkAws(argv: readonly string[]): Deny | undefined {
  const name = commandName(argv[0]);
  if (name === "granted") {
    return isGrantedHelpOrVersion(argv.slice(1)) ? undefined : deny(GRANTED_REASON);
  }
  if (ASSUME_COMMANDS.has(name)) {
    return isAssumeHelpOrVersion(argv.slice(1)) ? undefined : deny(ASSUME_REASON);
  }
  if (SOURCE_BUILTINS.has(name)) {
    let idx = 1;
    if (argv[idx] === "--") idx += 1;
    const target = commandName(argv[idx]);
    if (ASSUME_COMMANDS.has(target) && !isAssumeHelpOrVersion(argv.slice(idx + 1))) {
      return deny(ASSUME_REASON);
    }
    return undefined;
  }
  if (SHELLS.has(name)) {
    const target = shellScriptTarget(argv);
    if (target) {
      const [script, rest] = target;
      if (ASSUME_COMMANDS.has(script) && !isAssumeHelpOrVersion(rest)) return deny(ASSUME_REASON);
      if (script === "granted" && !isGrantedHelpOrVersion(rest)) return deny(GRANTED_REASON);
    }
    return undefined;
  }
  if (name === "aws") return checkAwsCli(argv.slice(1));
  if (BB_COMMANDS.has(name) && isBbAwsBypass(argv)) return deny(BB_AWS_RPC_REASON);
  for (const url of rawHttpWriteUrls(argv)) {
    const match = BB_AWS_RPC_API_RE.exec(url);
    if (match && BB_AWS_DENIED_METHODS.has(match[1]!)) {
      return deny(BB_AWS_RPC_REASON);
    }
  }
  return undefined;
}
