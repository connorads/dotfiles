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
// An ask carries a tier. Tier 3 (merges, exposure, secret paths, supply-chain
// bypasses) needs a human. Tier 2 (worktree wipes) also accepts an automatic
// reviewer such as Codex's guardian. Each adapter names who would answer its
// host's prompt (PromptSignal), and resolveAsk() keeps the ask only when that
// answerer suffices and the command runs alone, so a prompt shows exactly what
// runs. Every other ask becomes a denial with approval guidance.

import { execFileSync } from "node:child_process";
import { homedir } from "node:os";

import { checkCommitAttribution, checkGhAttribution } from "./attribution.ts";
import { checkAws } from "./aws.ts";
import { checkBbWorkflowFile } from "./bb-workflow.ts";
import { checkCua } from "./cua.ts";
import { checkDebugger } from "./debugger.ts";
import { checkDestructive, checkWorktreeWipe, gitSubcommand, isCommit } from "./destructive.ts";
import { accountEmails, checkEmailEgress, inputText, mayHoldAddress } from "./email-egress.ts";
import { hasCurrentCodexAskRules, matchesCodexPromptPrefix } from "./codex-rules.ts";
import { checkExposure } from "./exposure.ts";
import { checkGithub, scanRawGithub } from "./github.ts";
import {
  buildSecretIndex,
  checkShellWords,
  checkToolPath,
  currentSecretIndex,
  matchSecret,
  scanRawSecrets,
  shellSecretAsk,
  type SecretContext,
} from "./secret-paths.ts";
import { gitRepoReader, type GitRepoReader } from "./git-repo.ts";
import {
  commandName,
  isLoneCommand,
  MAX_NESTING,
  mergeEnv,
  parseCommand,
  segmentFromArgv,
  shellQuote,
  type Segment,
} from "./shell.ts";
import { checkStaleBase, createsBranch } from "./stale-base.ts";
import { checkPreferPnpm, checkSupplyChain, scanRawSupplyChain } from "./supply-chain.ts";
import { isLocalCurl } from "./claude-extras.ts";
import { checkWhatsapp } from "./whatsapp.ts";

export type PolicyName =
  | "secret_path"
  | "destructive"
  | "git_add_sweep"
  | "git_hook_bypass"
  | "git_stale_base"
  | "worktree_wipe"
  | "github_mutation"
  | "github_merge"
  | "github_protection"
  | "github_pr_draft"
  | "prefer_pnpm"
  | "bb_workflow_file"
  | "supply_chain_bypass"
  | "email_egress"
  | "exposure"
  | "approval_bypass"
  | "aws_bypass"
  | "whatsapp_bypass"
  | "cua_automation"
  | "debugger_attach"
  | "self_attribution"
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
  /** 3: only a human may approve. 2: an automatic reviewer may approve too. */
  readonly tier: 2 | 3;
}

export type Decision = Pass | Deny | Ask;

export type Request =
  | { readonly kind: "shell"; readonly command: string }
  | { readonly kind: "path"; readonly path: string };

export interface PolicyOptions {
  /** Home-relative secret paths the calling agent may read (its own login token). */
  readonly own?: readonly string[];
  readonly home?: string;
  /** Working directory for bare relative paths. */
  readonly cwd?: string;
  /** Secret paths to use instead of the live srt config. */
  readonly secretPaths?: readonly string[];
  /** Git repository metadata reader; reads from the local filesystem when absent. */
  readonly gitRepo?: GitRepoReader;
}

export const PASS: Pass = { kind: "pass" };

export type AgentName = "claude" | "codex" | "antigravity" | "opencode" | "pi" | "grok" | "eval";

export interface AgentProfile {
  readonly own: readonly string[];
}

// Claude and Antigravity keep their credentials outside the denyRead list,
// so they exempt nothing; every other agent's token stays denied to them.
export const AGENT_PROFILES: Readonly<Record<AgentName, AgentProfile>> = {
  claude: { own: [] },
  codex: { own: [".codex/auth.json"] },
  antigravity: { own: [] },
  opencode: { own: [".local/share/opencode/auth.json"] },
  pi: { own: [".pi/agent/auth.json"] },
  grok: { own: [".grok/auth.json"] },
  eval: { own: [] },
};

