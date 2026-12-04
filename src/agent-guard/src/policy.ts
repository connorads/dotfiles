// Policy core and agent adapters.
//
// decide() parses a shell command into segments (see shell.ts), expands the
// commands each segment runs in turn (`bash -c`, `eval`, `find -exec`,
// substitutions, a heredoc fed to a shell) and runs every rule on every
// segment. Precedence is deny > ask > pass. Among denials, one without a
// self-typeable bypass wins, so the agent sees the reason it cannot route
// around first.
//
// git/dotfiles commit segments skip the textual rules, so a message that
// mentions a path or flag never trips them. The exemption is per segment:
// `git commit -m x && cat <secret>` still denies the second command.
//
// Adapters map a Decision onto each host's hook contract. Hosts without an
// interactive ask (Codex, Pi) turn ask into a denial that tells the agent to
// get the user's explicit approval.

import { homedir } from "node:os";

import { checkDestructive, checkWorktreeWipe, gitSubcommand, isCommit } from "./destructive.ts";
import { accountEmails, checkEmailEgress, inputText, mayHoldAddress } from "./email-egress.ts";
import { checkGithub, scanRawGithub } from "./github.ts";
import {
  buildSecretIndex,
  checkShellWords,
  checkToolPath,
  currentSecretIndex,
  isBypassed,
  matchSecret,
  scanRawSecrets,
  SECRETS_BYPASS_VAR,
  shellSecretDeny,
  type SecretContext,
} from "./secret-paths.ts";
import { parseCommand, segmentFromArgv, type Segment } from "./shell.ts";
import { checkPreferPnpm, checkSupplyChain, scanRawSupplyChain } from "./supply-chain.ts";
import { isLocalCurl, stripAttribution } from "./claude-extras.ts";

export type PolicyName =
  | "secret_path"
  | "destructive"
  | "git_add_sweep"
  | "git_hook_bypass"
  | "worktree_wipe"
  | "github_mutation"
  | "github_merge"
  | "github_protection"
  | "prefer_pnpm"
  | "supply_chain_bypass"
  | "email_egress"
  | "policy_input";

export interface Pass {
  readonly kind: "pass";
}

export interface Deny {
  readonly kind: "deny";
  readonly policy: PolicyName;
  readonly reason: string;
  /** Env var the agent may prefix to opt out deliberately, when the rule has one. */
  readonly bypass?: string;
}

export interface Ask {
  readonly kind: "ask";
  readonly policy: PolicyName;
  readonly reason: string;
}

export type Decision = Pass | Deny | Ask;

export type Request =
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "path"; readonly path: string };

export interface PolicyOptions {
  /** Home-relative secret paths the calling agent may read (its own login token). */
  readonly own?: readonly string[];
  /** Deny `gh pr merge` itself. Off for Claude, whose permissions.ask rule gates it. Default true. */
  readonly coverPrMerge?: boolean;
  readonly home?: string;
  /** Working directory for bare relative paths. */
  readonly cwd?: string;
  /** Secret paths to use instead of the live srt config. */
  readonly secretPaths?: readonly string[];
}

export const PASS: Pass = { kind: "pass" };

export type AgentName = "claude" | "codex" | "antigravity" | "opencode" | "pi" | "grok" | "eval";

export interface AgentProfile {
  readonly own: readonly string[];
  readonly coverPrMerge: boolean;
}

// Claude and Antigravity keep their credentials outside the denyRead list,
// so they exempt nothing; every other agent's token stays denied to them.
export const AGENT_PROFILES: Readonly<Record<AgentName, AgentProfile>> = {
  claude: { own: [], coverPrMerge: false },
  codex: { own: [".codex/auth.json"], coverPrMerge: true },
  antigravity: { own: [], coverPrMerge: true },
  opencode: { own: [".local/share/opencode/auth.json"], coverPrMerge: true },
  pi: { own: [".pi/agent/auth.json"], coverPrMerge: true },
  grok: { own: [".grok/auth.json"], coverPrMerge: true },
  eval: { own: [], coverPrMerge: true },
};

