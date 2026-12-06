import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface BbThreadVisibility {
  readonly inBb: boolean;
  readonly threadId: string | null;
  readonly hidden: boolean;
  readonly originPluginId: string | null;
}

/**
 * Detects whether this Pi session is running inside a hidden BB thread
 * (e.g. a BB workflow worker) where nobody sees interactive prompts.
 * Queried once per session and cached.
 */
export async function detectBbThreadVisibility(
  env: NodeJS.ProcessEnv = process.env,
): Promise<BbThreadVisibility> {
  const forcedHidden = env["PI_SANDBOX_HIDDEN"]?.trim();
  const threadId = env["BB_THREAD_ID"]?.trim() || null;

  if (forcedHidden === "1" || forcedHidden === "true") {
    return { inBb: true, threadId, hidden: true, originPluginId: "env-override" };
  }
  if (!threadId) {
    return { inBb: false, threadId: null, hidden: false, originPluginId: null };
  }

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
    const visibility = parsed.thread?.visibility ?? parsed.visibility ?? "visible";
    const originPluginId = parsed.thread?.originPluginId ?? parsed.originPluginId ?? null;
    const hidden = visibility === "hidden" || originPluginId === "workflows";
    return { inBb: true, threadId, hidden, originPluginId };
  } catch {
    // If bb CLI query fails inside BB, assume visible so interactive threads keep working.
    return { inBb: true, threadId, hidden: false, originPluginId: null };
  }
}
