import { spawn } from "node:child_process";

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createBashToolDefinition, createLocalBashOperations } from "@earendil-works/pi-coding-agent";

import { detectBbThreadVisibility, type BbThreadVisibility } from "./bb-context.ts";
import { loadSandboxPolicy, resolveInitialMode } from "./config.ts";
import { scrubSandboxEnv } from "./env-scrub.ts";
import { evaluateFileTool } from "./file-gate.ts";
import { DenialCircuitBreaker, OneShotGrantStore } from "./grants.ts";
import { planFilesystemRetry } from "./retry-policy.ts";
import { buildReasoningBlindPayload, runEscalationReview } from "./reviewer.ts";
import {
  detectSandboxStderrSignals,
  loadSrt,
  readNewViolations,
  takeViolationSnapshot,
  toSrtFilesystemOverride,
  toSrtRuntimeConfig,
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
const VIOLATION_LOG_WAIT_MS = 1_000;
const VIOLATION_LOG_POLL_MS = 50;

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
      ? `Allow once re-runs the command inside the sandbox with only ${request.targetPath ?? "(none)"} added to allowWrite.`
      : request.kind === "bash-network"
        ? `Allow once lets this command connect to ${request.host ?? "(unknown)"}:${request.port ?? 443}.`
        : `Allow once lets ${request.toolName ?? "the tool"} write ${request.targetPath ?? "(unknown)"}.`;
  lines.push(effect);
  return lines.join("\n");
}

/** Bounded wait for the asynchronous Seatbelt log monitor to report this command's denials. */
async function collectViolations(
  manager: SrtSandboxManager,
  snapshot: SandboxViolationSnapshot,
  command: string,
  expectDenial: boolean,
): Promise<string[]> {
  let violations = readNewViolations(manager, snapshot, command);
  const deadline = Date.now() + (expectDenial ? VIOLATION_LOG_WAIT_MS : 0);
  while (violations.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, VIOLATION_LOG_POLL_MS));
    violations = readNewViolations(manager, snapshot, command);
  }
  return violations;
}

