import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { canonicalizeTarget, classifyWriteTarget, isReadDenied } from "./file-gate.ts";
import { findMandatoryWriteProtection } from "./protected-paths.ts";
import { parseRetryableFileCommand } from "./shell-analysis.ts";
import type { ResolvedSandboxPolicy } from "./types.ts";

/**
 * Decides whether a bash command blocked by Seatbelt may be offered a single
 * retry. A retry always runs inside srt with exactly one extra allowWrite
 * path; denyRead, denyWrite, mandatory denies and the network allowlist stay
 * enforced. Everything here is deterministic and runs before any reviewer.
 *
 * srt grants an allowWrite path as a Seatbelt subpath and compiles glob
 * characters into regexes, so a retry target must be a literal path that is
 * an existing file or does not exist yet. Only plain file utilities are
 * retried, so the grant is used by the action the prompt shows and nothing
 * else.
 */
export type RetryPlan =
  | { readonly kind: "retry"; readonly target: string }
  | { readonly kind: "refuse"; readonly reason: string };

export interface SeatbeltDenial {
  readonly operation: string;
  readonly path: string;
}

const DENIAL_LINE = /\bdeny\(\d+\)\s+([a-z][\w*-]*)\s+(.+)$/i;
/** Characters srt treats as glob syntax in allowWrite entries. */
const GLOB_CHARS = /[*?[\]]/;
const EPERM_LINE = /operation not permitted|\bEPERM\b/i;

/** Parses `... deny(1) file-write-create /path` Seatbelt log lines. */
export function parseSeatbeltDenial(line: string): SeatbeltDenial | null {
  const match = DENIAL_LINE.exec(line.trim());
  if (!match) return null;
  const operation = match[1] ?? "";
  const target = (match[2] ?? "").trim();
  return { operation: operation.toLowerCase(), path: target };
}

export interface PlanRetryInput {
  readonly command: string;
  readonly violations: readonly string[];
  readonly policy: ResolvedSandboxPolicy;
  /** Directory the command ran in; relative path words resolve against it. */
  readonly cwd?: string;
  readonly homeDir?: string;
  /** The first attempt's stderr; EPERM paths in it must agree with the logged violation. */
  readonly stderr?: string;
  /** PATH whose directories are never retry targets (defaults to Pi's PATH). */
  readonly searchPath?: string;
}

function refuse(reason: string): RetryPlan {
  return { kind: "refuse", reason };
}

/** Expands path-like words (`~`, `$HOME`, absolute, relative with a slash) for protected-path checks. */
function pathLikeWords(words: readonly string[], cwd: string, homeDir: string): string[] {
  const out: string[] = [];
  for (const raw of words) {
    // Strip leading redirect operators such as >, >>, 2>, &>, <.
    let word = raw.replace(/^(\d*|&)?(>>|>\||>&|>|<<<|<<|<&|<)/, "");
    word = word.replace(/^\$\{?HOME\}?(?=\/|$)/, homeDir);
    if (word === "~" || word.startsWith("~/")) word = path.join(homeDir, word.slice(1));
    if (word.length === 0 || word.startsWith("-") || word.includes("://")) continue;
    if (!word.includes("/") && !word.startsWith(".")) continue;
    out.push(path.resolve(cwd, word));
  }
  return out;
}

function isSameOrInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function canonicalOrSelf(p: string): string {
  const canonical = canonicalizeTarget(p);
  return canonical.ok ? canonical.path : p;
}

/** Directories whose contents run code later: launchd agents and every PATH entry. */
function persistenceRoots(homeDir: string, searchPath: string): Array<{ root: string; label: string }> {
  const launchd = [
    path.join(homeDir, "Library", "LaunchAgents"),
    path.join(homeDir, "Library", "LaunchDaemons"),
    path.join(homeDir, "Library", "StartupItems"),
    "/Library/LaunchAgents",
    "/Library/LaunchDaemons",
    "/Library/StartupItems",
  ].map((root) => ({ root, label: "persistence directory" }));
  const pathDirs = searchPath
    .split(":")
    .filter((entry) => path.isAbsolute(entry))
    .map((entry) => ({ root: path.resolve(entry), label: "PATH directory" }));
  return [...launchd, ...pathDirs].flatMap(({ root, label }) => {
    const canonical = canonicalOrSelf(root);
    return canonical === root ? [{ root, label }] : [{ root, label }, { root: canonical, label }];
  });
}

