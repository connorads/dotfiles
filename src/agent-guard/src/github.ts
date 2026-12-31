// `gh` write detection.
//
// Read-only `gh api` calls pass. Writes deny: explicit mutating methods
// (-X/--method POST/PUT/PATCH/DELETE) name a `MUTATE_OK=1` hatch; implicit
// POSTs (-f/-F/--field/--raw-field/--input without --method) deny with retry
// guidance, because the hatch would turn an accidental read-POST into a write.
// An explicit `-X GET` keeps body params as a query string and passes.
//
// Two write classes have no hatch, because self-approval defeats the point:
// PR merges and branch protection. The REST paths (`repos/*/pulls/*/merge`,
// `repos/*/rulesets*`, `repos/*/branches/*/protection*`) deny through `gh api`
// and through raw HTTP clients (curl, wget, xh, HTTPie) unless the call is a
// plain GET. GraphQL documents that invoke a merge or protection mutation deny
// whatever their method, and uninspectable GraphQL bodies (--input, @file,
// stdin, or missing inline query) stay outside the general mutation hatch.
// `gh pr merge` and `gh stack merge` ask at tier 3, so a human approves each
// merge. `gh alias import` and `gh alias set` expansions that hide `merge` or
// `api` deny, and so does printing the token (`gh auth token`,
// `gh auth status --show-token`).
//
// PRs open as drafts: `gh pr create` without `--draft`, `gh stack submit
// --open` and aliases for either deny with a `READY_PR_OK=1` hatch.
//
// `gh api graphql` always POSTs. The read/write signal is the operation type
// in the `query` document: query/subscription/fragment pass, a mutation must
// state its method, and an uninspectable document denies without a hatch.

import { BB_COMMANDS, commandName, parseCommand } from "./shell.ts";
import { BYPASS_FALSEY, isBypassed } from "./secret-paths.ts";
import type { Ask, Deny } from "./policy.ts";

export const MUTATE_BYPASS_VAR = "MUTATE_OK";
export const READY_PR_BYPASS_VAR = "READY_PR_OK";
const MUTATING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const FIELD_FLAGS: ReadonlySet<string> = new Set(["-f", "-F", "--field", "--raw-field"]);
const GH_API_OTHER_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--cache",
  "--hostname",
  "-p",
  "--preview",
]);

export const IMPLICIT_WRITE: Deny = {
  kind: "deny",
  policy: "github_mutation",
  reason:
    "Blocked implicit POST: `gh api` defaults to POST when -f/-F/--field/--raw-field/--input is used without "
    + "`--method`. For a read, retry with `--method GET`; for an intended write, retry with "
    + `\`${MUTATE_BYPASS_VAR}=1\` and an explicit mutating method such as \`--method POST\`.`,
};

