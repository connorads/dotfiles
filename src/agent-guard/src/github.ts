// `gh` write detection.
//
// Read-only `gh api` calls pass. Writes deny: explicit mutating methods
// (-X/--method POST/PUT/PATCH/DELETE) name a `MUTATE_OK=1` hatch; implicit
// POSTs (-f/-F/--field/--raw-field/--input without --method) deny with retry
// guidance, because the hatch would turn an accidental read-POST into a write.
// An explicit `-X GET` keeps body params as a query string and passes.
//
// Two write classes have no hatch, because self-approval defeats the point:
// PR merges (`repos/*/pulls/*/merge`, and `gh pr merge` / `gh stack merge`
// when `coverPrMerge`) and branch protection (`repos/*/rulesets*`,
// `repos/*/branches/*/protection*`). Claude leaves `coverPrMerge` off: its
// `permissions.ask` rules for `gh pr merge` and `gh stack merge` are the
// authorisation path and a hook deny would pre-empt them.
//
// `gh api graphql` always POSTs. The read/write signal is the operation type
// in the `query` document: query/subscription/fragment pass, a mutation or an
// uninspectable document (@file, @-, absent) must state its method.

import { commandName } from "./shell.ts";
import { BYPASS_FALSEY, isBypassed } from "./secret-paths.ts";
import type { Deny } from "./policy.ts";

export const MUTATE_BYPASS_VAR = "MUTATE_OK";
const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IMPLICIT_FLAGS: ReadonlySet<string> = new Set(["-f", "-F", "--field", "--raw-field", "--input"]);
const FIELD_FLAGS: ReadonlySet<string> = new Set(["-f", "-F", "--field", "--raw-field"]);

export const IMPLICIT_WRITE: Deny = {
  kind: "deny",
  policy: "github_mutation",
  reason:
    "Blocked implicit POST: `gh api` defaults to POST when -f/-F/--field/--raw-field/--input is used without "
    + "`--method`. For a read, retry with `--method GET`; for an intended write, retry with an explicit mutating "
    + "method such as `--method POST`.",
};

export const MERGE: Deny = {
  kind: "deny",
  policy: "github_merge",
  reason:
    `Blocked PR merge. Merging is the user's call, and this route has no \`${MUTATE_BYPASS_VAR}\` bypass, `
    + "deliberately - a self-typeable hatch would just route around the prompt that gates merging. Hand back with "
    + "the PR open, checks green, and let the user merge.",
};

export const PROTECTION: Deny = {
  kind: "deny",
  policy: "github_protection",
  reason:
    `Blocked branch-protection write (ruleset or branch protection). This surface has no \`${MUTATE_BYPASS_VAR}\` `
    + "bypass, deliberately - a self-typeable hatch is no gate on the one act that must be the user's. Report the "
    + "exact change you want and let the user apply it, or have them lift this rule for the single command.",
};

function explicitWrite(methods: ReadonlySet<string>): Deny {
  const verbs = [...methods].filter((m) => MUTATING_METHODS.has(m)).sort().join("/");
  return {
    kind: "deny",
    policy: "github_mutation",
    reason: `Blocked mutating \`gh api\` ${verbs} request. If the write is genuinely intended, re-run with a \`${MUTATE_BYPASS_VAR}=1\` prefix.`,
    bypass: MUTATE_BYPASS_VAR,
  };
}

const GLUED_METHOD_RE = /^(?:-X|--method=)([A-Za-z]+)$/i;
const GLUED_IMPLICIT_RE = /^(?:-[fF].|--(?:raw-field|field|input)=)/;
const PATH_PREFIX_RE = /^(?:https?:\/\/[^/]+\/)?\/?/i;
const MERGE_PATH_RE = /^repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge\/?$/i;
const PROTECTION_PATH_RE = /^repos\/[^/]+\/[^/]+\/(?:rulesets|branches\/[^/]+\/protection)(?:\/.*)?$/i;

