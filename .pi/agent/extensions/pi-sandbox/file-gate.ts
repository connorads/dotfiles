import { realpathSync } from "node:fs";
import path from "node:path";

import type { ResolvedSandboxPolicy } from "./types.ts";

export type FileGateVerdict =
  | { readonly decision: "allow" }
  | { readonly decision: "hard-deny"; readonly reason: string; readonly resolvedPath: string }
  | { readonly decision: "escalate"; readonly reason: string; readonly resolvedPath: string };

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

function canonicalizePath(targetPath: string, cwd: string): string {
  const cleaned = targetPath.startsWith("@") ? targetPath.slice(1) : targetPath;
  const resolved = path.resolve(cwd, cleaned);
  try {
    return realpathSync(resolved);
  } catch {
    // Walk up until an existing parent resolves (handles non-existent new files under /tmp -> /private/tmp).
    let cur = path.dirname(resolved);
    const tail: string[] = [path.basename(resolved)];
    while (cur !== path.dirname(cur)) {
      try {
        return path.join(realpathSync(cur), ...tail.reverse());
      } catch {
        tail.push(path.basename(cur));
        cur = path.dirname(cur);
      }
    }
    return resolved;
  }
}

function matchesRule(candidate: string, rule: string): number {
  const normalizedRule = rule.endsWith("/**") ? rule.slice(0, -3) : rule;
  const cleanRule = normalizedRule.replace(/\/+$/, "");
  if (cleanRule.length === 0) return -1;
  if (candidate === cleanRule || candidate.startsWith(`${cleanRule}/`)) {
    return cleanRule.length;
  }
  return -1;
}

function bestMatchLength(candidate: string, rules: readonly string[]): number {
  let best = -1;
  for (const rule of rules) {
    const score = matchesRule(candidate, rule);
    if (score > best) best = score;
  }
  return best;
}

export function extractFileToolPath(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): string | null {
  if (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName)) return null;
  const raw = input["path"] ?? input["file_path"];
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  // grep/find/ls default to cwd when path is omitted.
  if (toolName === "grep" || toolName === "find" || toolName === "ls") return cwd;
  return null;
}

/**
 * Evaluates host Pi file tools (read/write/edit/grep/find/ls) against the same
 * policy loaded for srt Seatbelt so host file tools cannot bypass the sandbox.
 *
 * Precedence matches Seatbelt / srt:
 * - Read: allowRead beats denyRead when more specific; otherwise denyRead hard-denies.
 * - Write: denyWrite ALWAYS beats allowWrite (hard-deny); writes outside allowWrite escalate.
 */
export function evaluateFileTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  policy: ResolvedSandboxPolicy,
): FileGateVerdict {
  const rawPath = extractFileToolPath(toolName, input, cwd);
  if (rawPath === null) return { decision: "allow" };

  const resolved = canonicalizePath(rawPath, cwd);

  // Check read rules on both read and write tools (edit reads before writing).
  const denyReadScore = bestMatchLength(resolved, policy.filesystem.denyRead);
  const allowReadScore = bestMatchLength(resolved, policy.filesystem.allowRead);
  if (denyReadScore >= 0 && denyReadScore >= allowReadScore) {
    return {
      decision: "hard-deny",
      resolvedPath: resolved,
      reason: `Blocked by sandbox denyRead policy: ${resolved}`,
    };
  }

  if (WRITE_TOOLS.has(toolName)) {
    const denyWriteScore = bestMatchLength(resolved, policy.filesystem.denyWrite);
    if (denyWriteScore >= 0) {
      return {
        decision: "hard-deny",
        resolvedPath: resolved,
        reason: `Blocked by sandbox denyWrite policy: ${resolved}`,
      };
    }

    const allowWriteScore = bestMatchLength(resolved, policy.filesystem.allowWrite);
    if (allowWriteScore < 0) {
      return {
        decision: "escalate",
        resolvedPath: resolved,
        reason: `Write outside sandbox allowWrite roots: ${resolved}`,
      };
    }
  }

  return { decision: "allow" };
}