export const UNINSPECTED_GRAPHQL: Deny = {
  kind: "deny",
  policy: "github_mutation",
  reason:
    "Blocked uninspectable GraphQL request (body from `--input`, `@file`, stdin, or no inline `query`). This route "
    + `has no \`${MUTATE_BYPASS_VAR}\` bypass because the guard cannot confirm it is not a merge or branch-protection `
    + "mutation. Pass the GraphQL document inline with `-f query='...'`.",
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

export const PR_MERGE: Ask = {
  kind: "ask",
  policy: "github_merge",
  tier: 3,
  reason:
    "Merging a PR is the user's call, so only the user can approve it and no env prefix bypasses it. If no prompt "
    + "reaches the user, hand back with the PR open and checks green, and let the user merge.",
};

export const ALIAS: Deny = {
  kind: "deny",
  policy: "github_merge",
  reason:
    "Blocked `gh alias` whose expansion mentions `merge` or `api`, is only `pr` or `stack`, or reads from a file or stdin. An alias would "
    + "hide a merge or API write behind a name the guard cannot read. Run the command itself, or ask the user to add the alias.",
};

export const AUTH_TOKEN: Deny = {
  kind: "deny",
  policy: "secret_path",
  reason:
    "Blocked printing the GitHub token (`gh auth token`, `gh auth status --show-token`). It can merge PRs and edit "
    + "branch protection outside every guard. Run `gh` commands directly; they authenticate on their own.",
};

export const PR_DRAFT_REQUIRED: Deny = {
  kind: "deny",
  policy: "github_pr_draft",
  reason:
    "Blocked opening a non-draft PR (`gh pr create` without `--draft`). Open PRs as drafts with `--draft` (`-d`) "
    + "first, then mark ready with `gh pr ready` once checks and review are done. If the user explicitly asked for a "
    + `ready-for-review PR, re-run with a \`${READY_PR_BYPASS_VAR}=1\` prefix.`,
  bypass: READY_PR_BYPASS_VAR,
};

export const STACK_SUBMIT_OPEN: Deny = {
  kind: "deny",
  policy: "github_pr_draft",
  reason:
    "Blocked `gh stack submit --open`, which marks stack PRs ready for review immediately. Omit `--open` (or pass "
    + "`--auto`) to open stack PRs as drafts first. If the user explicitly asked for ready-for-review PRs, re-run "
    + `with a \`${READY_PR_BYPASS_VAR}=1\` prefix.`,
  bypass: READY_PR_BYPASS_VAR,
};

export const PR_ALIAS: Deny = {
  kind: "deny",
  policy: "github_pr_draft",
  reason:
    "Blocked `gh alias` that expands to `gh pr create` or `gh stack submit`. Its name would hide whether a PR opens as "
    + "a draft. Run the command itself with `--draft`. If the user explicitly asked for the alias, re-run with a "
    + `\`${READY_PR_BYPASS_VAR}=1\` prefix.`,
  bypass: READY_PR_BYPASS_VAR,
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
const GLUED_FIELD_RE = /^(?:-[fF].|--(?:raw-field|field)=)/;
const GH_API_PREFIX_RE = /^(?:https?:\/\/[^/]+\/?|\/+)?(?:api\/v3\/)?/i;
const GRAPHQL_PATH_RE = /^(?:api\/)?graphql\/?$/i;
const MERGE_PATH_RE = /^repos\/[^/]+\/[^/]+\/pulls\/[^/]+\/merge\/?$/i;
const PROTECTION_PATH_RE = /^repos\/[^/]+\/[^/]+\/(?:rulesets|branches\/[^/]+\/protection)(?:\/.*)?$/i;

function normaliseGhApiPath(raw: string): string {
  return raw.replace(/[?#].*$/, "").replace(GH_API_PREFIX_RE, "");
}

interface ParsedGhApi {
  readonly endpoints: string[];
  readonly methods: Set<string>;
  implicit: boolean;
  hasInput: boolean;
  readonly queryDocs: string[];
}

function recordQueryPair(pair: string | undefined, docs: string[]): void {
  if (pair === undefined) return;
  const eq = pair.indexOf("=");
  if (eq !== -1 && pair.slice(0, eq) === "query") docs.push(pair.slice(eq + 1));
}

function parseGhApi(args: readonly string[]): ParsedGhApi {
  const parsed: ParsedGhApi = {
    endpoints: [],
    methods: new Set(),
    implicit: false,
    hasInput: false,
    queryDocs: [],
  };
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (!options || !arg.startsWith("-")) {
      parsed.endpoints.push(normaliseGhApiPath(arg));
      continue;
    }
    if (arg === "-X" || arg === "--method") {
      if (i + 1 < args.length) parsed.methods.add(args[i + 1]!.toUpperCase());
      i += 1;
      continue;
    }
    const gluedMethod = GLUED_METHOD_RE.exec(arg);
    if (gluedMethod) {
      parsed.methods.add(gluedMethod[1]!.toUpperCase());
      continue;
    }
    if (arg === "--input") {
      parsed.implicit = true;
      parsed.hasInput = true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--input=")) {
      parsed.implicit = true;
      parsed.hasInput = true;
      continue;
    }
    if (FIELD_FLAGS.has(arg)) {
      parsed.implicit = true;
      recordQueryPair(args[i + 1], parsed.queryDocs);
      i += 1;
      continue;
    }
    if (GLUED_FIELD_RE.test(arg)) {
      parsed.implicit = true;
      const pair = arg.startsWith("--") ? arg.slice(arg.indexOf("=") + 1) : arg.slice(2);
      recordQueryPair(pair, parsed.queryDocs);
      continue;
    }
    if (GH_API_OTHER_VALUE_FLAGS.has(arg)) i += 1;
  }
  return parsed;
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

/** The first two positionals of a `gh` command (skipping `--repo x`), or [] for other commands. */
export function ghVerbs(argv: readonly string[]): string[] {
  if (commandName(argv[0]) !== "gh") return [];
  const positionals: string[] = [];
  for (let i = 1; i < argv.length && positionals.length < 2; i += 1) {
    const arg = argv[i]!;
    if (GH_VALUE_FLAGS.has(arg)) i += 1;
    else if (!arg.startsWith("-")) positionals.push(arg);
  }
  return positionals;
}

export const BB_PR_MERGE_REASON =
  "Blocked BB pull-request merge (`bb pull-request merge` / `bb--github-pr-status` merge RPC). Merging is the user's "
  + "call, and BB's built-in PR merge runs inside the host daemon outside shell approval prompts and without "
  + "`--match-head-commit`. Hand back with the PR open and checks green, or use a lone `gh pr merge` where the host "
  + "prompts the user.";

export const BB_PR_MERGE: Deny = {
  kind: "deny",
  policy: "github_merge",
  reason: BB_PR_MERGE_REASON,
};

const BB_GLOBAL_VALUE_OPTS: ReadonlySet<string> = new Set(["--server", "--url", "--data-dir", "--host", "-s"]);
const BB_PR_VALUE_OPTS: ReadonlySet<string> = new Set(["--method", "-m"]);
const BB_RPC_VALUE_OPTS: ReadonlySet<string> = new Set(["--input-file", "--input", "-f", "-i"]);
const BB_HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);
const BB_PR_MERGE_RPC_PATH_RE = /(?:^|\/)api\/v1\/plugins\/bb--github-pr-status\/rpc\/merge(?:\/|$)/i;

function isBbPrMergeCli(argv: readonly string[]): boolean {
  const positionals: string[] = [];
  let options = true;
  let inPullRequest = false;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (BB_HELP_FLAGS.has(arg)) return false;
      if (!arg.includes("=") && (BB_GLOBAL_VALUE_OPTS.has(arg) || (inPullRequest && BB_PR_VALUE_OPTS.has(arg)))) {
        i += 1;
      }
      continue;
    }
    positionals.push(arg);
    if (positionals.length === 1 && arg === "pull-request") inPullRequest = true;
  }
  return positionals[0] === "pull-request" && positionals[1] === "merge";
}

function isBbPrMergeRpc(argv: readonly string[]): boolean {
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
      if (inRpc && !arg.includes("=") && BB_RPC_VALUE_OPTS.has(arg)) {
        i += 1;
        continue;
      }
      if (!inRpc && !arg.includes("=") && BB_GLOBAL_VALUE_OPTS.has(arg)) {
        i += 1;
        continue;
      }
      if (BB_HELP_FLAGS.has(arg)) return false;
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
    if (positionals[target] === "bb--github-pr-status" && positionals[target + 1] === "merge") {
      return true;
    }
  }
  return false;
}