/** deny > ask > pass; a denial with no bypass beats one with a bypass; else first wins. */
export function strongest(decisions: Iterable<Decision | undefined>): Decision {
  let deny: Deny | undefined;
  let ask: Ask | undefined;
  for (const decision of decisions) {
    if (decision?.kind === "deny") {
      if (decision.bypass === undefined) return decision;
      deny ??= decision;
    } else if (decision?.kind === "ask") ask ??= decision;
  }
  return deny ?? ask ?? PASS;
}

const MAX_NESTING = 8;

interface Unit {
  readonly segment: Segment;
  readonly env: ReadonlyMap<string, string>;
}

interface Expansion {
  readonly units: Unit[];
  readonly incomplete: string[];
  tooDeep: boolean;
}

function mergeEnv(outer: ReadonlyMap<string, string>, inner: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (outer.size === 0) return inner;
  if (inner.size === 0) return outer;
  return new Map([...outer, ...inner]);
}

function addSegment(segment: Segment, inherited: ReadonlyMap<string, string>, depth: number, acc: Expansion): void {
  const env = mergeEnv(inherited, segment.env);
  acc.units.push({ segment, env });
  for (const nested of segment.nested) {
    if (depth + 1 > MAX_NESTING) {
      acc.tooDeep = true;
      return;
    }
    if (nested.kind === "source") expand(nested.text, env, depth + 1, acc);
    else addSegment(segmentFromArgv(nested.argv), env, depth + 1, acc);
  }
}

function expand(source: string, inherited: ReadonlyMap<string, string>, depth: number, acc: Expansion): void {
  if (depth > MAX_NESTING) {
    acc.tooDeep = true;
    return;
  }
  const parsed = parseCommand(source);
  if (!parsed.complete) acc.incomplete.push(source);
  for (const segment of parsed.segments) addSegment(segment, inherited, depth, acc);
  for (const substitution of parsed.substitutions) expand(substitution, inherited, depth + 1, acc);
}

const COMMIT_FILE_FLAGS: ReadonlySet<string> = new Set(["-F", "--file", "-t", "--template"]);

/** Message files a commit reads: a secret there would land in history. */
function checkCommitFiles(argv: readonly string[], env: ReadonlyMap<string, string>, ctx: SecretContext): Deny | undefined {
  if (isBypassed(env, SECRETS_BYPASS_VAR)) return undefined;
  const args = gitSubcommand(argv.slice(1))?.[1] ?? [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let file: string | undefined;
    if (COMMIT_FILE_FLAGS.has(arg)) file = args[i + 1];
    else if (arg.startsWith("--file=") || arg.startsWith("--template=")) file = arg.slice(arg.indexOf("=") + 1);
    else if (/^-[Ft]./.test(arg)) file = arg.slice(2);
    const found = file === undefined ? undefined : matchSecret(file, ctx);
    if (found) return shellSecretDeny(found);
  }
  return undefined;
}

interface Context {
  readonly secrets: SecretContext;
  readonly coverPrMerge: boolean;
}

function context(options: PolicyOptions): Context {
  const index = options.secretPaths ? buildSecretIndex(options.secretPaths) : currentSecretIndex();
  return {
    secrets: {
      index,
      own: options.own ?? [],
      home: options.home ?? homedir(),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    },
    coverPrMerge: options.coverPrMerge ?? true,
  };
}

function* unitDecisions(unit: Unit, ctx: Context): Generator<Decision | undefined> {
  const { segment, env } = unit;
  const argv = segment.argv;
  yield checkDestructive(argv, env);
  yield checkWorktreeWipe(argv, env);
  if (isCommit(argv)) {
    yield checkCommitFiles(argv, env, ctx.secrets);
    return;
  }
  yield checkShellWords(segment.words, env, ctx.secrets);
  yield checkGithub(argv, env, ctx.coverPrMerge);
  yield checkPreferPnpm(argv, env);
  yield checkSupplyChain(argv, segment.words);
}

