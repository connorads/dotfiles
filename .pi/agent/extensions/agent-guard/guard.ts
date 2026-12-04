// pi adapter over the agent-guard policy core (~/src/agent-guard). The core
// decides; this module turns its decision into pi's tool_call result. pi can
// prompt when a dialog-capable UI is attached, so an ask decision becomes a
// confirmation there and a block everywhere else.
import { askAsDeny, piDecision } from "../../../../src/agent-guard/src/policy.ts";

export interface GuardContext {
  readonly cwd: string;
  readonly hasUI: boolean;
  readonly ui: { confirm(title: string, message: string): Promise<boolean> };
}

export interface GuardBlock {
  readonly block: true;
  readonly reason: string;
}

/** A block for this tool call, or undefined to let it run. */
export async function guardToolCall(
  toolName: string,
  input: Record<string, unknown>,
  ctx: GuardContext,
): Promise<GuardBlock | undefined> {
  const decision = piDecision(toolName, input, { cwd: ctx.cwd });
  if (decision.kind === "ask" && ctx.hasUI) {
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
  const final = askAsDeny(decision);
  return final.kind === "pass" ? undefined : { block: true, reason: final.reason };
}