/** `gh [--repo x] (pr|stack) merge ...` */
export function isPrMerge(argv: readonly string[]): boolean {
  const [noun, verb] = ghVerbs(argv);
  return (noun === "pr" || noun === "stack") && verb === "merge";
}

interface FlagSpec {
  /** Boolean flags the check reads, by name, with their shorthand if any. */
  readonly bools: Readonly<Record<string, string>>;
  /** Shorthands and long names that take a value. */
  readonly values: ReadonlySet<string>;
}

const PR_CREATE_FLAGS: FlagSpec = {
  bools: { "--help": "h", "--draft": "d", "--web": "w", "--dry-run": "" },
  values: new Set([
    "a", "B", "b", "F", "H", "l", "m", "p", "r", "T", "t", "R",
    "--assignee", "--attach", "--base", "--body", "--body-file", "--head", "--label", "--milestone", "--project",
    "--recover", "--reviewer", "--template", "--title", "--repo",
  ]),
};

const STACK_SUBMIT_FLAGS: FlagSpec = {
  bools: { "--help": "h", "--open": "" },
  values: new Set(["R", "--remote", "--repo"]),
};

function isPflagTrue(raw: string): boolean {
  return /^(?:true|t|1)$/i.test(raw);
}

/** The boolean flags left on after pflag reads the arguments; the last spelling of a flag wins. */
function enabledFlags(args: readonly string[], spec: FlagSpec): ReadonlySet<string> {
  const on = new Set<string>();
  const set = (name: string, value: boolean): unknown => (value ? on.add(name) : on.delete(name));
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-") || arg === "-") continue;
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg : arg.slice(0, eq);
      if (name in spec.bools) set(name, eq === -1 || isPflagTrue(arg.slice(eq + 1)));
      else if (eq === -1 && spec.values.has(name)) i += 1;
      continue;
    }
    for (let k = 1; k < arg.length; k += 1) {
      const short = arg[k]!;
      if (spec.values.has(short)) {
        if (k === arg.length - 1) i += 1;
        break;
      }
      const name = Object.keys(spec.bools).find((long) => spec.bools[long] === short);
      // `-fd=0`: the rest of the cluster is this flag's value.
      const explicit = arg[k + 1] === "=";
      if (name) set(name, !explicit || isPflagTrue(arg.slice(k + 2)));
      if (explicit) break;
    }
  }
  return on;
}

