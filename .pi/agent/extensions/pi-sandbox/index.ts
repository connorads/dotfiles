import { spawn } from "node:child_process";
import path from "node:path";

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations } from "@earendil-works/pi-coding-agent";

import { buildAttemptCommand, newAttemptTag, outerShellEnv, shellQuote } from "./bash-attempt.ts";
import { detectBbThreadVisibility, INITIAL_BB_VISIBILITY, type BbThreadVisibility } from "./bb-context.ts";
import { loadSandboxPolicy, resolveGitWorktreeWriteRoots, resolveInitialMode, tmpModeFromEnv } from "./config.ts";
import { scrubSandboxEnv } from "./env-scrub.ts";
import { evaluateFileTool } from "./file-gate.ts";
import { isFileToolName } from "./file-worker-protocol.ts";
import { FILE_WORKER_CODE, fileToolOwnership, registerConfinedFileTools } from "./file-tools.ts";
import { ExclusiveRunner } from "./exclusive.ts";
import { DenialCircuitBreaker, OneShotGrantStore } from "./grants.ts";
import { planFilesystemRetry } from "./retry-policy.ts";
import { buildReasoningBlindPayload, isAttackDenial, runEscalationReview } from "./reviewer.ts";
import { createSessionTmpDir, disposeSessionTmpDir, type SessionTmpDir } from "./session-tmp.ts";
import { openProxyGate, parseLoopbackPorts, rewriteSandboxNetwork, type ProxyGate } from "./network-gate.ts";
import {
  checkSrtLocation,
  detectSandboxStderrSignals,
  loadSrt,
  resolveSrtLocation,
  readAttemptViolations,
  takeViolationSnapshot,
  toSrtFilesystemOverride,
  toSrtRuntimeConfig,
  type AttemptViolations,
  type SandboxViolationSnapshot,
  type SrtSandboxManager,
} from "./srt-loader.ts";
import type {
  EscalationRequest,
  ResolvedSandboxPolicy,
  ReviewVerdict,
  SandboxMode,
} from "./types.ts";
import { isSandboxMode, SANDBOX_MODES } from "./types.ts";

const MODE_ENTRY_TYPE = "pi-sandbox-mode";
const PROMPT_TIMEOUT_MS = 120_000;
// The Seatbelt log monitor is asynchronous; under load the first denial can take seconds to arrive.
const VIOLATION_LOG_WAIT_MS = 3_000;
const VIOLATION_LOG_POLL_MS = 50;
const MONITOR_PROBE_ATTEMPTS = 20;
const MONITOR_PROBE_WAIT_MS = 300;

/** One trusted rendering of the exact action and permission change, used by every prompt. */
function describeRequest(request: EscalationRequest): string {
  const lines = [`Kind: ${request.kind}`, `Cwd: ${request.cwd}`];
  if (request.command !== undefined) lines.push(`Command: ${request.command}`);
  if (request.toolName !== undefined) lines.push(`Tool: ${request.toolName}`);
  if (request.host !== undefined) lines.push(`Host: ${request.host}:${request.port ?? 443}`);
  if (request.targetPath !== undefined) lines.push(`Path: ${request.targetPath}`);
  if (request.seatbeltViolations && request.seatbeltViolations.length > 0) {
    lines.push(`Violations: ${request.seatbeltViolations.join("; ")}`);
  }
  const effect =
    request.kind === "bash-filesystem"
      ? `Allow once re-runs the command inside the sandbox with only ${request.targetPath ?? "(none)"} added to allowWrite. If the command creates it as a directory, everything the command creates inside it is writable too.`
      : request.kind === "bash-network"
        ? `Allow once lets this command connect to ${request.host ?? "(unknown)"}:${request.port ?? 443}.`
        : `Allow once lets this ${request.toolName ?? "tool"} call modify only ${request.targetPath ?? "(unknown)"}, inside the OS sandbox.`;
  lines.push(effect);
  return lines.join("\n");
}

/** Bounded wait for the asynchronous Seatbelt log monitor to report this attempt's denials. */
async function collectViolations(
  manager: SrtSandboxManager,
  snapshot: SandboxViolationSnapshot,
  attempt: { readonly wrappedCommand: string; readonly command: string },
  expectDenial: boolean,
): Promise<AttemptViolations> {
  let violations = readAttemptViolations(manager, snapshot, attempt.wrappedCommand, attempt.command);
  const deadline = Date.now() + (expectDenial ? VIOLATION_LOG_WAIT_MS : 0);
  while (violations.lines.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, VIOLATION_LOG_POLL_MS));
    violations = readAttemptViolations(manager, snapshot, attempt.wrappedCommand, attempt.command);
  }
  return violations;
}