function* shellDecisions(command: string, ctx: Context): Generator<Decision | undefined> {
  const acc: Expansion = { units: [], incomplete: [], tooDeep: false };
  expand(command, new Map(), 0, acc);
  if (acc.tooDeep) {
    yield {
      kind: "deny",
      policy: "policy_input",
      reason: `This command nests commands more than ${MAX_NESTING} levels deep, beyond what the guard inspects. Split it into simpler commands.`,
    };
  }
  for (const unit of acc.units) yield* unitDecisions(unit, ctx);
  for (const source of acc.incomplete) {
    yield scanRawSecrets(source, ctx.secrets);
    yield scanRawGithub(source, ctx.coverPrMerge);
    yield scanRawSupplyChain(source);
  }
}

export function decide(request: Request, options: PolicyOptions = {}): Decision {
  const ctx = context(options);
  if (request.kind === "path") return checkToolPath(request.path, ctx.secrets) ?? PASS;
  return strongest(shellDecisions(request.command, ctx));
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

/** A CLI hook's reply: what to write to stdout and stderr, and the exit code. */
export interface HookOutput {
  readonly exitCode: 0 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

export interface AdapterOptions {
  readonly home?: string;
  readonly secretPaths?: readonly string[];
  /** Claude account addresses; loaded from the Claude configs under home when absent. */
  readonly emails?: readonly string[];
}

const SILENT: HookOutput = { exitCode: 0, stdout: "", stderr: "" };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function policyOptions(agent: AgentName, opts: AdapterOptions, cwd: string | undefined): PolicyOptions {
  const profile = AGENT_PROFILES[agent];
  return {
    own: profile.own,
    coverPrMerge: profile.coverPrMerge,
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.secretPaths === undefined ? {} : { secretPaths: opts.secretPaths }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

function emailDecision(tool: string, toolInput: unknown, opts: AdapterOptions): Decision | undefined {
  if (!mayHoldAddress(inputText(toolInput))) return undefined;
  const emails = opts.emails ?? accountEmails(opts.home ?? homedir());
  return checkEmailEgress(tool, toolInput, emails);
}

function inputDeny(detail: string): Deny {
  return { kind: "deny", policy: "policy_input", reason: `agent-guard could not read this tool call (${detail}), so it is blocked.` };
}

/** Shell command from a hook's tool input: a string, or an argv array. */
function shellCommand(value: unknown): string | Deny | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.every((part) => typeof part === "string")) {
    return value.map((part: string) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
  }
  return inputDeny("command is not a string");
}

const NO_PROMPT_TAIL =
  " This host cannot prompt, so the command is blocked: ask the user in chat for explicit approval, and have them run it if they agree.";

/** For hosts with no interactive ask: ask becomes a denial naming the approval route. */
export function askAsDeny(decision: Decision): Decision {
  return decision.kind === "ask"
    ? { kind: "deny", policy: decision.policy, reason: decision.reason + NO_PROMPT_TAIL }
    : decision;
}

// --- Claude Code ---

const CLAUDE_SHELL_TOOLS: ReadonlySet<string> = new Set(["Bash", "Monitor"]);
const CLAUDE_EMAIL_TOOLS: ReadonlySet<string> = new Set(["Bash", "Monitor", "WebFetch", "WebSearch"]);
const CLAUDE_PATH_FIELDS: ReadonlyMap<string, string> = new Map([
  ["Read", "file_path"],
  ["Edit", "file_path"],
  ["MultiEdit", "file_path"],
  ["Write", "file_path"],
  ["NotebookEdit", "notebook_path"],
  ["Grep", "path"],
  ["Glob", "path"],
]);

function claudeDeny(reason: string): HookOutput {
  return { exitCode: 2, stdout: "", stderr: reason + "\n" };
}

function claudeJson(hookSpecificOutput: Record<string, unknown>): HookOutput {
  return {
    exitCode: 0,
    stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...hookSpecificOutput } }) + "\n",
    stderr: "",
  };
}