function ghSubcommandArgs(
  argv: readonly string[],
): { readonly noun: string; readonly verb: string; readonly rest: readonly string[] } | undefined {
  if (commandName(argv[0]) !== "gh") return undefined;
  const positionals: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") return undefined;
    if (arg.startsWith("-") && arg !== "-") {
      if (arg === "-h" || arg === "--help") return undefined;
      if (arg.startsWith("--help=")) {
        if (isPflagTrue(arg.slice("--help=".length))) return undefined;
        continue;
      }
      if (GH_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    positionals.push(arg);
    if (positionals.length === 2) {
      return { noun: positionals[0]!, verb: positionals[1]!, rest: argv.slice(i + 1) };
    }
  }
  return undefined;
}

/** Require `--draft` on `gh pr create`/`new` and block `gh stack submit --open`. */
export function checkPrDraft(argv: readonly string[], env: ReadonlyMap<string, string>): Deny | undefined {
  const sub = ghSubcommandArgs(argv);
  if (!sub || isBypassed(env, READY_PR_BYPASS_VAR)) return undefined;
  if (sub.noun === "pr" && (sub.verb === "create" || sub.verb === "new")) {
    // Every flag here either opens no PR yet or opens it as a draft.
    return enabledFlags(sub.rest, PR_CREATE_FLAGS).size > 0 ? undefined : PR_DRAFT_REQUIRED;
  }
  if (sub.noun === "stack" && sub.verb === "submit") {
    const on = enabledFlags(sub.rest, STACK_SUBMIT_FLAGS);
    return on.has("--open") && !on.has("--help") ? STACK_SUBMIT_OPEN : undefined;
  }
  return undefined;
}

function isTokenPrint(argv: readonly string[]): boolean {
  const [noun, verb] = ghVerbs(argv);
  if (noun !== "auth") return false;
  return verb === "token" || (verb === "status" && argv.some((arg) => arg === "-t" || arg === "--show-token"));
}

/**
 * `gh alias import`, or `gh alias set` whose expansion the guard cannot read,
 * mentions merge/api, stops at `pr` or `stack`, or opens PRs.
 */
function checkAlias(argv: readonly string[], env: ReadonlyMap<string, string>): Deny | undefined {
  const [noun, verb] = ghVerbs(argv);
  if (noun !== "alias") return undefined;
  if (verb === "import") return ALIAS;
  if (verb !== "set") return undefined;
  const positionals: string[] = [];
  let options = true;
  for (let i = argv.indexOf("set") + 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-") && arg !== "-") continue;
    positionals.push(arg);
  }
  const expansion = positionals.slice(1).join(" ");
  if (expansion === "" || positionals.includes("-", 1)) return ALIAS;
  if (/\b(?:merge|api)\b/i.test(expansion.replace(/["'\\]/g, ""))) return ALIAS;

  let opensPr = false;
  // `!` marks a shell alias; a plain one runs as `gh <expansion>`.
  for (const segment of parseCommand(expansion.replace(/^!/, "")).segments) {
    const gh = commandName(segment.argv[0]) === "gh" ? segment.argv : ["gh", ...segment.argv];
    const [group, action] = ghVerbs(gh);
    if (group !== "pr" && group !== "stack") continue;
    if (action === undefined) return ALIAS;
    // Later arguments such as `--draft=false` stay out of sight, so any PR-opening expansion counts.
    if (group === "pr" ? action === "create" || action === "new" : action === "submit") opensPr = true;
  }
  return opensPr && !isBypassed(env, READY_PR_BYPASS_VAR) ? PR_ALIAS : undefined;
}

function unhatchedPath(endpoints: readonly string[]): Deny | undefined {
  let protection = false;
  for (const path of endpoints) {
    if (MERGE_PATH_RE.test(path)) return MERGE;
    if (PROTECTION_PATH_RE.test(path)) protection = true;
  }
  return protection ? PROTECTION : undefined;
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
const GQL_MERGE_FIELDS: ReadonlySet<string> = new Set([
  "mergePullRequest",
  "enablePullRequestAutoMerge",
  "enqueuePullRequest",
]);
const GQL_PROTECTION_FIELDS: ReadonlySet<string> = new Set([
  "createBranchProtectionRule",
  "updateBranchProtectionRule",
  "deleteBranchProtectionRule",
  "createRepositoryRuleset",
  "updateRepositoryRuleset",
  "deleteRepositoryRuleset",
]);

function graphqlTokens(clean: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ",") {
      i += 1;
    } else if (clean.startsWith("...", i)) {
      tokens.push("...");
      i += 3;
    } else if ("{}():@".includes(ch)) {
      tokens.push(ch);
      i += 1;
    } else {
      GQL_WORD_RE.lastIndex = i;
      const match = GQL_WORD_RE.exec(clean);
      if (match) {
        tokens.push(match[0]);
        i = GQL_WORD_RE.lastIndex;
      } else i += 1;
    }
  }
  return tokens;
}

function skipDelimited(tokens: readonly string[], start: number, open: string, close: string): number {
  let depth = 0;
  let i = start;
  while (i < tokens.length) {
    if (tokens[i] === open) depth += 1;
    else if (tokens[i] === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

function skipDirectives(tokens: readonly string[], start: number): number {
  let i = start;
  while (i < tokens.length && tokens[i] === "@") {
    i += 2;
    if (tokens[i] === "(") i = skipDelimited(tokens, i, "(", ")");
  }
  return i;
}

function advanceToBody(tokens: readonly string[], start: number): number {
  let i = start;
  while (i < tokens.length && tokens[i] !== "{") {
    i = tokens[i] === "(" ? skipDelimited(tokens, i, "(", ")") : i + 1;
  }
  return i;
}

function collectSpread(tokens: readonly string[], start: number, fields: string[]): number {
  if (tokens[start] === "on") {
    const typeName = tokens[start + 1];
    const body = skipDirectives(tokens, start + 2);
    if (tokens[body] !== "{") return body;
    return typeName === "Mutation" ? collectMutationFields(tokens, body, fields) : skipDelimited(tokens, body, "{", "}");
  }
  if (tokens[start] === "@" || tokens[start] === "{") {
    const body = skipDirectives(tokens, start);
    return tokens[body] === "{" ? collectMutationFields(tokens, body, fields) : body;
  }
  return start + 1;
}

/** Root field names selected by a mutation or `on Mutation` selection set. */
function collectMutationFields(tokens: readonly string[], start: number, fields: string[]): number {
  let i = start + 1;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "}") return i + 1;
    if (tok === "(") i = skipDelimited(tokens, i, "(", ")");
    else if (tok === "{") i = skipDelimited(tokens, i, "{", "}");
    else if (tok === "@") i += 2;
    else if (tok === "...") i = collectSpread(tokens, i + 1, fields);
    else if (/^[A-Za-z_]/.test(tok)) {
      if (tokens[i + 1] === ":") i += 2;
      else {
        fields.push(tok);
        i += 1;
      }
    } else i += 1;
  }
  return i;
}

/** Root field names invoked by `mutation` operations and `fragment ... on Mutation` definitions. */
export function graphqlMutationFields(doc: string): string[] {
  const tokens = graphqlTokens(stripGraphqlLiterals(doc));
  const fields: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === "{") i = skipDelimited(tokens, i, "{", "}");
    else if (tok === "mutation") {
      const body = advanceToBody(tokens, i + 1);
      i = tokens[body] === "{" ? collectMutationFields(tokens, body, fields) : body;
    } else if (tok === "fragment") {
      const isMutationFrag = tokens[i + 2] === "on" && tokens[i + 3] === "Mutation";
      const body = advanceToBody(tokens, i + 1);
      if (tokens[body] !== "{") i = body;
      else i = isMutationFrag ? collectMutationFields(tokens, body, fields) : skipDelimited(tokens, body, "{", "}");
    } else if (tok === "query" || tok === "subscription") {
      const body = advanceToBody(tokens, i + 1);
      i = tokens[body] === "{" ? skipDelimited(tokens, body, "{", "}") : body;
    } else i += 1;
  }
  return fields;
}

/** True: mutates. False: read-only. Undefined: uninspectable (absent, @file, @-). */
export function graphqlDocMutates(doc: string | undefined): boolean | undefined {
  if (doc === undefined || doc.trimStart().startsWith("@")) return undefined;
  const tokens = graphqlTokens(stripGraphqlLiterals(doc));
  let depth = 0;
  for (const tok of tokens) {
    if (tok === "{") depth += 1;
    else if (tok === "}") depth -= 1;
    else if (depth === 0 && tok === "mutation") return true;
  }
  return false;
}

/** Value of the first `query` body param. */
export function graphqlQueryDoc(args: readonly string[]): string | undefined {
  return parseGhApi(args).queryDocs[0];
}

/** A GraphQL document that invokes a merge or protection mutation field. */
function graphqlDocUnhatched(doc: string): Deny | undefined {
  let protection = false;
  for (const field of graphqlMutationFields(doc)) {
    if (GQL_MERGE_FIELDS.has(field)) return MERGE;
    if (GQL_PROTECTION_FIELDS.has(field)) protection = true;
  }
  return protection ? PROTECTION : undefined;
}

// --- Raw HTTP clients ---

const HTTP_CLIENTS: ReadonlySet<string> = new Set(["curl", "wget", "xh", "xhs", "http", "https"]);
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const HTTP_METHODS: ReadonlySet<string> = new Set([...READ_METHODS, ...MUTATING_METHODS, "OPTIONS"]);
const URL_PREFIX_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]*|[^/]*[.:][^/]*)?\/+(?:api\/v3\/)?/i;
const URL_HOST_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/]+)\//i;