/** deny > ask > pass; a denial with no bypass beats one with a bypass; a tier 3 ask beats tier 2; else first wins. */
export function strongest(decisions: Iterable<Decision | undefined>): Decision {
  let deny: Deny | undefined;
  let ask: Ask | undefined;
  for (const decision of decisions) {
    if (decision?.kind === "deny") {
      if (decision.bypass === undefined) return decision;
      deny ??= decision;
    } else if (decision?.kind === "ask" && (ask === undefined || decision.tier > ask.tier)) ask = decision;
  }
  return deny ?? ask ?? PASS;
}

interface Unit {
  readonly segment: Segment;
  readonly env: ReadonlyMap<string, string>;
}

interface Expansion {
  readonly units: Unit[];
  readonly incomplete: string[];
  tooDeep: boolean;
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
function checkCommitFiles(argv: readonly string[], ctx: SecretContext): Ask | undefined {
  const args = gitSubcommand(argv.slice(1))?.[1] ?? [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    let file: string | undefined;
    if (COMMIT_FILE_FLAGS.has(arg)) file = args[i + 1];
    else if (arg.startsWith("--file=") || arg.startsWith("--template=")) file = arg.slice(arg.indexOf("=") + 1);
    else if (/^-[Ft]./.test(arg)) file = arg.slice(2);
    const found = file === undefined ? undefined : matchSecret(file, ctx);
    if (found) return shellSecretAsk(found);
  }
  return undefined;
}

interface Context {
  readonly secrets: SecretContext;
  readonly gitRepo: GitRepoReader;
}

function context(options: PolicyOptions): Context {
  const index = options.secretPaths ? buildSecretIndex(options.secretPaths) : currentSecretIndex();
  const secrets: SecretContext = {
    index,
    own: options.own ?? [],
    home: options.home ?? homedir(),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  };
  return {
    secrets,
    gitRepo: options.gitRepo ?? gitRepoReader((path) => matchSecret(path, { ...secrets, own: [] }) !== undefined),
  };
}

function* unitDecisions(unit: Unit, ctx: Context, priorText: readonly string[]): Generator<Decision | undefined> {
  const { segment, env } = unit;
  const argv = segment.argv;
  yield checkDestructive(argv, env);
  yield checkWorktreeWipe(argv, env);
  if (isCommit(argv)) {
    yield checkCommitFiles(argv, ctx.secrets);
    yield checkCommitAttribution(segment, priorText, ctx.secrets);
    return;
  }
  yield checkShellWords(segment.words, ctx.secrets);
  yield checkGithub(argv, env);
  yield checkGhAttribution(segment, priorText, ctx.secrets);
  yield checkExposure(argv);
  yield checkAws(argv);
  yield checkWhatsapp(argv);
  yield checkCua(argv, env);
  yield checkDebugger(argv, env);
  yield checkPreferPnpm(argv, env);
  yield checkBbWorkflowFile(argv, env, ctx.secrets.cwd);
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
  const priorText: string[] = [];
  for (const unit of acc.units) {
    yield* unitDecisions(unit, ctx, priorText);
    priorText.push(...unit.segment.words, ...unit.segment.stdinBodies);
  }
  if (acc.units.some((unit) => createsBranch(unit.segment.argv))) {
    yield checkStaleBase(command, { cwd: ctx.secrets.cwd, home: ctx.secrets.home, readGitRepo: ctx.gitRepo });
  }
  for (const source of acc.incomplete) {
    yield scanRawSecrets(source, ctx.secrets);
    yield scanRawGithub(source);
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

/** Who would answer the host's approval prompt: the user, an automatic reviewer, or nobody. */
export type PromptSignal = "human" | "reviewer" | "none";

export interface AdapterOptions {
  readonly home?: string;
  readonly cwd?: string;
  readonly secretPaths?: readonly string[];
  /** Claude account addresses; loaded from the Claude configs under home when absent. */
  readonly emails?: readonly string[];
  /** Host environment; process.env when absent. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Whether BB routes Claude full-access approvals to the user; asks `bb` when absent. */
  readonly claudeFullAccessApprovals?: () => boolean;
  /** Whether an interactive `agy` runs this hook; walks the process tree when absent. */
  readonly antigravityPromptable?: () => boolean;
  /** In-process hosts (OpenCode, Pi): who answers their prompt. Default "human". */
  readonly promptSignal?: PromptSignal;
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
  const effectiveCwd = cwd ?? opts.cwd;
  return {
    own: profile.own,
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.secretPaths === undefined ? {} : { secretPaths: opts.secretPaths }),
    ...(effectiveCwd === undefined ? {} : { cwd: effectiveCwd }),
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
    return value.map(shellQuote).join(" ");
  }
  return inputDeny("command is not a string");
}

const NO_PROMPT_TAIL =
  " No prompt here can reach the approver this needs, so the command is blocked: ask the user in chat for explicit "
  + "approval, and have them run it if they agree.";
const LONE_TAIL =
  " An approval prompt must show exactly what runs, so this command has to run alone: no chaining (&&, ||, ;, |, &), "
  + "substitutions, subshells, `bash -c` or similar wrappers, or redirects. Run it as one plain command.";

/** Ask becomes a denial naming the approval route. */
export function askAsDeny(decision: Decision): Decision {
  return decision.kind === "ask"
    ? { kind: "deny", policy: decision.policy, reason: decision.reason + NO_PROMPT_TAIL }
    : decision;
}

/**
 * Keep an ask only for a lone command whose prompt reaches an approver its
 * tier accepts: a human for tier 3, a human or reviewer for tier 2.
 */
export function resolveAsk(decision: Decision, signal: PromptSignal, loneCanonical: boolean): Decision {
  if (decision.kind !== "ask") return decision;
  if (!loneCanonical) return { kind: "deny", policy: decision.policy, reason: decision.reason + LONE_TAIL };
  if (signal === "human" || (signal === "reviewer" && decision.tier === 2)) return decision;
  return askAsDeny(decision);
}

/** A path request, or a shell command that runs alone. */
function lone(command: string | undefined): boolean {
  return command === undefined || isLoneCommand(command);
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

/** BB's provider-claude-code `fullAccessApprovalsEnabled`; false when `bb` cannot say. */
function bbFullAccessApprovals(env: Readonly<Record<string, string | undefined>>): boolean {
  try {
    const out = execFileSync(env["BB_CLI"] || "bb", ["plugin", "config", "provider-claude-code", "--json"], {
      timeout: 3000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return record(record(JSON.parse(out))?.["values"])?.["fullAccessApprovalsEnabled"] === true;
  } catch {
    return false;
  }
}

/**
 * In bypassPermissions under BB, an ask reaches the user only when BB routes
 * full-access approvals to them; otherwise nobody answers it.
 */
function claudeSignal(input: Record<string, unknown>, opts: AdapterOptions): PromptSignal {
  const env = opts.env ?? process.env;
  if (str(input["permission_mode"]) !== "bypassPermissions" || !env["BB_THREAD_ID"]) return "human";
  return (opts.claudeFullAccessApprovals ?? (() => bbFullAccessApprovals(env)))() ? "human" : "none";
}

/**
 * Claude Code PreToolUse. Deny: stderr + exit 2. Ask: permissionDecision ask.
 * After every guard passes on Bash, local-only curl is auto-allowed.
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

  const raw = strongest(decisions);
  const decision = raw.kind === "ask" ? resolveAsk(raw, claudeSignal(input, opts), lone(command)) : raw;
  if (decision.kind === "deny") return claudeDeny(decision.reason);
  if (decision.kind === "ask") return claudeJson({ permissionDecision: "ask", permissionDecisionReason: decision.reason });

  if (tool === "Bash" && command !== undefined && isLocalCurl(command)) {
    return claudeJson({ permissionDecision: "allow" });
  }
  return SILENT;
}

// --- Codex ---

// Codex's parser reads only plain words; `$`, backticks, escapes, globs, `!`,
// or a word-initial `~` or `#` can stop an ask.rules prefix from matching.
const CODEX_UNPLAIN_RE = /[$`\\*?[\]{}!]|(?:^|\s)[~#]/;
const CODEX_PREFIX_TAIL =
  " Codex prompts for this only as a plain command that ~/.codex/rules/ask.rules lists, such as `gh pr merge 12` or "
  + "`git reset --hard`, with no env prefix, wrapper, variables or globs. Run it in that form, or ask the user in chat to run it.";

/**
 * Bypass mode has no approver. Inside BB, Codex's automatic reviewer answers
 * prompts. A standalone Codex asks the user.
 */
function codexSignal(input: Record<string, unknown>, env: Readonly<Record<string, string | undefined>>): PromptSignal {
  if (str(input["permission_mode"]) === "bypassPermissions") return "none";
  return env["BB_THREAD_ID"] || env["BB_SERVER_URL"] || env["BB_HOST_DAEMON_PORT"] ? "reviewer" : "human";
}

/** True when an intact live ask.rules matches the command, so Codex itself prompts. */
function codexPrompts(
  command: string | undefined,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (command === undefined || CODEX_UNPLAIN_RE.test(command)) return false;
  const segment = parseCommand(command).segments[0];
  return segment !== undefined && matchesCodexPromptPrefix(segment.words) && hasCurrentCodexAskRules(home, env);
}

/**
 * Codex PreToolUse. Deny: exit 2 with the reason on stderr. Codex hooks cannot
 * ask, so a kept ask passes silently only when live ask.rules prompts for it.
 */
export function evaluateCodex(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const input = record(payload);
  if (!input) return claudeDeny(inputDeny("payload is not an object").reason);
  const tool = str(input["tool_name"]);
  const toolInput = record(input["tool_input"]);
  if (!tool || !toolInput) return claudeDeny(inputDeny("hook payload is missing tool_name or tool_input").reason);
  const options = policyOptions("codex", opts, str(input["cwd"]));
  const decisions: Decision[] = [];
  let command: string | undefined;
  const parsed = shellCommand(toolInput["command"]);
  if (typeof parsed === "object") decisions.push(parsed);
  else if (parsed !== undefined) {
    command = parsed;
    decisions.push(decide({ kind: "shell", command }, options));
  }
  const egress = emailDecision(tool, toolInput, opts);
  if (egress) decisions.push(egress);
  const env = opts.env ?? process.env;
  const decision = resolveAsk(strongest(decisions), codexSignal(input, env), lone(command));
  if (decision.kind === "pass") return SILENT;
  if (decision.kind === "ask") {
    return codexPrompts(command, opts.home ?? homedir(), env) ? SILENT : claudeDeny(decision.reason + CODEX_PREFIX_TAIL);
  }
  return claudeDeny(decision.reason);
}

// --- Antigravity ---

const ANTIGRAVITY_PATH_TOOLS: ReadonlySet<string> = new Set(["read_file", "write_file", "edit_file"]);
const ANTIGRAVITY_PATH_ARGS = ["Path", "AbsolutePath", "TargetFile", "FilePath"] as const;

export type AntigravityReply =
  | { readonly decision: "allow" }
  | { readonly decision: "deny" | "force_ask"; readonly reason: string };

/** Pass allows, ask forces Antigravity's prompt, deny denies. */
export function antigravityReply(decision: Decision): AntigravityReply {
  if (decision.kind === "pass") return { decision: "allow" };
  return { decision: decision.kind === "ask" ? "force_ask" : "deny", reason: decision.reason };
}

const AGY_NO_PROMPT_FLAGS: ReadonlySet<string> = new Set(["--dangerously-skip-permissions", "--print", "-p"]);

/**
 * True when an interactive `agy` runs this hook: an `agy` among the nearest
 * five ancestors, none started headless or with permissions skipped. ACP full
 * mode (BB) auto-approves force_ask, and its agent is not `agy`.
 */
function agyPromptable(): boolean {
  try {
    const agy: string[][] = [];
    let pid = process.ppid;
    for (let n = 0; n < 5 && pid > 1; n += 1) {
      const out = execFileSync("ps", ["-ww", "-o", "ppid=,args=", "-p", String(pid)], {
        timeout: 1000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const match = /^\s*(\d+)\s+(.*)$/s.exec(out.trim());
      if (!match) break;
      const args = match[2]!.split(/\s+/);
      if (commandName(args[0]) === "agy") agy.push(args);
      pid = Number(match[1]);
    }
    return agy.length > 0 && agy.every((args) => !args.some((arg) => AGY_NO_PROMPT_FLAGS.has(arg)));
  } catch {
    return false;
  }
}

/** Antigravity PreToolUse (camelCase `toolCall`). Replies allow, force_ask or deny JSON on stdout. */
export function evaluateAntigravity(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const reply = (decision: Decision, command?: string): HookOutput => {
    const signal = decision.kind === "ask" && (opts.antigravityPromptable ?? agyPromptable)() ? "human" : "none";
    return {
      exitCode: 0,
      stdout: JSON.stringify(antigravityReply(resolveAsk(decision, signal, lone(command)))) + "\n",
      stderr: "",
    };
  };
  const input = record(payload);
  if (!input) return reply(inputDeny("payload is not an object"));
  const toolCall = record(input["toolCall"]);
  const name = str(toolCall?.["name"]);
  const args = record(toolCall?.["args"]);
  if (!toolCall || !name || !args) return reply(inputDeny("hook payload is missing toolCall name or args"));
  const cwd = str(args["Cwd"]) ?? str(input["cwd"]);
  const options = policyOptions("antigravity", opts, cwd);
  if (name === "run_command") {
    const parsed = shellCommand(args["CommandLine"]);
    if (typeof parsed === "object") return reply(parsed);
    return parsed === undefined ? reply(PASS) : reply(decide({ kind: "shell", command: parsed }, options), parsed);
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
  const signal = opts.promptSignal ?? "human";
  return strongest(
    event.resources.map((resource) =>
      shell
        ? resolveAsk(decide({ kind: "shell", command: resource }, options), signal, isLoneCommand(resource))
        : decide({ kind: "path", path: resource }, options),
    ),
  );
}

// --- Pi (in-process) ---

const PI_PATH_TOOLS: ReadonlySet<string> = new Set(["read", "edit", "write", "grep", "find", "ls"]);

export interface PiBlock {
  readonly block: true;
  readonly reason: string;
}

/** Pi tool call decision. An ask remains only for a lone command and a human approver (opts.promptSignal, default human). */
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
    if (parsed === undefined) return PASS;
    return resolveAsk(decide({ kind: "shell", command: parsed }, options), opts.promptSignal ?? "human", isLoneCommand(parsed));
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
  const final = piDecision(toolName, input, { ...opts, promptSignal: "none" });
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
  let command: string | undefined;
  if (GROK_SHELL_TOOLS.has(tool)) {
    const parsed = shellCommand(toolInput["command"]);
    if (typeof parsed === "object") decisions.push(parsed);
    else if (parsed !== undefined) {
      command = parsed;
      decisions.push(decide({ kind: "shell", command }, options));
    }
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

  const mode = str(input["permissionMode"]) ?? str(input["permission_mode"]);
  const decision = resolveAsk(strongest(decisions), mode === "bypassPermissions" ? "none" : "human", lone(command));
  if (decision.kind === "deny") return claudeDeny(decision.reason);
  if (decision.kind === "ask") {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ decision: "ask", reason: decision.reason }) + "\n",
      stderr: "",
    };
  }
  return SILENT;
}