/**
 * Claude Code PreToolUse. Deny: stderr + exit 2. Ask: permissionDecision ask.
 * After every guard passes on Bash, self-attribution is stripped
 * (updatedInput) and local-only curl is auto-allowed.
 */
export function evaluateClaude(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const input = record(payload);
  if (!input) return claudeDeny(inputDeny("payload is not an object").reason);
  const tool = str(input["tool_name"]);
  const toolInput = record(input["tool_input"]);
  if (!tool || !toolInput) return claudeDeny(inputDeny("hook payload is missing tool_name or tool_input").reason);
  const cwd = str(input["cwd"]);
  const options = policyOptions("claude", opts, cwd);

  const decisions: Decision[] = [];
  let command: string | undefined;
  if (CLAUDE_SHELL_TOOLS.has(tool)) {
    const parsed = shellCommand(toolInput["command"]);
    if (typeof parsed === "object") decisions.push(parsed);
    else if (parsed !== undefined) {
      command = parsed;
      decisions.push(decide({ kind: "shell", command }, options));
    }
  }
  const pathField = CLAUDE_PATH_FIELDS.get(tool);
  const path = pathField === undefined ? undefined : str(toolInput[pathField]);
  if (path) decisions.push(decide({ kind: "path", path }, options));
  if (CLAUDE_EMAIL_TOOLS.has(tool)) {
    const egress = emailDecision(tool, toolInput, opts);
    if (egress) decisions.push(egress);
  }

  const decision = strongest(decisions);
  if (decision.kind === "deny") return claudeDeny(decision.reason);
  if (decision.kind === "ask") return claudeJson({ permissionDecision: "ask", permissionDecisionReason: decision.reason });

  if (tool === "Bash" && command !== undefined) {
    const cleaned = stripAttribution(command, { home: opts.home ?? homedir(), ...(cwd === undefined ? {} : { cwd }) });
    if (cleaned !== undefined) {
      return claudeJson({
        permissionDecision: cleaned.standaloneCommit ? "allow" : "ask",
        ...(cleaned.standaloneCommit ? {} : { permissionDecisionReason: "Stripped self-attribution; confirm command before running." }),
        updatedInput: { ...toolInput, command: cleaned.command },
      });
    }
    if (isLocalCurl(command)) return claudeJson({ permissionDecision: "allow" });
  }
  return SILENT;
}

// --- Codex ---

/** Codex PreToolUse: deny (and ask, which Codex cannot prompt for) exit 2 with the reason on stderr. */
export function evaluateCodex(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const input = record(payload);
  if (!input) return claudeDeny(inputDeny("payload is not an object").reason);
  const tool = str(input["tool_name"]);
  const toolInput = record(input["tool_input"]);
  if (!tool || !toolInput) return claudeDeny(inputDeny("hook payload is missing tool_name or tool_input").reason);
  const options = policyOptions("codex", opts, str(input["cwd"]));
  const decisions: Decision[] = [];
  const parsed = shellCommand(toolInput["command"]);
  if (typeof parsed === "object") decisions.push(parsed);
  else if (parsed !== undefined) decisions.push(decide({ kind: "shell", command: parsed }, options));
  const egress = emailDecision(tool, toolInput, opts);
  if (egress) decisions.push(egress);
  const decision = askAsDeny(strongest(decisions));
  return decision.kind === "pass" ? SILENT : claudeDeny(decision.reason);
}

// --- Antigravity ---

const ANTIGRAVITY_PATH_TOOLS: ReadonlySet<string> = new Set(["read_file", "write_file", "edit_file"]);
const ANTIGRAVITY_PATH_ARGS = ["Path", "AbsolutePath", "TargetFile", "FilePath"] as const;

export type AntigravityReply =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly reason: string };

