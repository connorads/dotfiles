import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { globToRegex, hasGlob, staticPrefix } from "./glob.ts";
import { findMandatoryWriteProtection, findReviewRequiredWrite } from "./protected-paths.ts";
import type { ResolvedSandboxPolicy } from "./types.ts";

/** Why a write escalates: it leaves allowWrite, or it is a review-only persistence target inside it. */
export type EscalationScope = "outside-allow-write" | "review-required";

export type FileGateVerdict =
  | { readonly decision: "allow" }
  | { readonly decision: "hard-deny"; readonly reason: string; readonly resolvedPath: string }
  | { readonly decision: "escalate"; readonly reason: string; readonly resolvedPath: string; readonly scope: EscalationScope };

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

const globRegexCache = new Map<string, RegExp>();

function globRegex(rule: string): RegExp {
  let re = globRegexCache.get(rule);
  if (!re) {
    re = new RegExp(globToRegex(rule));
    globRegexCache.set(rule, re);
  }
  return re;
}

/**
 * Specificity of `rule` for `candidate`, or -1 when it does not apply.
 * Literal rules cover the path and everything below it. Glob rules match
 * exactly as the Seatbelt profile compiles them, scored by their static prefix.
 */
function matchesRule(candidate: string, rule: string): number {
  const normalizedRule = rule.endsWith("/**") ? rule.slice(0, -3) : rule;
  const cleanRule = normalizedRule.replace(/\/+$/, "");
  if (cleanRule.length === 0) return -1;
  if (hasGlob(cleanRule)) return globRegex(rule).test(candidate) ? staticPrefix(rule).length : -1;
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

export interface ReadRules {
  readonly denyRead: readonly string[];
  readonly allowRead: readonly string[];
}

/** True when `candidate` is read-denied (denyRead wins unless a more specific allowRead applies). */
export function isReadDeniedBy(candidate: string, rules: ReadRules): boolean {
  const denyReadScore = bestMatchLength(candidate, rules.denyRead);
  const allowReadScore = bestMatchLength(candidate, rules.allowRead);
  return denyReadScore >= 0 && denyReadScore >= allowReadScore;
}

export function isReadDenied(candidate: string, policy: ResolvedSandboxPolicy): boolean {
  return isReadDeniedBy(candidate, policy.filesystem);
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

const GIT_CONTROL_SECTION = /^\s*\[\s*(core|include|includeif|alias|filter|diff|merge|credential|gpg|sequence|uploadpack|receive)\b/im;
const GIT_EXEC_KEY = /^\s*(fsmonitor|hookspath|sshcommand|pager|askpass|gitproxy|textconv|worktree)\s*=/im;
const GIT_HEAD_CONTENT = /^\s*(ref:\s*\S|[0-9a-f]{40}([0-9a-f]{24})?\s*$)/i;

/** Text a write or edit call would put into the file (edit: only the replacement fragments). */
export function proposedWriteTexts(toolName: string, input: Record<string, unknown>): string[] {
  if (toolName === "write") return typeof input["content"] === "string" ? [input["content"]] : [];
  if (toolName !== "edit") return [];
  let edits: unknown = input["edits"];
  if (typeof edits === "string") {
    try {
      edits = JSON.parse(edits);
    } catch {
      edits = [];
    }
  }
  const list: unknown[] = Array.isArray(edits) ? edits : edits === undefined ? [] : [edits];
  const texts = list.flatMap((e) =>
    typeof e === "object" && e !== null && typeof (e as { newText?: unknown }).newText === "string" ? [(e as { newText: string }).newText] : [],
  );
  if (typeof input["newText"] === "string") texts.push(input["newText"]);
  return texts;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Git treats a directory with HEAD, objects/ and refs/ as a repository; any two of them is close enough. */
function looksLikeGitDir(dir: string): boolean {
  const objects = isDirectory(path.join(dir, "objects"));
  const refs = isDirectory(path.join(dir, "refs"));
  return (objects && refs) || (isFile(path.join(dir, "HEAD")) && (objects || refs));
}

/**
 * Returns a rule name when a write would build Git control state from
 * ordinary files: a fake gitdir's HEAD, config or commondir. A gitfile or
 * GIT_DIR pointed at it would make an unsandboxed `git status` run its config.
 */
export function findGitControlWrite(target: string, texts: readonly string[]): string | null {
  const name = path.basename(target).toLowerCase();
  if (name === "commondir") return "git control file commondir";
  const shaped = looksLikeGitDir(path.dirname(target));
  if (name === "head" && (shaped || texts.some((t) => GIT_HEAD_CONTENT.test(t)))) return "git control file HEAD";
  if ((name === "config" || name === "config.worktree") && (shaped || texts.some((t) => GIT_CONTROL_SECTION.test(t) || GIT_EXEC_KEY.test(t)))) {
    return `git control file ${name}`;
  }
  return null;
}

export function extractFileToolPath(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): string | null {
  if (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName)) return null;
  const raw = input["path"] ?? input["file_path"];
  // Pi resolves the path untrimmed, so the gate must too.
  if (typeof raw === "string" && raw.trim().length > 0) return raw;
  // grep/find/ls default to cwd when path is omitted.
  if (toolName === "grep" || toolName === "find" || toolName === "ls") return cwd;
  return null;
}

export type FileToolTarget =
  | { readonly ok: true; readonly lexical: string; readonly canonical: string }
  | { readonly ok: false; readonly lexical: string; readonly reason: string };

/** Lexical and canonical path a file tool call acts on, or null for tools without a path. */
export function resolveFileToolTarget(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  policy: ResolvedSandboxPolicy,
): FileToolTarget | null {
  const rawPath = extractFileToolPath(toolName, input, cwd);
  if (rawPath === null) return null;
  const lexical = resolveToolPath(rawPath, cwd, policy.homeDir);
  const canonical = canonicalizeTarget(lexical);
  return canonical.ok ? { ok: true, lexical, canonical: canonical.path } : { ok: false, lexical, reason: canonical.reason };
}

/**
 * Evaluates host Pi file tools (read/write/edit/grep/find/ls) against the same
 * policy loaded for srt Seatbelt so host file tools cannot bypass the sandbox.
 *
 * Precedence matches Seatbelt / srt:
 * - Read: allowRead beats denyRead when more specific; otherwise denyRead hard-denies.
 * - Recursive search (grep/find) hard-denies when its root contains a denied path.
 * - Write: mandatory protections, Git control files and denyWrite ALWAYS beat
 *   allowWrite (hard-deny); writes outside allowWrite escalate, and so do
 *   persistence targets inside it.
 * - Ambiguous resolution (symlink loops) hard-denies.
 */
export function evaluateFileTool(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  policy: ResolvedSandboxPolicy,
): FileGateVerdict {
  const target = resolveFileToolTarget(toolName, input, cwd, policy);
  if (target === null) return { decision: "allow" };
  if (!target.ok) {
    return {
      decision: "hard-deny",
      resolvedPath: target.lexical,
      reason: `Blocked: ambiguous path resolution (${target.reason})`,
    };
  }
  const { lexical, canonical: resolved } = target;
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
    const texts = proposedWriteTexts(toolName, input);
    for (const candidate of aliases) {
      const gitControl = findGitControlWrite(candidate, texts);
      if (gitControl) {
        return { decision: "hard-deny", resolvedPath: resolved, reason: `Blocked by mandatory sandbox protection (${gitControl}): ${candidate}` };
      }
    }
    if (verdict.decision === "outside-allow-write") {
      return {
        decision: "escalate",
        scope: "outside-allow-write",
        resolvedPath: resolved,
        reason: `Write outside sandbox allowWrite roots: ${resolved}`,
      };
    }
    const persistence = aliases.map(findReviewRequiredWrite).find((req) => req !== null);
    if (persistence) {
      return {
        decision: "escalate",
        scope: "review-required",
        resolvedPath: resolved,
        reason: `Write to ${persistence.rule} runs code later and needs review: ${resolved}`,
      };
    }
  }

  return { decision: "allow" };
}
