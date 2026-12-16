import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findMandatoryWriteProtection } from "./protected-paths.ts";
import type { ResolvedSandboxPolicy } from "./types.ts";

export type FileGateVerdict =
  | { readonly decision: "allow" }
  | { readonly decision: "hard-deny"; readonly reason: string; readonly resolvedPath: string }
  | { readonly decision: "escalate"; readonly reason: string; readonly resolvedPath: string };

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const RECURSIVE_READ_TOOLS = new Set(["grep", "find"]);
const MAX_SYMLINK_HOPS = 40;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Resolves a tool path the same way Pi's file tools do (path-utils resolveToCwd):
 * unicode-space normalisation, `@` prefix stripping, `~` expansion, `file://` URLs.
 */
export function resolveToolPath(rawPath: string, cwd: string, homeDir: string = homedir()): string {
  let p = rawPath.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p === "~") p = homeDir;
  else if (p.startsWith("~/")) p = path.join(homeDir, p.slice(2));
  else if (p.startsWith("file://")) p = fileURLToPath(p);
  return path.resolve(cwd, p);
}

export type CanonicalPathResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string };

class AmbiguousPathError extends Error {}

/**
 * Canonicalises `absPath`, following symlinks even when their targets do not
 * exist yet (dangling links). A plain realpath fallback to the parent would
 * treat `ws/link -> /outside/new.txt` as a workspace path.
 */
export function canonicalizeTarget(absPath: string): CanonicalPathResult {
  let hops = 0;
  const resolve = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      // Fall through to manual resolution.
    }
    let isLink = false;
    try {
      isLink = lstatSync(p).isSymbolicLink();
    } catch {
      isLink = false;
    }
    if (isLink) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) throw new AmbiguousPathError(`too many symlink hops resolving ${absPath}`);
      const parent = resolve(path.dirname(p));
      return resolve(path.resolve(parent, readlinkSync(p)));
    }
    const parent = path.dirname(p);
    if (parent === p) return p;
    return path.join(resolve(parent), path.basename(p));
  };
  try {
    return { ok: true, path: resolve(absPath) };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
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

export function bestMatchLength(candidate: string, rules: readonly string[]): number {
  let best = -1;
  for (const rule of rules) {
    const score = matchesRule(candidate, rule);
    if (score > best) best = score;
  }
  return best;
}

function ruleRoot(rule: string): string {
  return (rule.endsWith("/**") ? rule.slice(0, -3) : rule).replace(/\/+$/, "");
}

/** True when `candidate` is read-denied (denyRead wins unless a more specific allowRead applies). */
export function isReadDenied(candidate: string, policy: ResolvedSandboxPolicy): boolean {
  const denyReadScore = bestMatchLength(candidate, policy.filesystem.denyRead);
  const allowReadScore = bestMatchLength(candidate, policy.filesystem.allowRead);
  return denyReadScore >= 0 && denyReadScore >= allowReadScore;
}

/** Returns a denyRead rule strictly inside `dir` that allowRead does not re-open, if any. */
function findDeniedDescendant(dir: string, policy: ResolvedSandboxPolicy): string | null {
  const prefix = dir === "/" ? "/" : `${dir}/`;
  for (const rule of policy.filesystem.denyRead) {
    const root = ruleRoot(rule);
    if (root.length > 0 && root.startsWith(prefix) && isReadDenied(root, policy)) return root;
  }
  return null;
}

export type WriteTargetVerdict =
  | { readonly decision: "inside-allow-write" }
  | { readonly decision: "outside-allow-write" }
  | { readonly decision: "hard-deny"; readonly reason: string };

/**
 * Classifies a write target. Mandatory protections and denyWrite are checked
 * on every alias (lexical and canonical) and always beat allowWrite.
 */
export function classifyWriteTarget(
  aliases: readonly string[],
  canonical: string,
  policy: ResolvedSandboxPolicy,
): WriteTargetVerdict {
  for (const candidate of aliases) {
    const mandatory = findMandatoryWriteProtection(candidate);
    if (mandatory) {
      return { decision: "hard-deny", reason: `Blocked by mandatory sandbox protection (${mandatory}): ${candidate}` };
    }
  }
  for (const candidate of aliases) {
    if (bestMatchLength(candidate, policy.filesystem.denyWrite) >= 0) {
      return { decision: "hard-deny", reason: `Blocked by sandbox denyWrite policy: ${candidate}` };
    }
  }
  return bestMatchLength(canonical, policy.filesystem.allowWrite) >= 0
    ? { decision: "inside-allow-write" }
    : { decision: "outside-allow-write" };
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
 * - Recursive search (grep/find) hard-denies when its root contains a denied path.
 * - Write: mandatory protections and denyWrite ALWAYS beat allowWrite (hard-deny);
 *   writes outside allowWrite escalate.
 * - Ambiguous resolution (symlink loops) hard-denies.
 */
export function evaluateFileTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  policy: ResolvedSandboxPolicy,
): FileGateVerdict {
  const rawPath = extractFileToolPath(toolName, input, cwd);
  if (rawPath === null) return { decision: "allow" };

  const lexical = resolveToolPath(rawPath, cwd, policy.homeDir);
  const canonicalResult = canonicalizeTarget(lexical);
  if (!canonicalResult.ok) {
    return {
      decision: "hard-deny",
      resolvedPath: lexical,
      reason: `Blocked: ambiguous path resolution (${canonicalResult.reason})`,
    };
  }
  const resolved = canonicalResult.path;
  const aliases = resolved === lexical ? [resolved] : [lexical, resolved];

  // Check read rules on both read and write tools (edit reads before writing).
  for (const candidate of aliases) {
    if (isReadDenied(candidate, policy)) {
      return {
        decision: "hard-deny",
        resolvedPath: resolved,
        reason: `Blocked by sandbox denyRead policy: ${candidate}`,
      };
    }
  }

  if (RECURSIVE_READ_TOOLS.has(toolName)) {
    for (const candidate of aliases) {
      const denied = findDeniedDescendant(candidate, policy);
      if (denied) {
        return {
          decision: "hard-deny",
          resolvedPath: resolved,
          reason: `Blocked: ${toolName} root ${candidate} contains denyRead path ${denied}. Narrow the search path.`,
        };
      }
    }
  }

  if (WRITE_TOOLS.has(toolName)) {
    const verdict = classifyWriteTarget(aliases, resolved, policy);
    if (verdict.decision === "hard-deny") {
      return { decision: "hard-deny", resolvedPath: resolved, reason: verdict.reason };
    }
    if (verdict.decision === "outside-allow-write") {
      return {
        decision: "escalate",
        resolvedPath: resolved,
        reason: `Write outside sandbox allowWrite roots: ${resolved}`,
      };
    }
  }

  return { decision: "allow" };
}