export function antigravityReply(decision: Decision): AntigravityReply {
  const effective = askAsDeny(decision);
  return effective.kind === "pass" ? { decision: "allow" } : { decision: "deny", reason: effective.reason };
}

/** Antigravity PreToolUse (camelCase `toolCall`). Replies allow or deny JSON on stdout (ask maps to deny because ACP full mode auto-approves ask/force_ask). */
export function evaluateAntigravity(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const reply = (decision: Decision): HookOutput => ({
    exitCode: 0,
    stdout: JSON.stringify(antigravityReply(decision)) + "\n",
    stderr: "",
  });
  const input = record(payload);
  if (!input) return reply(inputDeny("payload is not an object"));
  const toolCall = record(input["toolCall"]);
  const name = str(toolCall?.["name"]);
  const args = record(toolCall?.["args"]);
  if (!toolCall || !name || !args) return reply(inputDeny("hook payload is missing toolCall name or args"));
  const options = policyOptions("antigravity", opts, undefined);
  if (name === "run_command") {
    const parsed = shellCommand(args["CommandLine"]);
    if (typeof parsed === "object") return reply(parsed);
    return reply(parsed === undefined ? PASS : decide({ kind: "shell", command: parsed }, options));
  }
  if (ANTIGRAVITY_PATH_TOOLS.has(name)) {
    const decisions = ANTIGRAVITY_PATH_ARGS.map((key) => str(args[key]))
      .filter((path): path is string => Boolean(path))
      .map((path) => decide({ kind: "path", path }, options));
    return reply(strongest(decisions));
  }
  return reply(PASS);
}

// --- OpenCode (in-process) ---

export interface OpenCodePermission {
  readonly action: string;
  readonly resources: readonly string[];
}

const OPENCODE_SHELL_ACTIONS: ReadonlySet<string> = new Set(["shell", "bash"]);
const OPENCODE_PATH_ACTIONS: ReadonlySet<string> = new Set(["read", "edit", "write", "grep", "glob", "list"]);

/** OpenCode permission evaluation: the strongest decision across every resource. */
export function evaluateOpenCode(event: OpenCodePermission, opts: AdapterOptions & { readonly cwd?: string } = {}): Decision {
  const action = event.action.toLowerCase();
  const shell = OPENCODE_SHELL_ACTIONS.has(action);
  if (!shell && !OPENCODE_PATH_ACTIONS.has(action)) return PASS;
  if (event.resources.length === 0) {
    return { kind: "deny", policy: "policy_input", reason: "Guarded action has no resources to inspect, so it is blocked." };
  }
  const options = policyOptions("opencode", opts, opts.cwd);
  return strongest(
    event.resources.map((resource) =>
      decide(shell ? { kind: "shell", command: resource } : { kind: "path", path: resource }, options),
    ),
  );
}

// --- Pi (in-process) ---

const PI_PATH_TOOLS: ReadonlySet<string> = new Set(["read", "edit", "write", "grep", "find", "ls"]);

export interface PiBlock {
  readonly block: true;
  readonly reason: string;
}

/** Pi tool call decision, ask included, for a host that can prompt the user. */
export function piDecision(
  toolName: string,
  input: Record<string, unknown>,
  opts: AdapterOptions & { readonly cwd?: string } = {},
): Decision {
  const name = toolName.toLowerCase();
  const options = policyOptions("pi", opts, opts.cwd);
  if (name === "bash") {
    const parsed = shellCommand(input["command"]);
    if (typeof parsed === "object") return parsed;
    return parsed === undefined ? PASS : decide({ kind: "shell", command: parsed }, options);
  }
  if (PI_PATH_TOOLS.has(name)) {
    const path = str(input["path"]);
    return path ? decide({ kind: "path", path }, options) : PASS;
  }
  return PASS;
}

/** Pi tool_call handler result: a block, or undefined to let the call run. Ask blocks (no prompt). */
export function evaluatePi(
  toolName: string,
  input: Record<string, unknown>,
  opts: AdapterOptions & { readonly cwd?: string } = {},
): PiBlock | undefined {
  const final = askAsDeny(piDecision(toolName, input, opts));
  return final.kind === "pass" ? undefined : { block: true, reason: final.reason };
}