interface ActiveBashCallContext {
  readonly command: string;
  readonly cwd: string;
  readonly ctx: ExtensionContext;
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
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer =
      opts.timeout && opts.timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, opts.timeout * 1000)
        : null;

    const onAbort = () => {
      child.kill("SIGTERM");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      opts.onData?.(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      opts.onData?.(chunk);
    });

    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      reject(err);
    });

    child.on("close", (code, sig) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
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
      reason: "Hidden BB workflow thread: interactive sandbox escalation fails closed.",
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
  let bbVisibility: BbThreadVisibility = {
    inBb: false,
    threadId: null,
    hidden: false,
    originPluginId: null,
  };
  let activeBashCall: ActiveBashCallContext | null = null;
  let lastVerdict: ReviewVerdict | null = null;

  const grants = new OneShotGrantStore({ ttlMs: 60_000 });
  const circuitBreaker = new DenialCircuitBreaker({
    consecutiveLimit: 3,
    rollingLimit: 10,
    rollingWindow: 50,
  });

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
        title: `pi-sandbox (circuit breaker tripped: ${stats.consecutive} consecutive / ${stats.rollingDenials} rolling denials)`,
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

    const activePolicy = refreshPolicy(request.cwd, ctx.isProjectTrusted());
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
      circuitBreaker.recordDeny();
      return {
        approved: false,
        source: `${verdict.source}${verdict.modelId ? `(${verdict.modelId})` : ""}`,
        rationale: `${verdict.rationale} [risk=${verdict.risk}]`,
      };
    }

    // outcome === "defer" -> escalate to human on visible threads, fail closed on hidden threads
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

  function refreshPolicy(cwd: string, projectTrusted: boolean): ResolvedSandboxPolicy {
    const nextPolicy = loadSandboxPolicy({
      cwd,
      projectTrusted,
      strictWorkspaceWrites: process.env["PI_SANDBOX_STRICT_TMP"] === "1",
    });

    if (srtManager && policy && nextPolicy.baseStatus.ok) {
      const previous = JSON.stringify(toSrtRuntimeConfig(policy));
      const next = JSON.stringify(toSrtRuntimeConfig(nextPolicy));
      if (previous !== next) srtManager.updateConfig(toSrtRuntimeConfig(nextPolicy));
    }
    policy = nextPolicy;
    return nextPolicy;
  }

  async function ensureSandboxInitialized(cwd: string, projectTrusted: boolean): Promise<SrtSandboxManager> {
    const nextPolicy = refreshPolicy(cwd, projectTrusted);

    if (!nextPolicy.baseStatus.ok) {
      throw new Error(`invalid base sandbox policy: ${nextPolicy.baseStatus.reason}`);
    }

    if (srtManager) {
      return srtManager;
    }

    const { SandboxManager } = await loadSrt();
    if (!SandboxManager.isSupportedPlatform()) {
      throw new Error(`OS sandbox unsupported on platform ${process.platform}`);
    }

    await SandboxManager.initialize(
      toSrtRuntimeConfig(nextPolicy),
      async ({ host, port }) => {
        const call = activeBashCall;
        if (!call) return false;
        const result = await evaluateEscalation(call.ctx, {
          kind: "bash-network",
          cwd: call.cwd,
          command: call.command,
          host,
          ...(port !== undefined ? { port } : {}),
        });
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
    return srtManager;
  }

  // Track turn boundaries so circuit breaker consecutive counter resets on new user turns.
  pi.on("before_agent_start", async () => {
    circuitBreaker.resetTurn();
  });

  pi.on("session_start", async (_event, ctx) => {
    mode = restorePersistedMode(ctx.sessionManager.getBranch(), resolveInitialMode());
    bbVisibility = await detectBbThreadVisibility();
    policy = loadSandboxPolicy({
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
      strictWorkspaceWrites: process.env["PI_SANDBOX_STRICT_TMP"] === "1",
    });
    if (mode !== "full") {
      try {
        await ensureSandboxInitialized(ctx.cwd, ctx.isProjectTrusted());
      } catch (err) {
        srtInitError = err instanceof Error ? err.message : String(err);
      }
    }
  });

  pi.on("session_shutdown", async () => {
    if (srtManager) {
      try {
        await srtManager.reset();
      } catch {
        // Ignore teardown errors on shutdown
      }
      srtManager = null;
    }
  });

  // Gate host file tools (read/write/edit/grep/find/ls) against base.json so they
  // cannot bypass Seatbelt rules in auto or ask mode.
  pi.on("tool_call", async (event, ctx) => {
    if (mode === "full") return undefined;
    if (event.toolName === "bash") return undefined;

    const activePolicy = refreshPolicy(ctx.cwd, ctx.isProjectTrusted());

    if (!activePolicy.baseStatus.ok) {
      return {
        block: true,
        reason: `pi-sandbox (${mode}) failed closed: invalid base sandbox policy (${activePolicy.baseStatus.reason}).`,
      };
    }

    const verdict = evaluateFileTool(
      event.toolName,
      event.input as Record<string, unknown>,
      ctx.cwd,
      activePolicy,
    );

    if (verdict.decision === "allow") return undefined;
    if (verdict.decision === "hard-deny") {
      return { block: true, reason: verdict.reason };
    }

    // Outside-workspace write/edit -> route through mode policy (auto reviewer or ask prompt)
    const decision = await evaluateEscalation(ctx, {
      kind: "file-write",
      cwd: ctx.cwd,
      toolName: event.toolName,
      targetPath: verdict.resolvedPath,
    });
    if (decision.approved) return undefined;
    return {
      block: true,
      reason: `pi-sandbox (${mode}) denied ${event.toolName} on ${verdict.resolvedPath} [${decision.source}]: ${decision.rationale}`,
    };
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

      let manager: SrtSandboxManager;
      try {
        manager = await ensureSandboxInitialized(ctx.cwd, ctx.isProjectTrusted());
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        srtInitError = msg;
        throw new Error(`pi-sandbox (${mode}) failed closed: could not start OS sandbox (${msg}).`);
      }

      const sandboxOps = {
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
          const childEnv = scrubSandboxEnv(execOpts.env ?? process.env);
          const runSandboxed = async (
            wrapped: string,
            onData: (chunk: Buffer) => void,
          ): Promise<{ run: { exitCode: number | null; stdout: string; stderr: string }; callCtx: ActiveBashCallContext }> => {
            const callCtx: ActiveBashCallContext = { command, cwd, ctx, deniedHosts: [], approvedHosts: [] };
            activeBashCall = callCtx;
            try {
              const run = await execShellCommand(wrapped, cwd, {
                onData,
                env: childEnv,
                ...(execOpts.signal ? { signal: execOpts.signal } : {}),
                ...(execOpts.timeout !== undefined ? { timeout: execOpts.timeout } : {}),
              });
              return { run, callCtx };
            } finally {
              activeBashCall = null;
              manager.cleanupAfterCommand();
            }
          };

          const snapshot = takeViolationSnapshot(manager);
          const wrapped = await manager.wrapWithSandbox(command, "/bin/bash", undefined, execOpts.signal);
          const bufferedChunks: Buffer[] = [];
          const { run: firstRun, callCtx } = await runSandboxed(wrapped, (chunk) => bufferedChunks.push(chunk));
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
          const newViolations = await collectViolations(
            manager,
            snapshot,
            command,
            stderrSignals.includes("seatbelt_eperm"),
          );
          const networkBlocked =
            callCtx.deniedHosts.length > 0 ||
            stderrSignals.includes("proxy_allowlist_block") ||
            stderrSignals.includes("proxy_connect_403");
          const fsBlocked =
            newViolations.length > 0 || stderrSignals.includes("seatbelt_eperm");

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
          const plan = planFilesystemRetry({ command, violations: newViolations, policy: activePolicy, cwd });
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
            execOpts.signal,
          );

          if (!decision.approved) {
            flush();
            note(`pi-sandbox (${mode}) blocked escalation via ${decision.source}: ${decision.rationale}`);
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
          const retryWrapped = await manager.wrapWithSandbox(
            command,
            "/bin/bash",
            toSrtFilesystemOverride(activePolicy, [plan.target]),
            execOpts.signal,
          );
          const { run: retryRun } = await runSandboxed(retryWrapped, execOpts.onData);
          return { exitCode: retryRun.exitCode };
        },
      };

      const sandboxedTool = createBashToolDefinition(ctx.cwd, { operations: sandboxOps });
      return sandboxedTool.execute(id, params, signal, onUpdate, ctx);
    },
  });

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
          `srt=${srtManager ? "ready" : srtInitError ? `error(${srtInitError})` : "lazy"}`,
          `bbHidden=${bbVisibility.hidden}`,
          `breaker=${stats.consecutive}/${stats.rollingDenials}(tripped=${stats.tripped})`,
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