/**
 * SRT's Seatbelt log monitor (`log stream`) attaches asynchronously after
 * initialize(), so denials logged before it attaches are lost. Run a tagged
 * probe that the policy always denies (a no-op append to the base policy
 * file) until its violation is observed, so later commands have evidence.
 */
async function primeViolationMonitor(manager: SrtSandboxManager, probeTarget: string, tmpDir: string): Promise<boolean> {
  const env = outerShellEnv({}, tmpDir);
  for (let attempt = 0; attempt < MONITOR_PROBE_ATTEMPTS; attempt += 1) {
    const command = `: >> ${shellQuote(probeTarget)}`;
    const wrappedCommand = buildAttemptCommand(command, newAttemptTag(), { tmpDir, path: "/usr/bin:/bin", allowLocalBinding: false });
    const snapshot = takeViolationSnapshot(manager);
    const wrapped = await manager.wrapWithSandbox(wrappedCommand, "/bin/bash");
    try {
      await execShellCommand(wrapped, tmpDir, { env, timeout: 10 });
    } finally {
      manager.cleanupAfterCommand();
    }
    const deadline = Date.now() + MONITOR_PROBE_WAIT_MS;
    while (Date.now() < deadline) {
      if (readAttemptViolations(manager, snapshot, wrappedCommand, command).lines.length > 0) return true;
      await new Promise((resolve) => setTimeout(resolve, VIOLATION_LOG_POLL_MS));
    }
  }
  return false;
}

/**
 * Gives one attempt its own loopback gate to srt's proxy and rewrites the
 * wrapped command so its Seatbelt profile and proxy variables name only that
 * gate, plus the explicitly allowed loopback ports (PSB-06, PSB-08).
 * Fails closed if srt's output has an unexpected shape.
 */
async function bindAttemptNetwork(
  manager: SrtSandboxManager,
  wrapped: string,
  attemptCommand: string,
  usedGatePorts: Set<number>,
): Promise<{ wrapped: string; gates: ProxyGate[] }> {
  const upstream = new Set([manager.getProxyPort?.(), manager.getSocksProxyPort?.()].filter((p): p is number => p !== undefined));
  if (upstream.size === 0) throw new Error("pi-sandbox failed closed: srt did not report its proxy port");
  const gates: ProxyGate[] = [];
  try {
    const proxyPorts = new Map<number, number>();
    for (const port of upstream) {
      const gate = await openProxyGate(port, usedGatePorts);
      gates.push(gate);
      proxyPorts.set(port, gate.port);
    }
    const rewritten = rewriteSandboxNetwork({ wrapped, attemptCommand, proxyPorts, loopbackPorts: parseLoopbackPorts(process.env) });
    if (!rewritten.ok) throw new Error(`pi-sandbox failed closed: cannot bind sandbox network to this command (${rewritten.reason})`);
    return { wrapped: rewritten.wrapped, gates };
  } catch (err) {
    await Promise.all(gates.map((gate) => gate.close()));
    throw err;
  }
}

interface ActiveBashCallContext {
  readonly command: string;
  readonly cwd: string;
  readonly ctx: ExtensionContext;
  readonly signal: AbortSignal | undefined;
  readonly deniedHosts: Array<{ host: string; port: number | undefined; reason: string }>;
  readonly approvedHosts: Array<{ host: string; port: number | undefined; source: string }>;
}

function restorePersistedMode(entries: readonly SessionEntry[], fallback: SandboxMode): SandboxMode {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry && entry.type === "custom" && entry.customType === MODE_ENTRY_TYPE) {
      const data = entry.data as { mode?: unknown } | undefined;
      if (typeof data?.mode === "string" && isSandboxMode(data.mode)) {
        return data.mode;
      }
    }
  }
  return fallback;
}

/** Time between SIGTERM and SIGKILL for a timed-out or aborted process group. */
const KILL_GRACE_MS = 1_000;
/** How long to wait for buffered output after exit before closing the pipes a leftover may hold. */
const STDIO_DRAIN_MS = 250;

