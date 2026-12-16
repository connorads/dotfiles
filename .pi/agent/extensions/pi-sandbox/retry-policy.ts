import { homedir } from "node:os";
import path from "node:path";

import { canonicalizeTarget, classifyWriteTarget, isReadDenied } from "./file-gate.ts";
import { findMandatoryWriteProtection } from "./protected-paths.ts";
import { analyseShellCommand } from "./shell-analysis.ts";
import type { ResolvedSandboxPolicy } from "./types.ts";

/**
 * Decides whether a bash command blocked by Seatbelt may be offered a single
 * retry. A retry always runs inside srt with exactly one extra allowWrite
 * path; denyRead, denyWrite, mandatory denies and the network allowlist stay
 * enforced. Everything here is deterministic and runs before any reviewer.
 */
export type RetryPlan =
  | { readonly kind: "retry"; readonly target: string }
  | { readonly kind: "refuse"; readonly reason: string };

export interface SeatbeltDenial {
  readonly operation: string;
  readonly path: string;
}

const DENIAL_LINE = /\bdeny\(\d+\)\s+([a-z][\w*-]*)\s+(.+)$/i;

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

export function planFilesystemRetry(input: PlanRetryInput): RetryPlan {
  const { command, violations, policy } = input;
  const homeDir = input.homeDir ?? homedir();

  const shape = analyseShellCommand(command);
  if (shape.kind === "compound") {
    return refuse(
      `compound command (${shape.reason}) cannot be retried; run the outside-workspace write as its own simple command`,
    );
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

  for (const referenced of pathLikeWords(shape.words, input.cwd ?? policy.workspaceRoot, homeDir)) {
    if (isReadDenied(referenced, policy)) return refuse(`command references denyRead path ${referenced}`);
    const mandatory = findMandatoryWriteProtection(referenced);
    if (mandatory) return refuse(`command references ${mandatory}: ${referenced}`);
    const refVerdict = classifyWriteTarget([referenced], referenced, policy);
    if (refVerdict.decision === "hard-deny") return refuse(`command references ${refVerdict.reason}`);
  }

  return { kind: "retry", target };
}