/** Paths an EPERM stderr line names: the last quoted path, else the field before the error text. */
function epermPath(line: string): string | null {
  const quoted = [...line.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? "");
  if (quoted.length > 0) return quoted.at(-1) ?? null;
  const fields = line.split(": ");
  const at = fields.findIndex((f) => EPERM_LINE.test(f));
  return at > 0 ? (fields[at - 1] ?? null) : null;
}

/**
 * srt's log monitor keeps only one violation per log chunk, so a command that
 * hit two targets can look like one. Every EPERM path in stderr must resolve
 * to the logged target.
 */
function findStderrDisagreement(stderr: string, target: string, canonicalTarget: string, cwd: string): string | null {
  for (const line of stderr.split("\n")) {
    if (!EPERM_LINE.test(line)) continue;
    const named = epermPath(line);
    if (named === null) return line.trim().slice(0, 200);
    const resolved = path.resolve(cwd, named);
    if (resolved !== target && canonicalOrSelf(resolved) !== canonicalTarget) return named;
  }
  return null;
}

function isExistingDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function planFilesystemRetry(input: PlanRetryInput): RetryPlan {
  const { command, violations, policy } = input;
  const homeDir = input.homeDir ?? homedir();
  const cwd = input.cwd ?? policy.workspaceRoot;

  const shape = parseRetryableFileCommand(command);
  if (shape.kind === "refuse") {
    return shape.reason.startsWith("compound")
      ? refuse(`${shape.reason} cannot be retried; run the outside-workspace write as its own simple command`)
      : refuse(`${shape.reason}; retries run only cp, mv, mkdir, touch, tee, install, ln, echo, printf or cat`);
  }

  if (violations.length === 0) {
    return refuse("no Seatbelt write-denial evidence was recorded for this command");
  }

  const targets = new Set<string>();
  for (const line of violations) {
    const denial = parseSeatbeltDenial(line);
    if (!denial) return refuse(`unrecognised sandbox denial: ${line.slice(0, 200)}`);
    if (!denial.operation.startsWith("file-write")) {
      return refuse(`${denial.operation} denials are final and cannot be retried`);
    }
    if (!denial.path.startsWith("/")) return refuse(`write denial without an absolute path: ${denial.path}`);
    targets.add(denial.path);
  }
  if (targets.size !== 1) {
    return refuse(`retry needs exactly one denied write target, saw ${targets.size}`);
  }
  const target = [...targets][0] ?? "";
  if (GLOB_CHARS.test(target)) {
    return refuse(`write target contains glob characters (* ? [ ]), which the sandbox would treat as a pattern: ${target}`);
  }

  const canonical = canonicalizeTarget(target);
  if (!canonical.ok) return refuse(`ambiguous write target: ${canonical.reason}`);
  const aliases = canonical.path === target ? [target] : [target, canonical.path];

  for (const alias of aliases) {
    if (isReadDenied(alias, policy)) return refuse(`write target is under denyRead: ${alias}`);
  }
  const verdict = classifyWriteTarget(aliases, canonical.path, policy);
  if (verdict.decision === "hard-deny") return refuse(verdict.reason);
  if (verdict.decision === "inside-allow-write") {
    return refuse(`write to ${target} was denied by a mandatory sandbox rule inside allowWrite`);
  }
  if (isExistingDirectory(canonical.path)) {
    return refuse(`${target} is an existing directory; a grant would cover everything inside it`);
  }
  for (const { root, label } of persistenceRoots(homeDir, input.searchPath ?? process.env["PATH"] ?? "")) {
    if (aliases.some((alias) => isSameOrInside(alias, root) || isSameOrInside(root, alias))) {
      return refuse(`write target overlaps the ${label} ${root}, which runs code later`);
    }
  }

  if (input.stderr !== undefined) {
    const disagreement = findStderrDisagreement(input.stderr, target, canonical.path, cwd);
    if (disagreement !== null) {
      return refuse(`stderr reports another denied path (${disagreement}); the violation log may be incomplete`);
    }
  }

  for (const referenced of pathLikeWords(shape.words, cwd, homeDir)) {
    if (isReadDenied(referenced, policy)) return refuse(`command references denyRead path ${referenced}`);
    const mandatory = findMandatoryWriteProtection(referenced);
    if (mandatory) return refuse(`command references ${mandatory}: ${referenced}`);
    const refVerdict = classifyWriteTarget([referenced], referenced, policy);
    if (refVerdict.decision === "hard-deny") return refuse(`command references ${refVerdict.reason}`);
  }

  return { kind: "retry", target };
}