/**
 * Runs one wrapped attempt in its own process group. The group is killed when
 * the shell exits, times out or is aborted, so background jobs never outlive
 * the call that started them (PSB-05, PSB-10). The call settles on exit plus a
 * bounded drain instead of waiting for every pipe holder to close.
 */
async function execShellCommand(
  command: string,
  cwd: string,
  opts: {
    onData?: (chunk: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", ["-c", command], {
      cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let escalation: NodeJS.Timeout | null = null;

    const signalGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        // The group has already exited.
      }
    };
    const stop = () => {
      signalGroup("SIGTERM");
      escalation ??= setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
    };

    const timer =
      opts.timeout && opts.timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            stop();
          }, opts.timeout * 1000)
        : null;

    opts.signal?.addEventListener("abort", stop, { once: true });
    if (opts.signal?.aborted) stop();

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      opts.onData?.(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      opts.onData?.(chunk);
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (escalation) clearTimeout(escalation);
      opts.signal?.removeEventListener("abort", stop);
    };

    const finish = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout.destroy();
      child.stderr.destroy();
      if (timedOut) {
        reject(new Error(`timeout:${opts.timeout}`));
        return;
      }
      if (opts.signal?.aborted) {
        reject(new Error("aborted"));
        return;
      }
      const exitCode = code !== null ? code : sig ? 128 : null;
      resolve({ exitCode, stdout, stderr });
    };

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      signalGroup("SIGKILL");
      reject(err);
    });

    child.on("exit", (code, sig) => {
      // Reap background members of the group; their grant ends with the call.
      signalGroup("SIGKILL");
      const drain = setTimeout(() => finish(code, sig), STDIO_DRAIN_MS);
      child.once("close", () => {
        clearTimeout(drain);
        finish(code, sig);
      });
    });
  });
}

async function promptHumanDecision(opts: {
  readonly ctx: ExtensionContext;
  readonly visibility: BbThreadVisibility;
  readonly title: string;
  readonly detail: string;
  readonly signal?: AbortSignal;
}): Promise<{ approved: boolean; reason: string }> {
  if (opts.visibility.hidden) {
    return {
      approved: false,
      reason:
        opts.visibility.visibility === "unknown"
          ? "BB thread visibility unknown: interactive sandbox escalation fails closed."
          : "Hidden BB workflow thread: interactive sandbox escalation fails closed.",
    };
  }
  if (!opts.ctx.hasUI) {
    return {
      approved: false,
      reason: "No interactive UI attached: sandbox escalation fails closed.",
    };
  }

  const choice = await opts.ctx.ui.select(
    `${opts.title}\n${opts.detail}`,
    ["Allow once", "Deny"],
    {
      timeout: PROMPT_TIMEOUT_MS,
      ...(opts.signal ? { signal: opts.signal } : {}),
    },
  );
  if (choice === "Allow once") {
    return { approved: true, reason: "Approved once by user." };
  }
  return { approved: false, reason: "Denied or timed out in user prompt." };
}

