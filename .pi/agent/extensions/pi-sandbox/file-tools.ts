/**
 * Confined host file tools. Pi's own read/write/edit/grep/find/ls
 * definitions are re-registered unchanged (schema, prompts, renderers,
 * argument preparation) with an execute that, in sandboxed modes:
 * 1. gates the call against the policy and hard-denies early,
 * 2. reviews outside-workspace writes once (auto reviewer or ask prompt),
 * 3. re-checks the policy and target after approval and after the mutation
 *    queue wait, rejecting any change (TOCTOU closure),
 * 4. runs Pi's tool code in a per-call Seatbelt worker whose profile only
 *    lets it write the one approved canonical target.
 * Full mode calls the original definitions directly.
 */

import { lstatSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getPackageDir,
  VERSION,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

import { buildFileWorkerEnv, trustedSearchPath } from "./env-scrub.ts";
import { classifyWriteTarget, evaluateFileTool, proposedWriteTexts, resolveFileToolTarget, type FileGateVerdict } from "./file-gate.ts";
import { runFileWorker } from "./file-worker-client.ts";
import { isFileToolName, type FileToolName, type FileWorkerRequest } from "./file-worker-protocol.ts";
import type { OneShotGrantStore } from "./grants.ts";
import type { FileIdentity } from "./safe-file.ts";
import { compileFileWorkerProfile } from "./seatbelt-profile.ts";
import type { EscalationRequest, ResolvedSandboxPolicy, SandboxMode } from "./types.ts";

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
export const FILE_WORKER_PATH = path.join(EXTENSION_DIR, "file-worker.ts");

/** Code the confined worker executes. Sandboxed writes to it are always denied. */
export const FILE_WORKER_CODE: readonly string[] = [
  "file-worker.ts",
  "file-worker-protocol.ts",
  "file-gate.ts",
  "glob.ts",
  "protected-paths.ts",
  "safe-file.ts",
  "types.ts",
].map((name) => path.join(EXTENSION_DIR, name));

const MUTATING_TOOLS: ReadonlySet<FileToolName> = new Set(["write", "edit"]);
const SEARCH_TOOLS: ReadonlySet<FileToolName> = new Set(["grep", "find", "ls"]);

export interface EscalationDecision {
  readonly approved: boolean;
  readonly source: string;
  readonly rationale: string;
}

/** Everything the confined tools need from the extension shell. */
export interface FileToolHost {
  mode(): SandboxMode;
  /** Reloads the policy from disk for this context. */
  loadPolicy(ctx: ExtensionContext): ResolvedSandboxPolicy;
  sessionTmpDir(): string | null;
  review(ctx: ExtensionContext, request: EscalationRequest, signal: AbortSignal | undefined): Promise<EscalationDecision>;
  readonly grants: OneShotGrantStore;
  autoResizeImages(): boolean;
}

export type ToolOwnership = "owned" | "foreign" | "unknown";

/** Whether the effective tool registered under `toolName` is this extension's. */
export function fileToolOwnership(pi: ExtensionAPI, toolName: string): ToolOwnership {
  const getAllTools = (pi as Partial<ExtensionAPI>).getAllTools;
  if (typeof getAllTools !== "function") return "unknown";
  const info = getAllTools.call(pi).find((tool) => tool.name === toolName);
  if (!info) return "unknown";
  let source: string;
  try {
    source = realpathSync(info.sourceInfo.path);
  } catch {
    source = path.resolve(info.sourceInfo.path);
  }
  const ownDir = realpathSync(EXTENSION_DIR);
  return source === ownDir || source.startsWith(`${ownDir}/`) ? "owned" : "foreign";
}

function fail(message: string): never {
  throw new Error(message);
}

function sameVerdict(a: FileGateVerdict, b: FileGateVerdict): boolean {
  if (a.decision !== b.decision) return false;
  if (a.decision === "allow" || b.decision === "allow") return true;
  if (a.decision === "escalate" && b.decision === "escalate" && a.scope !== b.scope) return false;
  return a.resolvedPath === b.resolvedPath;
}

function identityOf(target: string): FileIdentity | null {
  let stats;
  try {
    stats = lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (!stats.isFile()) fail(`pi-sandbox: ${target} is not a regular file`);
  if (stats.nlink !== 1) fail(`pi-sandbox: ${target} has ${stats.nlink} hard links; refusing to modify it`);
  return { dev: stats.dev, ino: stats.ino };
}

/** Missing ancestors of `target` (outermost first), stopping at the first existing directory. */
function missingDirectories(target: string): string[] {
  const missing: string[] = [];
  let dir = path.dirname(target);
  for (;;) {
    try {
      if (!statSync(dir).isDirectory()) fail(`pi-sandbox: ${dir} is not a directory`);
      return missing.reverse();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    missing.push(dir);
    const parent = path.dirname(dir);
    if (parent === dir) return missing.reverse();
    dir = parent;
  }
}

function isProtectedFromSandbox(p: string, policy: ResolvedSandboxPolicy): boolean {
  return classifyWriteTarget([p], p, policy).decision !== "inside-allow-write";
}

interface ConfinedCall {
  readonly tool: FileToolName;
  readonly params: Record<string, unknown>;
  readonly ctx: ExtensionContext;
  readonly signal: AbortSignal | undefined;
}

interface Approval {
  readonly verdict: FileGateVerdict;
  readonly grantToken: string | null;
  /** The review decision that approved an escalated call, shown with its result. */
  readonly decision: EscalationDecision | null;
}

/** Same shape as the bash retry note, so approvals are visible to the agent and the user. */
function approvalNote(mode: SandboxMode, decision: EscalationDecision): string {
  return `[pi-sandbox (${mode}) approved once via ${decision.source}: ${decision.rationale}]`;
}

/** True when an escalated write may create missing directories: only inside allowWrite. */
function mayCreateDirectories(verdict: FileGateVerdict): boolean {
  return verdict.decision === "allow" || (verdict.decision === "escalate" && verdict.scope === "review-required");
}

function grantKey(call: ConfinedCall, target: string) {
  return { kind: "file-write", cwd: call.ctx.cwd, command: `${call.tool}:${JSON.stringify(call.params)}`, targetPath: target };
}

export class ConfinedFileTools {
  readonly #host: FileToolHost;

  constructor(host: FileToolHost) {
    this.#host = host;
  }

  async execute(call: ConfinedCall): Promise<AgentToolResult<unknown>> {
    const mode = this.#host.mode();
    const approval = await this.#approve(call);
    const target = resolveFileToolTarget(call.tool, call.params, call.ctx.cwd, this.#host.loadPolicy(call.ctx));
    const canonical = target?.ok ? target.canonical : null;
    const run = () => this.#runApproved(call, approval, mode);
    if (MUTATING_TOOLS.has(call.tool) && canonical) return withFileMutationQueue(canonical, run);
    return run();
  }

  async #approve(call: ConfinedCall): Promise<Approval> {
    const policy = this.#checkedPolicy(call.ctx);
    const verdict = evaluateFileTool(call.tool, call.params, call.ctx.cwd, policy);
    if (verdict.decision === "hard-deny") fail(verdict.reason);
    if (verdict.decision === "allow") return { verdict, grantToken: null, decision: null };

    const preview = proposedWriteTexts(call.tool, call.params).join("\n...\n");
    const decision = await this.#host.review(
      call.ctx,
      { kind: "file-write", cwd: call.ctx.cwd, toolName: call.tool, targetPath: verdict.resolvedPath, contentPreview: preview },
      call.signal,
    );
    if (!decision.approved) {
      fail(`pi-sandbox (${this.#host.mode()}) denied ${call.tool} on ${verdict.resolvedPath} [${decision.source}]: ${decision.rationale}`);
    }
    return { verdict, grantToken: this.#host.grants.issue(grantKey(call, verdict.resolvedPath)), decision };
  }

  #checkedPolicy(ctx: ExtensionContext): ResolvedSandboxPolicy {
    const policy = this.#host.loadPolicy(ctx);
    if (!policy.baseStatus.ok) {
      fail(`pi-sandbox (${this.#host.mode()}) failed closed: invalid base sandbox policy (${policy.baseStatus.reason}).`);
    }
    return policy;
  }

  async #runApproved(call: ConfinedCall, approval: Approval, approvedMode: SandboxMode): Promise<AgentToolResult<unknown>> {
    // Re-check everything after review and queue waits: the policy, mode and target must be unchanged.
    if (this.#host.mode() !== approvedMode) fail("pi-sandbox: sandbox mode changed after approval; retry the call");
    const policy = this.#checkedPolicy(call.ctx);
    const verdict = evaluateFileTool(call.tool, call.params, call.ctx.cwd, policy);
    if (verdict.decision === "hard-deny") fail(verdict.reason);
    if (!sameVerdict(verdict, approval.verdict)) fail("pi-sandbox: policy or target changed after approval; retry the call");
    if (approval.grantToken !== null && approval.verdict.decision === "escalate") {
      if (!this.#host.grants.consume(grantKey(call, approval.verdict.resolvedPath), approval.grantToken)) {
        fail("pi-sandbox failed closed: one-shot grant invalid");
      }
    }

    const request = this.#buildRequest(call, policy, verdict);
    const profile = compileFileWorkerProfile({
      policy,
      sessionTmpDir: request.scratchDir,
      writeTarget: request.mutationTarget,
      createDirs: request.mutationTarget && mayCreateDirectories(verdict) ? missingDirectories(request.mutationTarget) : [],
    });
    if (!profile.ok) fail(`pi-sandbox failed closed: cannot compile file-tool profile (${profile.reason})`);

    const response = await runFileWorker({
      request,
      profile: profile.compiled,
      nodePath: process.execPath,
      workerPath: FILE_WORKER_PATH,
      env: buildFileWorkerEnv({
        path: trustedSearchPath(process.env["PATH"] ?? "/usr/bin:/bin", policy.filesystem.allowWrite),
        home: policy.homeDir ?? process.env["HOME"] ?? "/",
        tmpDir: request.scratchDir,
        ...(process.env["LANG"] ? { lang: process.env["LANG"] } : {}),
      }),
      ...(call.signal ? { signal: call.signal } : {}),
    });
    if (!response.ok) fail(response.error);
    // SAFETY: the worker ran Pi's own definition for this tool; content blocks pass through unchanged.
    const result = response.result as AgentToolResult<unknown>;
    if (approval.decision === null) return result;
    return { ...result, content: [...result.content, { type: "text", text: approvalNote(approvedMode, approval.decision) }] };
  }

  #buildRequest(call: ConfinedCall, policy: ResolvedSandboxPolicy, verdict: FileGateVerdict): FileWorkerRequest {
    const scratchDir = this.#host.sessionTmpDir() ?? fail("pi-sandbox failed closed: no private session temp dir");
    const piPackageDir = getPackageDir();
    for (const trusted of [process.execPath, piPackageDir, ...FILE_WORKER_CODE]) {
      if (!isProtectedFromSandbox(trusted, policy)) fail(`pi-sandbox failed closed: ${trusted} is writable from the sandbox`);
    }
    const target = resolveFileToolTarget(call.tool, call.params, call.ctx.cwd, policy);
    if (target && !target.ok) fail(`Blocked: ambiguous path resolution (${target.reason})`);
    const canonical = target?.canonical ?? null;

    let mutationTarget: string | null = null;
    let expectedIdentity: FileIdentity | null = null;
    if (MUTATING_TOOLS.has(call.tool)) {
      mutationTarget = canonical ?? fail(`pi-sandbox: ${call.tool} needs a path`);
      expectedIdentity = identityOf(mutationTarget);
      if (!mayCreateDirectories(verdict) && missingDirectories(mutationTarget).length > 0) {
        fail(`pi-sandbox: approved outside writes need an existing parent directory (${path.dirname(mutationTarget)})`);
      }
    }
    return {
      version: 1,
      tool: call.tool,
      cwd: call.ctx.cwd,
      params: call.params,
      piPackageDir,
      piVersion: VERSION,
      scratchDir,
      mutationTarget,
      expectedIdentity,
      searchRoot: SEARCH_TOOLS.has(call.tool) ? canonical : null,
      readPolicy: { denyRead: policy.filesystem.denyRead, allowRead: policy.filesystem.allowRead },
      autoResizeImages: this.#host.autoResizeImages(),
    };
  }
}

interface RegisterOptions {
  readonly defaultActive?: boolean;
  /** Suppress host-side previews that read files (edit diff) in sandboxed modes. */
  readonly confinePreview?: boolean;
}

interface Registrar {
  readonly pi: ExtensionAPI;
  readonly tools: ConfinedFileTools;
  readonly host: FileToolHost;
}

function confineTool<TParams extends TSchema, TDetails, TState>(
  registrar: Registrar,
  factory: (cwd: string) => ToolDefinition<TParams, TDetails, TState>,
  options: RegisterOptions & { readonly base?: ToolDefinition<TParams, TDetails, TState> } = {},
): void {
  const { pi, tools, host } = registrar;
  const base = options.base ?? factory(process.cwd());
  const name = base.name;
  if (!isFileToolName(name)) throw new Error(`pi-sandbox: unexpected file tool ${name}`);
  const baseRenderCall = base.renderCall;
  const definition: ToolDefinition<TParams, TDetails, TState> = {
    ...base,
    ...(options.defaultActive !== undefined ? { defaultActive: options.defaultActive } : {}),
    ...(baseRenderCall && options.confinePreview
      ? {
          renderCall: (args, theme, context) =>
            baseRenderCall(args, theme, host.mode() === "full" ? context : { ...context, argsComplete: false }),
        }
      : {}),
    // oxlint-disable-next-line max-params -- Pi ToolDefinition.execute requires this 5-argument signature
    async execute(id, params, signal, onUpdate, ctx) {
      if (host.mode() === "full") {
        const direct = factory(ctx.cwd);
        return direct.execute(id, params, signal, onUpdate, ctx);
      }
      const result = await tools.execute({ tool: name, params: params as Record<string, unknown>, ctx, signal });
      // SAFETY: the confined worker ran this same definition and returned its result shape.
      return result as AgentToolResult<TDetails>;
    },
  };
  pi.registerTool(definition);
}

export function registerConfinedFileTools(pi: ExtensionAPI, host: FileToolHost): ConfinedFileTools {
  const tools = new ConfinedFileTools(host);
  const registrar: Registrar = { pi, tools, host };
  // Defer host.autoResizeImages() (pi.getSettings()) until execute() so extension loading never invokes runtime actions.
  confineTool(
    registrar,
    (cwd) => createReadToolDefinition(cwd, { autoResizeImages: host.autoResizeImages() }),
    { base: createReadToolDefinition(process.cwd()) },
  );
  confineTool(registrar, createWriteToolDefinition);
  confineTool(registrar, createEditToolDefinition, { confinePreview: true });
  confineTool(registrar, createGrepToolDefinition, { defaultActive: false });
  confineTool(registrar, createFindToolDefinition, { defaultActive: false });
  confineTool(registrar, createLsToolDefinition, { defaultActive: false });
  return tools;
}
