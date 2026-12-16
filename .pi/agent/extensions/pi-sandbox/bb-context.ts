import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type BbVisibility = "visible" | "hidden" | "unknown";

export interface BbThreadVisibility {
  readonly inBb: boolean;
  readonly threadId: string | null;
  readonly originPluginId: string | null;
  readonly visibility: BbVisibility;
  /** True when nobody may see an interactive prompt. Unknown visibility inside BB counts as hidden. */
  readonly hidden: boolean;
}

/** Runs the BB CLI and returns stdout. Rejects on any failure. */
export type BbCliRunner = (bin: string, args: readonly string[], opts: { readonly timeoutMs: number; readonly env: NodeJS.ProcessEnv }) => Promise<string>;

const BB_SESSION_MARKERS: readonly string[] = ["BB_THREAD_ID", "BB_THREAD_STORAGE", "BB_PERMISSION_MODE", "BB_ENVIRONMENT_ID", "BB_PROJECT_ID"];
const BB_QUERY_TIMEOUT_MS = 3_000;

/** Used until detection completes: no prompts until a thread is positively visible. */
export const INITIAL_BB_VISIBILITY: BbThreadVisibility = {
  inBb: true,
  threadId: null,
  originPluginId: null,
  visibility: "unknown",
  hidden: true,
};

const defaultRunner: BbCliRunner = async (bin, args, opts) => {
  const { stdout } = await execFileAsync(bin, [...args], { timeout: opts.timeoutMs, env: opts.env });
  return stdout;
};

interface VisibilityFacts {
  readonly inBb: boolean;
  readonly threadId: string | null;
  readonly originPluginId: string | null;
  readonly visibility: BbVisibility;
  readonly forcedHidden?: boolean;
}

function make(facts: VisibilityFacts): BbThreadVisibility {
  const { inBb, threadId, originPluginId, visibility } = facts;
  const hidden = facts.forcedHidden === true || originPluginId === "workflows" || (inBb && visibility !== "visible");
  return { inBb, threadId, originPluginId, visibility, hidden };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ParsedThread {
  readonly visibility: "visible" | "hidden";
  readonly originPluginId: string | null;
}

/** Strict parse of `bb thread show --json`. Any ambiguity returns null. */
export function parseThreadShow(stdout: string, threadId: string): ParsedThread | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const nested = isRecord(parsed["thread"]) ? parsed["thread"] : null;
  const sources = nested ? [nested, parsed] : [parsed];

  const pick = (key: string): unknown[] => sources.map((s) => s[key]).filter((v) => v !== undefined);
  const visibilities = pick("visibility");
  const ids = pick("id");
  const origins = pick("originPluginId");

  if (visibilities.length === 0 || new Set(visibilities).size !== 1) return null;
  const visibility = visibilities[0];
  if (visibility !== "visible" && visibility !== "hidden") return null;
  if (ids.length === 0 || ids.some((id) => id !== threadId)) return null;
  if (new Set(origins).size > 1) return null;
  const origin = origins[0];
  if (origin !== undefined && origin !== null && typeof origin !== "string") return null;
  return { visibility, originPluginId: typeof origin === "string" ? origin : null };
}

/**
 * Detects whether this Pi session runs inside a hidden BB thread (e.g. a BB
 * workflow worker) where nobody sees interactive prompts. Inside BB, only a
 * positively visible thread may prompt: CLI failure, timeouts, malformed or
 * contradictory data all report `unknown`, which counts as hidden.
 */
export async function detectBbThreadVisibility(
  env: NodeJS.ProcessEnv = process.env,
  runBb: BbCliRunner = defaultRunner,
): Promise<BbThreadVisibility> {
  const forcedHidden = env["PI_SANDBOX_HIDDEN"]?.trim();
  const threadId = env["BB_THREAD_ID"]?.trim() || null;
  const inBb = BB_SESSION_MARKERS.some((name) => (env[name]?.trim() ?? "").length > 0);

  if (forcedHidden === "1" || forcedHidden === "true") {
    return make({ inBb: true, threadId, originPluginId: "env-override", visibility: "hidden", forcedHidden: true });
  }
  if (!inBb) return make({ inBb: false, threadId: null, originPluginId: null, visibility: "visible" });
  if (!threadId) return make({ inBb: true, threadId: null, originPluginId: null, visibility: "unknown" });

  const bbBin = env["BB_CLI"]?.trim() || "bb";
  try {
    const stdout = await runBb(bbBin, ["thread", "show", threadId, "--json"], { timeoutMs: BB_QUERY_TIMEOUT_MS, env });
    const parsed = parseThreadShow(stdout, threadId);
    if (!parsed) return make({ inBb: true, threadId, originPluginId: null, visibility: "unknown" });
    return make({ inBb: true, threadId, originPluginId: parsed.originPluginId, visibility: parsed.visibility });
  } catch {
    return make({ inBb: true, threadId, originPluginId: null, visibility: "unknown" });
  }
}