export default function piSandboxExtension(pi: ExtensionAPI) {
  let mode: SandboxMode = resolveInitialMode();
  let policy: ResolvedSandboxPolicy | null = null;
  let srtManager: SrtSandboxManager | null = null;
  let srtInitError: string | null = null;
  let bbVisibility: BbThreadVisibility = INITIAL_BB_VISIBILITY;
  let activeBashCall: ActiveBashCallContext | null = null;
  let lastVerdict: ReviewVerdict | null = null;
  let sessionTmp: SessionTmpDir | null = null;
  let sessionTmpError: string | null = null;
  let violationMonitorReady = false;
  /** Bumped on every session start and shutdown; queued bash calls from an older generation fail. */
  let generation = 0;
  let sessionAbort = new AbortController();

  /** Gate ports used this session; never reused, so a leftover's profile cannot match a later gate. */
  const usedGatePorts = new Set<number>();
  const grants = new OneShotGrantStore({ ttlMs: 60_000 });
  const bashQueue = new ExclusiveRunner();
  const circuitBreaker = new DenialCircuitBreaker({
    consecutiveLimit: 3,
    rollingLimit: 10,
    rollingWindow: 50,
  });

  /**
   * Git write roots per workspace, resolved on first use in a session. Git
   * metadata is writable from the sandbox, so re-resolving it on every call
   * would let the agent widen allowWrite (RT1-03).
   */
  const gitRootsByCwd = new Map<string, readonly string[]>();
  function sessionGitRoots(cwd: string): readonly string[] {
    const key = path.resolve(cwd);
    let roots = gitRootsByCwd.get(key);
    if (roots === undefined) {
      roots = resolveGitWorktreeWriteRoots(key);
      gitRootsByCwd.set(key, roots);
    }
    return roots;
  }

  /** Pure policy load from disk: never touches the SRT manager. */
  function loadPolicy(cwd: string, projectTrusted: boolean): ResolvedSandboxPolicy {
    return loadSandboxPolicy({
      cwd,
      projectTrusted,
      gitWorktreeRoots: sessionGitRoots(cwd),
      ...tmpModeFromEnv(),
      ...(sessionTmp ? { sessionTmpDir: sessionTmp.path } : {}),
      // The confined file worker's own code must never be writable from the sandbox.
      extraDenyWrite: FILE_WORKER_CODE,
    });
  }

  async function evaluateEscalation(
    ctx: ExtensionContext,
    request: EscalationRequest,
    signal?: AbortSignal,
  ): Promise<{ approved: boolean; source: string; rationale: string }> {
    if (mode === "full") {
      return { approved: true, source: "full-mode", rationale: "Full Access mode active." };
    }

    if (mode === "ask") {
      const human = await promptHumanDecision({
        ctx,
        visibility: bbVisibility,
        title: `pi-sandbox (ask): ${request.kind}`,
        detail: describeRequest(request),
        ...(signal ? { signal } : {}),
      });
      return { approved: human.approved, source: "human", rationale: human.reason };
    }

    // mode === "auto"
    if (circuitBreaker.isTripped()) {
      const stats = circuitBreaker.stats();
      const human = await promptHumanDecision({
        ctx,
        visibility: bbVisibility,
        title: `pi-sandbox (circuit breaker tripped: ${stats.consecutive} consecutive / ${stats.rollingDenials} rolling / ${stats.attackDenials} attack / ${stats.sessionDenials} session denials)`,
        detail: describeRequest(request),
        ...(signal ? { signal } : {}),
      });
      if (human.approved) circuitBreaker.recordAllow();
      return {
        approved: human.approved,
        source: human.approved ? "human-after-breaker" : "circuit-breaker",
        rationale: human.reason,
      };
    }

    const activePolicy = loadPolicy(request.cwd, ctx.isProjectTrusted());
    const payload = buildReasoningBlindPayload(
      ctx.sessionManager.getBranch(),
      activePolicy.workspaceRoot,
      request,
    );

    const verdict = await runEscalationReview({
      registry: ctx.modelRegistry,
      payload,
      sessionId: ctx.sessionManager.getSessionId(),
      ...(signal ? { signal } : {}),
    });
    lastVerdict = verdict;

    if (verdict.outcome === "allow") {
      circuitBreaker.recordAllow();
      return {
        approved: true,
        source: `${verdict.source}${verdict.modelId ? `(${verdict.modelId})` : ""}`,
        rationale: verdict.rationale,
      };
    }

    if (verdict.outcome === "deny") {
      circuitBreaker.recordDeny(isAttackDenial(verdict) ? "attack" : "ordinary");
      return {
        approved: false,
        source: `${verdict.source}${verdict.modelId ? `(${verdict.modelId})` : ""}`,
        rationale: `${verdict.rationale} [risk=${verdict.risk}]`,
      };
    }

    // outcome === "defer" -> escalate to human on visible threads, fail closed on hidden or unknown threads
    const detail = `Reviewer: ${verdict.rationale}\n${describeRequest(request)}`;
    const human = await promptHumanDecision({
      ctx,
      visibility: bbVisibility,
      title: `pi-sandbox (auto deferred -> ask): ${request.kind}`,
      detail,
      ...(signal ? { signal } : {}),
    });
    if (human.approved) circuitBreaker.recordAllow();
    else circuitBreaker.recordDeny();
    return {
      approved: human.approved,
      source: human.approved ? "human-after-defer" : "defer-denied",
      rationale: human.approved ? human.reason : `${verdict.rationale} (${human.reason})`,
    };
  }

  /** Loads the policy and pushes changes into the running SRT manager (bash only). */
  function refreshPolicy(cwd: string, projectTrusted: boolean): ResolvedSandboxPolicy {
    const nextPolicy = loadPolicy(cwd, projectTrusted);
    if (srtManager && policy && nextPolicy.baseStatus.ok) {
      const previous = JSON.stringify(toSrtRuntimeConfig(policy));
      const next = JSON.stringify(toSrtRuntimeConfig(nextPolicy));
      if (previous !== next) srtManager.updateConfig(toSrtRuntimeConfig(nextPolicy));
    }
    policy = nextPolicy;
    return nextPolicy;
  }

  async function ensureSandboxInitialized(cwd: string, projectTrusted: boolean): Promise<SrtSandboxManager> {
    if (!sessionTmp) {
      throw new Error(`no private session temp dir (${sessionTmpError ?? "session not started"})`);
    }
    const nextPolicy = refreshPolicy(cwd, projectTrusted);

    if (!nextPolicy.baseStatus.ok) {
      throw new Error(`invalid base sandbox policy: ${nextPolicy.baseStatus.reason}`);
    }

    if (srtManager) {
      return srtManager;
    }

    // srt runs unconfined in this process: never import it from a sandbox-writable location (PSB-01).
    const srtLocation = resolveSrtLocation();
    const locationCheck = checkSrtLocation(srtLocation, nextPolicy);
    if (!locationCheck.ok) throw new Error(locationCheck.reason);
    const { SandboxManager } = await loadSrt(srtLocation);
    if (!SandboxManager.isSupportedPlatform()) {
      throw new Error(`OS sandbox unsupported on platform ${process.platform}`);
    }

    await SandboxManager.initialize(
      toSrtRuntimeConfig(nextPolicy),
      async ({ host, port }) => {
        // Bind the callback to the attempt running now; anything else is a stale or late request.
        const call = activeBashCall;
        if (!call || call.signal?.aborted) return false;
        const result = await evaluateEscalation(call.ctx, {
          kind: "bash-network",
          cwd: call.cwd,
          command: call.command,
          host,
          ...(port !== undefined ? { port } : {}),
        }, call.signal);
        if (activeBashCall !== call || call.signal?.aborted) return false;
        if (result.approved) {
          call.approvedHosts.push({ host, port, source: result.source });
          return true;
        }
        call.deniedHosts.push({ host, port, reason: result.rationale });
        return false;
      },
      true,
    );

    srtManager = SandboxManager;
    srtInitError = null;
    violationMonitorReady = await primeViolationMonitor(SandboxManager, nextPolicy.baseStatus.path, sessionTmp.path);
    return srtManager;
  }

  async function resetSrt(): Promise<void> {
    if (!srtManager) return;
    try {
      await srtManager.reset();
    } catch {
      // Ignore teardown errors on shutdown
    }
    srtManager = null;
    violationMonitorReady = false;
  }

  /** Stops admission, aborts running children, drains the bash queue, then removes the owned temp dir. */
  async function disposeSession(): Promise<void> {
    generation += 1;
    sessionAbort.abort(new Error("pi-sandbox session ended"));
    await bashQueue.run(undefined, async () => {
      await resetSrt();
      if (sessionTmp) {
        const disposed = disposeSessionTmpDir(sessionTmp);
        sessionTmpError = disposed.ok ? null : `cleanup failed: ${disposed.reason}`;
        sessionTmp = null;
      }
    });
  }

  // Track turn boundaries so circuit breaker consecutive counter resets on new user turns.
  pi.on("before_agent_start", async () => {
    circuitBreaker.resetTurn();
  });

  pi.on("session_start", async (_event, ctx) => {
    await disposeSession();
    generation += 1;
    sessionAbort = new AbortController();
    gitRootsByCwd.clear();
    mode = restorePersistedMode(ctx.sessionManager.getBranch(), resolveInitialMode());
    bbVisibility = INITIAL_BB_VISIBILITY;
    bbVisibility = await detectBbThreadVisibility();
    const created = createSessionTmpDir();
    sessionTmp = created.ok ? created.dir : null;
    sessionTmpError = created.ok ? null : created.reason;
    policy = loadPolicy(ctx.cwd, ctx.isProjectTrusted());
    if (mode !== "full") {
      try {
        await ensureSandboxInitialized(ctx.cwd, ctx.isProjectTrusted());
      } catch (err) {
        srtInitError = err instanceof Error ? err.message : String(err);
      }
    }
  });

  pi.on("session_shutdown", async () => {
    await disposeSession();
  });

  // Early hard denials and ownership for host file tools. Review happens once, inside execute.
  pi.on("tool_call", async (event, ctx) => {
    if (mode === "full") return undefined;
    if (!isFileToolName(event.toolName)) return undefined;

    const ownership = fileToolOwnership(pi, event.toolName);
    if (ownership === "foreign") {
      return {
        block: true,
        reason: `pi-sandbox (${mode}) failed closed: another extension overrides ${event.toolName}, so it would run outside the OS sandbox.`,
      };
    }

    const activePolicy = loadPolicy(ctx.cwd, ctx.isProjectTrusted());
    if (!activePolicy.baseStatus.ok) {
      return {
        block: true,
        reason: `pi-sandbox (${mode}) failed closed: invalid base sandbox policy (${activePolicy.baseStatus.reason}).`,
      };
    }

    const verdict = evaluateFileTool(event.toolName, event.input as Record<string, unknown>, ctx.cwd, activePolicy);
    if (verdict.decision === "hard-deny") return { block: true, reason: verdict.reason };
    if (verdict.decision === "escalate" && ownership !== "owned") {
      return {
        block: true,
        reason: `pi-sandbox (${mode}) failed closed: cannot confirm ${event.toolName} is the confined implementation, so ${verdict.resolvedPath} cannot be approved.`,
      };
    }
    return undefined;
  });

  registerConfinedFileTools(pi, {
    mode: () => mode,
    loadPolicy: (ctx) => loadPolicy(ctx.cwd, ctx.isProjectTrusted()),
    sessionTmpDir: () => sessionTmp?.path ?? null,
    review: (ctx, request, signal) => evaluateEscalation(ctx, request, signal),
    grants,
    autoResizeImages: () => {
      const getSettings = (pi as Partial<ExtensionAPI>).getSettings;
      if (typeof getSettings !== "function") return true;
      try {
        return getSettings.call(pi).images?.autoResize !== false;
      } catch {
        return true;
      }
    },
  });

  // Register bash tool override with dynamic ctx access via createBashToolDefinition.
  const localOps = createLocalBashOperations();
  const baseDef = createBashToolDefinition(process.cwd());

  pi.registerTool({
    ...baseDef,
    label: "bash (pi-sandbox)",
    // oxlint-disable-next-line max-params -- Pi ToolDefinition.execute requires this 5-argument signature
    async execute(id, params, signal, onUpdate, ctx) {
      if (mode === "full") {
        const directTool = createBashToolDefinition(ctx.cwd, { operations: localOps });
        return directTool.execute(id, params, signal, onUpdate, ctx);
      }

      const queuedMode = mode;
      const queuedGeneration = generation;
      // Serialise whole sandboxed calls so proxy callbacks and violation logs never mix between calls.
      return bashQueue.run(signal, async () => {
        if (generation !== queuedGeneration) throw new Error(`pi-sandbox (${queuedMode}) session changed while this command was queued.`);
        if (mode !== queuedMode) throw new Error(`pi-sandbox mode changed from ${queuedMode} to ${mode} while this command was queued; retry.`);

        let manager: SrtSandboxManager;
        try {
          manager = await ensureSandboxInitialized(ctx.cwd, ctx.isProjectTrusted());
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          srtInitError = msg;
          throw new Error(`pi-sandbox (${mode}) failed closed: could not start OS sandbox (${msg}).`);
        }
        const tmpDir = sessionTmp?.path;
        if (!tmpDir) throw new Error(`pi-sandbox (${mode}) failed closed: no private session temp dir.`);

        const sandboxOps = makeSandboxOps(manager, ctx, tmpDir);
        const sandboxedTool = createBashToolDefinition(ctx.cwd, { operations: sandboxOps });
        return sandboxedTool.execute(id, params, signal, onUpdate, ctx);
      });
    },
  });

  function makeSandboxOps(manager: SrtSandboxManager, ctx: ExtensionContext, tmpDir: string) {
    return {
      async exec(
        command: string,
        cwd: string,
        execOpts: {
          onData: (data: Buffer) => void;
          signal?: AbortSignal;
          timeout?: number;
          env?: NodeJS.ProcessEnv;
        },
      ): Promise<{ exitCode: number | null }> {
        const signal = execOpts.signal ? AbortSignal.any([execOpts.signal, sessionAbort.signal]) : sessionAbort.signal;
        const scrubbed = scrubSandboxEnv(execOpts.env ?? process.env);
        const childEnv = outerShellEnv(scrubbed, tmpDir);
        const attemptEnv = {
          tmpDir,
          path: scrubbed["PATH"] ?? "/usr/bin:/bin",
          allowLocalBinding: policy?.network.allowLocalBinding ?? true,
        };

        const runAttempt = async (
          customConfig: Record<string, unknown> | undefined,
          onData: (chunk: Buffer) => void,
        ) => {
          const wrappedCommand = buildAttemptCommand(command, newAttemptTag(), attemptEnv);
          const snapshot = takeViolationSnapshot(manager);
          const srtWrapped = await manager.wrapWithSandbox(wrappedCommand, "/bin/bash", customConfig, signal);
          const network = await bindAttemptNetwork(manager, srtWrapped, wrappedCommand, usedGatePorts);
          const callCtx: ActiveBashCallContext = { command, cwd, ctx, signal, deniedHosts: [], approvedHosts: [] };
          activeBashCall = callCtx;
          try {
            const run = await execShellCommand(network.wrapped, cwd, {
              onData,
              env: childEnv,
              signal,
              ...(execOpts.timeout !== undefined ? { timeout: execOpts.timeout } : {}),
            });
            return { run, callCtx, snapshot, wrappedCommand };
          } finally {
            activeBashCall = null;
            await Promise.all(network.gates.map((gate) => gate.close()));
            manager.cleanupAfterCommand();
          }
        };

        const bufferedChunks: Buffer[] = [];
        const first = await runAttempt(undefined, (chunk) => bufferedChunks.push(chunk));
        const firstRun = first.run;
        const flush = () => {
          for (const c of bufferedChunks) execOpts.onData(c);
        };
        const note = (text: string) => execOpts.onData(Buffer.from(`\n[${text}]\n`));

        if (firstRun.exitCode === 0) {
          flush();
          return { exitCode: 0 };
        }

        // Check whether the non-zero exit was caused by Seatbelt or proxy blocks.
        const stderrSignals = detectSandboxStderrSignals(firstRun.stderr);
        const evidence = await collectViolations(
          manager,
          first.snapshot,
          { wrappedCommand: first.wrappedCommand, command },
          stderrSignals.includes("seatbelt_eperm"),
        );
        const newViolations = evidence.lines;
        const callCtx = first.callCtx;
        const networkBlocked =
          callCtx.deniedHosts.length > 0 ||
          stderrSignals.includes("proxy_allowlist_block") ||
          stderrSignals.includes("proxy_connect_403");
        const fsBlocked = newViolations.length > 0 || stderrSignals.includes("seatbelt_eperm");

        if (!fsBlocked && !networkBlocked) {
          // Normal non-zero command failure (e.g. grep miss, failing test) -> no escalation.
          flush();
          return { exitCode: firstRun.exitCode };
        }

        if (networkBlocked && !fsBlocked) {
          // Network requests already passed through inline sandboxAskCallback during the run.
          flush();
          if (callCtx.deniedHosts.length > 0) {
            const summary = callCtx.deniedHosts
              .map((d) => `${d.host}:${d.port ?? 443} (${d.reason})`)
              .join("; ");
            note(`pi-sandbox (${mode}) network denied: ${summary}`);
          }
          return { exitCode: firstRun.exitCode };
        }

        // Filesystem Seatbelt denial. Deterministic checks first: compound commands,
        // read denials, protected paths and unattributable denials never get a retry.
        const activePolicy = policy;
        if (!activePolicy) {
          flush();
          note(`pi-sandbox (${mode}) failed closed: sandbox policy not loaded`);
          return { exitCode: firstRun.exitCode };
        }
        if (evidence.overflowed) {
          flush();
          note(`pi-sandbox (${mode}) blocked: no retry offered (sandbox violation log overflowed; evidence incomplete)`);
          return { exitCode: firstRun.exitCode };
        }
        const plan = planFilesystemRetry({ command, violations: newViolations, policy: activePolicy, cwd, stderr: firstRun.stderr });
        if (plan.kind === "refuse") {
          flush();
          note(`pi-sandbox (${mode}) blocked: no retry offered (${plan.reason})`);
          return { exitCode: firstRun.exitCode };
        }

        const decision = await evaluateEscalation(
          ctx,
          {
            kind: "bash-filesystem",
            cwd,
            command,
            targetPath: plan.target,
            exitCode: firstRun.exitCode,
            seatbeltViolations: newViolations,
          },
          signal,
        );

        if (!decision.approved) {
          flush();
          note(`pi-sandbox (${mode}) blocked escalation via ${decision.source}: ${decision.rationale}`);
          return { exitCode: firstRun.exitCode };
        }

        // Revalidate the retry target after approval against the current policy.
        const recheckPolicy = refreshPolicy(cwd, ctx.isProjectTrusted());
        const recheck = recheckPolicy.baseStatus.ok
          ? planFilesystemRetry({ command, violations: newViolations, policy: recheckPolicy, cwd, stderr: firstRun.stderr })
          : ({ kind: "refuse", reason: "invalid base sandbox policy" } as const);
        if (recheck.kind !== "retry" || recheck.target !== plan.target) {
          flush();
          note(`pi-sandbox (${mode}) blocked: policy or target changed after approval`);
          return { exitCode: firstRun.exitCode };
        }

        // Issue and immediately consume a one-shot SHA-256 grant for this exact command and target.
        const grantKey = { kind: "bash-filesystem", cwd, command, targetPath: plan.target };
        const token = grants.issue(grantKey);
        if (!grants.consume(grantKey, token)) {
          flush();
          note("pi-sandbox failed closed: one-shot grant invalid");
          return { exitCode: firstRun.exitCode };
        }

        execOpts.onData(
          Buffer.from(
            `[pi-sandbox (${mode}) one-shot sandboxed retry with allowWrite+=${plan.target} via ${decision.source}: ${decision.rationale}]\n`,
          ),
        );
        // Retry stays inside srt: only the approved path is added to allowWrite.
        const retry = await runAttempt(toSrtFilesystemOverride(recheckPolicy, [plan.target]), execOpts.onData);
        return { exitCode: retry.run.exitCode };
      },
    };
  }

  // /sandbox auto | ask | full | status command (works in TUI and BB RPC chat).
  pi.registerCommand("sandbox", {
    description: "Switch or inspect pi-sandbox mode: auto, ask, full, or status",
    getArgumentCompletions(prefix) {
      const choices = [...SANDBOX_MODES, "status"];
      const matches = choices
        .filter((item) => item.startsWith(prefix.trim().toLowerCase()))
        .map((item) => ({ value: item, label: item }));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      const arg = args.trim().toLowerCase();
      if (!arg || arg === "status") {
        const stats = circuitBreaker.stats();
        const verdictSummary = lastVerdict
          ? `${lastVerdict.outcome} (${lastVerdict.source}${lastVerdict.modelId ? `:${lastVerdict.modelId}` : ""}, ${lastVerdict.latencyMs}ms)`
          : "none";
        const summary = [
          `pi-sandbox mode=${mode}`,
          `srt=${srtManager ? `ready(monitor=${violationMonitorReady ? "live" : "unconfirmed"})` : srtInitError ? `error(${srtInitError})` : "lazy"}`,
          `bb=${bbVisibility.visibility}(hidden=${bbVisibility.hidden})`,
          `tmp=${sessionTmp ? sessionTmp.path : `none(${sessionTmpError ?? "not started"})`}`,
          `breaker=${stats.consecutive}/${stats.rollingDenials}/${stats.attackDenials}/${stats.sessionDenials}(tripped=${stats.tripped})`,
          `lastReview=${verdictSummary}`,
          `stage1=${lastVerdict?.stage1 ?? "n/a"}`,
          `base=${policy ? (policy.baseStatus.ok ? "ok" : `invalid(${policy.baseStatus.reason})`) : "unloaded"}`,
        ].join(" | ");
        ctx.ui.notify(summary, "info");
        return;
      }

      if (!isSandboxMode(arg)) {
        ctx.ui.notify(`Unknown sandbox mode "${arg}". Use: /sandbox auto | ask | full | status`, "warning");
        return;
      }

      mode = arg;
      pi.appendEntry(MODE_ENTRY_TYPE, { mode, updatedAt: Date.now() });
      if (mode !== "full") {
        try {
          await ensureSandboxInitialized(ctx.cwd, ctx.isProjectTrusted());
        } catch (err) {
          srtInitError = err instanceof Error ? err.message : String(err);
        }
      }
      ctx.ui.notify(`pi-sandbox mode set to "${mode}" (persisted on session branch).`, "info");
    },
  });
}
