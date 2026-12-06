// pi adapter over the agent-guard policy core (~/src/agent-guard). The core
// decides; this module turns its decision into pi's tool_call result. pi can
// prompt when a dialog-capable UI is attached on a visible thread, so an ask
// decision becomes a confirmation there and a block on hidden BB workflow
// threads or headless runs.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { piDecision } from "../../../../src/agent-guard/src/policy.ts";

const execFileAsync = promisify(execFile);

export interface GuardContext {
  readonly cwd: string;
  readonly hasUI: boolean;
  readonly hidden?: boolean;
  readonly ui: { confirm(title: string, message: string): Promise<boolean> };
}

export interface GuardBlock {
  readonly block: true;
  readonly reason: string;
}

/** Whether this Pi session is a hidden BB thread (such as a workflow worker). */
export async function detectHiddenBbThread(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const override = env["AGENT_GUARD_HIDDEN"]?.trim();
  if (override === "1" || override === "true") return true;
  const threadId = env["BB_THREAD_ID"]?.trim();
  if (!threadId) return false;

  const bbBin = env["BB_CLI"]?.trim() || "bb";
  try {
    const { stdout } = await execFileAsync(bbBin, ["thread", "show", threadId, "--json"], {
      timeout: 3_000,
      env,
    });
    const parsed = JSON.parse(stdout) as {
      thread?: { visibility?: string; originPluginId?: string | null };
      visibility?: string;
      originPluginId?: string | null;
    };
    const visibility = parsed.thread?.visibility ?? parsed.visibility;
    const originPluginId = parsed.thread?.originPluginId ?? parsed.originPluginId;
    return visibility === "hidden" || originPluginId === "workflows";
  } catch {
    return false;
  }
}

/** A block for this tool call, or undefined to let it run. */
export async function guardToolCall(
  toolName: string,
  input: Record<string, unknown>,
  ctx: GuardContext,
): Promise<GuardBlock | undefined> {
  const promptable = ctx.hasUI && !ctx.hidden;
  const decision = piDecision(toolName, input, { cwd: ctx.cwd, promptSignal: promptable ? "human" : "none" });
  if (decision.kind === "ask") {
    let approved = false;
    try {
      approved = await ctx.ui.confirm(`agent-guard: ${decision.policy}`, decision.reason);
    } catch {
      approved = false;
    }
    return approved
      ? undefined
      : { block: true, reason: `The user declined this tool call. ${decision.reason}` };
  }
  return decision.kind === "pass" ? undefined : { block: true, reason: decision.reason };
}