// --- Grok CLI ---

const GROK_SHELL_TOOLS: ReadonlySet<string> = new Set(["run_terminal_command", "Bash", "Shell"]);
const GROK_EMAIL_TOOLS: ReadonlySet<string> = new Set([
  "run_terminal_command",
  "Bash",
  "Shell",
  "web_fetch",
  "WebFetch",
  "Fetch",
  "web_search",
  "WebSearch",
]);
const GROK_PATH_FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["read_file", ["target_file", "file_path", "path"]],
  ["Read", ["target_file", "file_path", "path"]],
  ["search_replace", ["file_path", "path", "target_file"]],
  ["hashline_edit", ["file_path", "path", "target_file"]],
  ["Edit", ["file_path", "path", "target_file"]],
  ["MultiEdit", ["file_path", "path", "target_file"]],
  ["Write", ["file_path", "path", "target_file"]],
  ["write", ["file_path", "path", "target_file"]],
  ["StrReplace", ["path", "file_path", "target_file"]],
  ["EditNotebook", ["target_notebook", "notebook_path", "path"]],
  ["NotebookEdit", ["target_notebook", "notebook_path", "path"]],
  ["grep", ["path", "directory", "target_directory"]],
  ["Grep", ["path", "directory", "target_directory"]],
  ["list_dir", ["path", "directory", "target_directory"]],
  ["Glob", ["path", "directory", "target_directory"]],
  ["LS", ["path", "directory", "target_directory"]],
  ["List", ["path", "directory", "target_directory"]],
]);

/**
 * Grok Build CLI PreToolUse. Accepts Grok's camelCase and snake_case keys,
 * denies truncated inputs (`toolInputTruncated: true`), and fails closed on
 * ask when permissionMode is `bypassPermissions`.
 */
export function evaluateGrok(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const input = record(payload);
  if (!input) return claudeDeny(inputDeny("payload is not an object").reason);
  if (input["toolInputTruncated"] === true || input["tool_input_truncated"] === true) {
    return claudeDeny(inputDeny("Grok truncated toolInput before inspection").reason);
  }
  const tool = str(input["toolName"]) ?? str(input["tool_name"]);
  const toolInput = record(input["toolInput"]) ?? record(input["tool_input"]);
  if (!tool || !toolInput) return claudeDeny(inputDeny("hook payload is missing toolName or toolInput").reason);
  const cwd = str(toolInput["cwd"]) ?? str(input["cwd"]);
  const options = policyOptions("grok", opts, cwd);

  const decisions: Decision[] = [];
  if (GROK_SHELL_TOOLS.has(tool)) {
    const parsed = shellCommand(toolInput["command"]);
    if (typeof parsed === "object") decisions.push(parsed);
    else if (parsed !== undefined) decisions.push(decide({ kind: "shell", command: parsed }, options));
  }
  const pathFields = GROK_PATH_FIELDS.get(tool);
  if (pathFields) {
    for (const key of pathFields) {
      const path = str(toolInput[key]);
      if (path) decisions.push(decide({ kind: "path", path }, options));
    }
  }
  if (GROK_EMAIL_TOOLS.has(tool)) {
    const egress = emailDecision(tool, toolInput, opts);
    if (egress) decisions.push(egress);
  }

  const decision = strongest(decisions);
  if (decision.kind === "deny") return claudeDeny(decision.reason);
  if (decision.kind === "ask") {
    const mode = str(input["permissionMode"]) ?? str(input["permission_mode"]);
    if (mode === "bypassPermissions") {
      const denied = askAsDeny(decision);
      return denied.kind === "pass" ? SILENT : claudeDeny(denied.reason);
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: "ask", reason: decision.reason }) + "\n",
      stderr: "",
    };
  }
  return SILENT;
}