// curl short options that take a value: the rest of a group is that value.
const CURL_VALUE_SHORTS = "AbcCdDeEFHKmoPQrtTuUwxXyYz";
const CURL_DATA_LONGS: ReadonlySet<string> = new Set([
  "--data",
  "--data-raw",
  "--data-ascii",
  "--data-binary",
  "--data-urlencode",
]);
const CURL_OTHER_BODY_LONGS: ReadonlySet<string> = new Set([
  "--json",
  "--form",
  "--form-string",
  "--upload-file",
]);
const CURL_VALUE_LONGS: ReadonlySet<string> = new Set([
  "--header",
  "--proxy-header",
  "--user-agent",
  "--referer",
  "--cookie",
  "--cookie-jar",
  "--user",
  "--proxy",
  "--proxy-user",
  "--output",
  "--write-out",
  "--config",
  "--resolve",
  "--connect-to",
  "--cacert",
  "--capath",
  "--cert",
  "--key",
  "--max-time",
  "--connect-timeout",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--interface",
  "--dump-header",
  "--trace",
  "--trace-ascii",
  "--netrc-file",
  "--oauth2-bearer",
  "--aws-sigv4",
  "--variable",
  "--expand-data",
  "--expand-url",
]);
const WGET_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--header",
  "-O",
  "--output-document",
  "-P",
  "--directory-prefix",
  "-U",
  "--user-agent",
  "-T",
  "--timeout",
  "-t",
  "--tries",
  "--user",
  "--password",
  "--http-user",
  "--http-password",
  "-o",
  "--output-file",
  "-a",
  "--append-output",
  "-i",
  "--input-file",
]);
const HTTPIE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-a",
  "--auth",
  "-A",
  "--auth-type",
  "-o",
  "--output",
  "--session",
  "--session-read-only",
  "--timeout",
  "--proxy",
  "--verify",
  "--cert",
  "--cert-key",
  "-p",
  "--print",
  "-F",
  "--format-options",
  "--style",
  "--pretty",
  "--max-redirects",
  "--bearer",
  "--response-charset",
  "--response-mime",
]);
const HTTPIE_BODY_FLAGS: ReadonlySet<string> = new Set(["-f", "--form", "--multipart"]);
// HTTPie/xh request items: `a=b`, `a:=1` and `a@file` send a body; `a==b` (query) and `a:b` (header) do not.
// A `/` before the separator marks a URL, never an item.
const HTTPIE_DATA_ITEM_RE = /^[^:=@/]*(?::=|=(?!=)|@)/;
const HTTPIE_FILE_ITEM_RE = /^[^:=@/]*@/;