function methodsAndImplicit(args: readonly string[]): { methods: Set<string>; implicit: boolean } {
  const methods = new Set<string>();
  let implicit = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-X" || arg === "--method") {
      if (i + 1 < args.length) methods.add(args[i + 1]!.toUpperCase());
      i += 1;
      continue;
    }
    const glued = GLUED_METHOD_RE.exec(arg);
    if (glued) methods.add(glued[1]!.toUpperCase());
    else if (IMPLICIT_FLAGS.has(arg) || GLUED_IMPLICIT_RE.test(arg)) implicit = true;
  }
  return { methods, implicit };
}

/** argv slices after each `gh api` pair, wherever it sits in the command. */
function apiInvocations(argv: readonly string[]): string[][] {
  const starts: number[] = [];
  for (let i = 0; i + 1 < argv.length; i += 1) {
    if (commandName(argv[i]) === "gh" && argv[i + 1] === "api") starts.push(i);
  }
  return starts.map((start, k) => argv.slice(start + 2, starts[k + 1] ?? argv.length));
}

const GH_VALUE_FLAGS: ReadonlySet<string> = new Set(["-R", "--repo"]);

/** `gh [--repo x] (pr|stack) merge ...` */
export function isPrMerge(argv: readonly string[]): boolean {
  if (commandName(argv[0]) !== "gh") return false;
  const positionals: string[] = [];
  for (let i = 1; i < argv.length && positionals.length < 2; i += 1) {
    const arg = argv[i]!;
    if (GH_VALUE_FLAGS.has(arg)) i += 1;
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  return (positionals[0] === "pr" || positionals[0] === "stack") && positionals[1] === "merge";
}

function unhatchedPath(args: readonly string[]): Deny | undefined {
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const path = arg.replace(PATH_PREFIX_RE, "");
    if (MERGE_PATH_RE.test(path)) return MERGE;
    if (PROTECTION_PATH_RE.test(path)) return PROTECTION;
  }
  return undefined;
}

// --- GraphQL awareness ---