interface HttpRequest {
  readonly urls: string[];
  readonly methods: string[];
  readonly body: boolean;
  readonly payloads: string[];
  readonly uninspectableBody: boolean;
}

interface CurlState {
  readonly urls: string[];
  readonly methods: string[];
  readonly payloads: string[];
  dataBody: boolean;
  dataUninspectable: boolean;
  otherBody: boolean;
  otherUninspectable: boolean;
  getFlag: boolean;
}

function recordCurlData(value: string, flag: string, state: CurlState): void {
  state.dataBody = true;
  const fromFile = flag !== "--data-raw" && (value.startsWith("@") || (flag === "--data-urlencode" && /^[^=]*@/.test(value)));
  if (fromFile) state.dataUninspectable = true;
  else state.payloads.push(value);
}

/** One curl short-option group such as `-sSX PUT` or `-sG`. Returns how many following args it consumed. */
function readCurlShorts(arg: string, next: string | undefined, state: CurlState): number {
  for (let k = 1; k < arg.length; k += 1) {
    const flag = arg[k]!;
    if (flag === "G") {
      state.getFlag = true;
      continue;
    }
    if (flag === "I") {
      state.methods.push("HEAD");
      continue;
    }
    if (!CURL_VALUE_SHORTS.includes(flag)) continue;
    const glued = arg.slice(k + 1);
    const val = glued || next || "";
    if (flag === "X") state.methods.push(val.toUpperCase());
    else if (flag === "d") recordCurlData(val, "-d", state);
    else if (flag === "F" || flag === "T") {
      state.otherBody = true;
      state.otherUninspectable = true;
    }
    return glued === "" ? 1 : 0;
  }
  return 0;
}

function parseCurl(args: readonly string[]): HttpRequest {
  const state: CurlState = {
    urls: [],
    methods: [],
    payloads: [],
    dataBody: false,
    dataUninspectable: false,
    otherBody: false,
    otherUninspectable: false,
    getFlag: false,
  };
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (!options || !arg.startsWith("-") || arg === "-") {
      state.urls.push(arg);
      continue;
    }
    if (!arg.startsWith("--")) {
      i += readCurlShorts(arg, args[i + 1], state);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = (): string => (eq === -1 ? args[++i] ?? "" : arg.slice(eq + 1));
    if (name === "--request") state.methods.push(value().toUpperCase());
    else if (name === "--url") state.urls.push(value());
    else if (name === "--get") state.getFlag = true;
    else if (name === "--head") state.methods.push("HEAD");
    else if (CURL_DATA_LONGS.has(name)) recordCurlData(value(), name, state);
    else if (CURL_OTHER_BODY_LONGS.has(name)) {
      const val = value();
      state.otherBody = true;
      if (name === "--json" && !val.startsWith("@")) state.payloads.push(val);
      else if (name === "--form-string") state.payloads.push(val);
      else state.otherUninspectable = true;
    } else if (eq === -1 && CURL_VALUE_LONGS.has(name)) i += 1;
  }
  const dataAsBody = state.dataBody && !state.getFlag;
  return {
    urls: state.urls,
    methods: state.methods,
    body: state.otherBody || dataAsBody,
    payloads: state.payloads,
    uninspectableBody: state.otherUninspectable || (dataAsBody && state.dataUninspectable),
  };
}

function parseWget(args: readonly string[]): HttpRequest {
  const urls: string[] = [];
  const methods: string[] = [];
  const payloads: string[] = [];
  let body = false;
  let uninspectableBody = false;
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (!options || !arg.startsWith("-") || arg === "-") {
      urls.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq !== -1 ? arg.slice(0, eq) : arg;
    const value = (): string => (name === arg ? args[++i] ?? "" : arg.slice(eq + 1));
    if (name === "--method") methods.push(value().toUpperCase());
    else if (name === "--post-data" || name === "--body-data") {
      body = true;
      payloads.push(value());
    } else if (name === "--post-file" || name === "--body-file") {
      value();
      body = true;
      uninspectableBody = true;
    } else if (name === arg && WGET_VALUE_FLAGS.has(name)) i += 1;
  }
  return { urls, methods, body, payloads, uninspectableBody };
}