/** Blank block strings, strings and `#` comments so their contents never count. */
export function stripGraphqlLiterals(doc: string): string {
  let out = "";
  let i = 0;
  const n = doc.length;
  while (i < n) {
    if (doc.startsWith('"""', i)) {
      const end = doc.indexOf('"""', i + 3);
      const stop = end === -1 ? n : end + 3;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    const ch = doc[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < n && doc[j] !== '"') j += doc[j] === "\\" ? 2 : 1;
      const stop = j >= n ? n : j + 1;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    if (ch === "#") {
      const end = doc.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      out += " ".repeat(stop - i);
      i = stop;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const GQL_WORD_RE = /[A-Za-z_][A-Za-z0-9_]*/y;

/** True: mutates. False: read-only. Undefined: uninspectable (absent, @file, @-). */
export function graphqlDocMutates(doc: string | undefined): boolean | undefined {
  if (doc === undefined || doc.trimStart().startsWith("@")) return undefined;
  const clean = stripGraphqlLiterals(doc);
  let depth = 0;
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else {
      GQL_WORD_RE.lastIndex = i;
      const match = GQL_WORD_RE.exec(clean);
      if (match) {
        if (depth === 0 && match[0] === "mutation") return true;
        i = GQL_WORD_RE.lastIndex;
        continue;
      }
    }
    i += 1;
  }
  return false;
}

/** Value of the `query` body param, in separate, glued or long form. */
export function graphqlQueryDoc(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let pair: string | undefined;
    if (FIELD_FLAGS.has(arg)) {
      pair = args[i + 1];
      i += 1;
    } else if (GLUED_IMPLICIT_RE.test(arg)) {
      pair = arg.startsWith("--") ? arg.slice(arg.indexOf("=") + 1) : arg.slice(2);
    } else continue;
    if (pair === undefined) continue;
    const eq = pair.indexOf("=");
    if (eq !== -1 && pair.slice(0, eq) === "query") return pair.slice(eq + 1);
  }
  return undefined;
}

/**
 * The strongest `gh` decision for one resolved command, or undefined.
 * Unhatched and implicit-write decisions win over a hatchable explicit write.
 */
export function checkGithub(
  argv: readonly string[],
  env: ReadonlyMap<string, string>,
  coverPrMerge: boolean,
): Deny | undefined {
  if (coverPrMerge && isPrMerge(argv)) return MERGE;
  let pending: Deny | undefined;
  for (const args of apiInvocations(argv)) {
    const { methods, implicit } = methodsAndImplicit(args);
    const explicit = [...methods].some((m) => MUTATING_METHODS.has(m));
    const implicitWrite = implicit
      && !methods.has("GET")
      && (!args.includes("graphql") || graphqlDocMutates(graphqlQueryDoc(args)) !== false);
    if (!explicit && !implicitWrite) continue;
    const unhatched = unhatchedPath(args);
    if (unhatched) return unhatched;
    if (!explicit) return IMPLICIT_WRITE;
    if (isBypassed(env, MUTATE_BYPASS_VAR)) continue;
    pending ??= explicitWrite(methods);
  }
  return pending;
}

// --- Raw-text fallback for commands the lexer could not close ---

const GH_API_RE = /\bgh\s+api\b/g;
const GH_PR_MERGE_RE = /\bgh\s+(?:pr|stack)\s+merge\b/;
const METHOD_FLAG_RE = /(?:-X\s*|--method[\s=])(POST|PUT|PATCH|DELETE)\b/i;
const GET_METHOD_FLAG_RE = /(?:-X\s*|--method[\s=])GET\b/i;
const IMPLICIT_POST_RE = /(?:^|\s)(?:-[fF](?:\s+|\S)|--raw-field[\s=]|--field[\s=]|--input[\s=])/;
const SHELL_SEPARATOR_RE = /\s(?:&&|\|\||[;|])\s/;
const MERGE_PATH_LOOSE_RE = /repos\/[^/\s]+\/[^/\s]+\/pulls\/[^/\s]+\/merge\b/i;
const PROTECTION_PATH_LOOSE_RE = /repos\/[^/\s]+\/[^/\s]+\/(?:rulesets|branches\/[^/\s]+\/protection)\b/i;
const RAW_BYPASS_RE = new RegExp(`\\b${MUTATE_BYPASS_VAR}=(\\S*)`);

function rawDecision(args: string): Deny | undefined {
  const method = METHOD_FLAG_RE.exec(args);
  const implicit = IMPLICIT_POST_RE.test(args) && !GET_METHOD_FLAG_RE.test(args);
  if (!method && !implicit) return undefined;
  if (MERGE_PATH_LOOSE_RE.test(args)) return MERGE;
  if (PROTECTION_PATH_LOOSE_RE.test(args)) return PROTECTION;
  if (method) return explicitWrite(new Set([method[1]!.toUpperCase()]));
  return IMPLICIT_WRITE;
}

export function scanRawGithub(command: string, coverPrMerge: boolean): Deny | undefined {
  if (coverPrMerge && GH_PR_MERGE_RE.test(command)) return MERGE;
  const hatch = RAW_BYPASS_RE.exec(command);
  const hatched = hatch !== null && !BYPASS_FALSEY.has(hatch[1]!);
  let pending: Deny | undefined;
  for (const match of command.matchAll(GH_API_RE)) {
    const rest = command.slice(match.index + match[0].length);
    const separator = SHELL_SEPARATOR_RE.exec(rest);
    const decision = rawDecision(separator ? rest.slice(0, separator.index) : rest);
    if (!decision) continue;
    if (decision.bypass === undefined) return decision;
    if (!hatched) pending ??= decision;
  }
  return pending;
}