function parseHttpie(args: readonly string[]): HttpRequest {
  const urls: string[] = [];
  const methods: string[] = [];
  const payloads: string[] = [];
  let body = false;
  let uninspectableBody = false;
  let options = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-") && arg !== "-") {
      const eq = arg.indexOf("=");
      const name = arg.startsWith("--") && eq !== -1 ? arg.slice(0, eq) : arg;
      if (name === "--raw") {
        body = true;
        payloads.push(name === arg ? args[++i] ?? "" : arg.slice(eq + 1));
      } else if (HTTPIE_BODY_FLAGS.has(name)) body = true;
      else if (name === arg && HTTPIE_VALUE_FLAGS.has(name)) i += 1;
      continue;
    }
    if (urls.length === 0) {
      if (HTTP_METHODS.has(arg.toUpperCase())) methods.push(arg.toUpperCase());
      else urls.push(arg);
      continue;
    }
    if (HTTPIE_DATA_ITEM_RE.test(arg)) {
      body = true;
      if (HTTPIE_FILE_ITEM_RE.test(arg)) uninspectableBody = true;
      else payloads.push(arg);
    }
  }
  return { urls, methods, body, payloads, uninspectableBody };
}

function parseHttpRequest(client: string, args: readonly string[]): HttpRequest {
  if (client === "curl") return parseCurl(args);
  if (client === "wget") return parseWget(args);
  return parseHttpie(args);
}

function isGithubHost(host: string): boolean {
  return host === "api.github.com" || host === "github.com" || host.endsWith(".github.com") || host.endsWith(".ghe.com");
}

function extractRawGraphqlDocs(payloads: readonly string[]): string[] {
  const docs: string[] = [];
  for (const payload of payloads) {
    const trimmed = payload.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("{")) {
      try {
        const data: unknown = JSON.parse(trimmed);
        if (typeof data === "object" && data !== null && typeof (data as { query?: unknown }).query === "string") {
          docs.push((data as { query: string }).query);
          continue;
        }
      } catch {
        // Fall through to check raw GraphQL document text.
      }
    }
    if (payload.startsWith("query:=")) {
      try {
        const parsed: unknown = JSON.parse(payload.slice("query:=".length));
        if (typeof parsed === "string") {
          docs.push(parsed);
          continue;
        }
      } catch {
        // Ignore invalid raw JSON value.
      }
    } else if (payload.startsWith("query=")) {
      const value = payload.slice("query=".length);
      try {
        docs.push(value.includes("%") ? decodeURIComponent(value.replace(/\+/g, " ")) : value);
      } catch {
        docs.push(value);
      }
      continue;
    }
    docs.push(payload);
  }
  return docs;
}

/** Clean URLs (without query/fragment) written by curl/wget/xh/HTTPie, or [] for non-writes. */
export function rawHttpWriteUrls(argv: readonly string[]): readonly string[] {
  const client = commandName(argv[0]);
  if (!HTTP_CLIENTS.has(client)) return [];
  const req = parseHttpRequest(client, argv.slice(1));
  const isWrite = req.body || req.methods.some((method) => !READ_METHODS.has(method));
  if (!isWrite) return [];
  return req.urls.map((rawUrl) => rawUrl.replace(/[?#].*$/, ""));
}

/** curl/wget/xh/HTTPie against a merge, protection, BB PR merge RPC or GraphQL path, unless a plain GET. */
function checkRawHttp(argv: readonly string[]): Deny | undefined {
  const client = commandName(argv[0]);
  if (!HTTP_CLIENTS.has(client)) return undefined;
  const req = parseHttpRequest(client, argv.slice(1));
  const isWrite = req.body || req.methods.some((method) => !READ_METHODS.has(method));
  if (!isWrite) return undefined;

  let pending: Deny | undefined;
  for (const rawUrl of req.urls) {
    const clean = rawUrl.replace(/[?#].*$/, "");
    if (BB_PR_MERGE_RPC_PATH_RE.test(clean)) return BB_PR_MERGE;
    const path = clean.replace(URL_PREFIX_RE, "");
    if (MERGE_PATH_RE.test(path)) return MERGE;
    if (PROTECTION_PATH_RE.test(path)) {
      pending ??= PROTECTION;
      continue;
    }
    if (!GRAPHQL_PATH_RE.test(path)) continue;
    const docs = extractRawGraphqlDocs(req.payloads);
    for (const doc of docs) {
      const decision = graphqlDocUnhatched(doc);
      if (decision === MERGE) return MERGE;
      if (decision) pending ??= decision;
    }
    const host = (URL_HOST_RE.exec(clean)?.[1] ?? "").replace(/:\d+$/, "").toLowerCase();
    if (isGithubHost(host) && (req.uninspectableBody || docs.length === 0)) {
      pending ??= UNINSPECTED_GRAPHQL;
    }
  }
  return pending;
}

function checkGhApiInvocation(parsed: ParsedGhApi, env: ReadonlyMap<string, string>): Deny | undefined {
  const isGraphql = parsed.endpoints.some((path) => GRAPHQL_PATH_RE.test(path));
  const explicit = [...parsed.methods].some((m) => MUTATING_METHODS.has(m));
  if (isGraphql) {
    for (const doc of parsed.queryDocs) {
      if (doc.trimStart().startsWith("@")) continue;
      const unhatched = graphqlDocUnhatched(doc);
      if (unhatched) return unhatched;
    }
    const uninspectable =
      parsed.hasInput || parsed.queryDocs.length === 0 || parsed.queryDocs.some((doc) => doc.trimStart().startsWith("@"));
    const implicitWrite =
      parsed.implicit
      && !parsed.methods.has("GET")
      && (uninspectable || parsed.queryDocs.some((doc) => graphqlDocMutates(doc) !== false));
    if (!explicit && !implicitWrite && !parsed.hasInput) return undefined;
    if (uninspectable) return UNINSPECTED_GRAPHQL;
    if (!explicit) return IMPLICIT_WRITE;
    return isBypassed(env, MUTATE_BYPASS_VAR) ? undefined : explicitWrite(parsed.methods);
  }

  const implicitWrite = parsed.implicit && !parsed.methods.has("GET");
  if (!explicit && !implicitWrite) return undefined;
  const unhatched = unhatchedPath(parsed.endpoints);
  if (unhatched) return unhatched;
  if (!explicit) return IMPLICIT_WRITE;
  return isBypassed(env, MUTATE_BYPASS_VAR) ? undefined : explicitWrite(parsed.methods);
}

/**
 * The strongest `gh` decision for one resolved command, or undefined.
 * Unhatched and implicit-write decisions win over a hatchable explicit write.
 */
export function checkGithub(argv: readonly string[], env: ReadonlyMap<string, string>): Deny | Ask | undefined {
  if (isPrMerge(argv)) return PR_MERGE;
  if (BB_COMMANDS.has(commandName(argv[0])) && (isBbPrMergeCli(argv) || isBbPrMergeRpc(argv))) return BB_PR_MERGE;
  if (isTokenPrint(argv)) return AUTH_TOKEN;
  const alias = checkAlias(argv, env);
  if (alias) return alias;
  const raw = checkRawHttp(argv);
  if (raw) return raw;
  let pending: Deny | undefined = checkPrDraft(argv, env);
  for (const args of apiInvocations(argv)) {
    const decision = checkGhApiInvocation(parseGhApi(args), env);
    if (!decision) continue;
    if (decision.bypass === undefined) return decision;
    pending ??= decision;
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
const GQL_MERGE_RE = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;
const GQL_PROTECTION_RE = /\b(?:create|update|delete)(?:BranchProtectionRule|RepositoryRuleset)\b/;
const GQL_UNINSPECTED_RE = /--input(?:[\s=]|$)|query=@/;
const RAW_BYPASS_RE = new RegExp(`\\b${MUTATE_BYPASS_VAR}=(\\S*)`);
const RAW_READY_PR_BYPASS_RE = new RegExp(`\\b${READY_PR_BYPASS_VAR}=(\\S*)`);

/** checkPrDraft over the unquoted words from each `gh` to the next separator or `gh`, in one pass. */
function scanRawPrDraft(command: string): Deny | undefined {
  const hatch = RAW_READY_PR_BYPASS_RE.exec(command)?.[1];
  const env = new Map(hatch === undefined ? [] : [[READY_PR_BYPASS_VAR, hatch]]);
  let argv: string[] = [];
  let found: Deny | undefined;
  for (const [token] of command.matchAll(/[;|&()\n]|[^\s;|&()]+/g)) {
    const word = token.replace(/["'`]/g, "");
    const starts = commandName(word) === "gh";
    if (starts || /^[;|&()\n]$/.test(token)) {
      found ??= checkPrDraft(argv, env);
      argv = [];
    }
    if (starts || argv.length > 0) argv.push(word);
  }
  return found ?? checkPrDraft(argv, env);
}

function rawDecision(args: string): Deny | undefined {
  if (GQL_MERGE_RE.test(args)) return MERGE;
  if (GQL_PROTECTION_RE.test(args)) return PROTECTION;
  if (/\bgraphql\b/i.test(args) && GQL_UNINSPECTED_RE.test(args)) return UNINSPECTED_GRAPHQL;
  const method = METHOD_FLAG_RE.exec(args);
  const implicit = IMPLICIT_POST_RE.test(args) && !GET_METHOD_FLAG_RE.test(args);
  if (!method && !implicit) return undefined;
  if (MERGE_PATH_LOOSE_RE.test(args)) return MERGE;
  if (PROTECTION_PATH_LOOSE_RE.test(args)) return PROTECTION;
  if (method) return explicitWrite(new Set([method[1]!.toUpperCase()]));
  return IMPLICIT_WRITE;
}

export function scanRawGithub(command: string): Deny | Ask | undefined {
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
  pending ??= scanRawPrDraft(command);
  return pending ?? (GH_PR_MERGE_RE.test(command) ? PR_MERGE : undefined);
}
