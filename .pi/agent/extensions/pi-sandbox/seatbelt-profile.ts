/**
 * Compiles the resolved sandbox policy into a macOS Seatbelt profile for one
 * confined host file-tool call. Paths reach the profile only as `-D`
 * parameters; glob rules from trusted policy become JSON-escaped regexes.
 * Untrusted text is never interpolated into SBPL.
 *
 * Rule order matters: Seatbelt applies the last matching rule.
 * 1. Allow everything except network and file writes.
 * 2. Writes: only the session scratch dir, one exact mutation target and
 *    individually listed missing directories.
 * 3. Reads: denyRead, then more specific allowRead, then denies nested in
 *    (or equal to) an allowRead root, so deny wins ties.
 * 4. denyWrite and mandatory protections last, so they beat every grant.
 */

import path from "node:path";

import type { ResolvedSandboxPolicy } from "./types.ts";

export interface FileWorkerProfileInput {
  readonly policy: ResolvedSandboxPolicy;
  readonly sessionTmpDir: string;
  /** Canonical file the worker may create or modify, or null for read-only tools. */
  readonly writeTarget: string | null;
  /** Canonical missing directories the worker may create, outermost first. */
  readonly createDirs: readonly string[];
}

export interface CompiledProfile {
  readonly profile: string;
  readonly params: Readonly<Record<string, string>>;
}

export type CompileResult =
  | { readonly ok: true; readonly compiled: CompiledProfile }
  | { readonly ok: false; readonly reason: string };

const UNSUPPORTED_GLOB = /[[\]{}]/;
const GLOB = /[*?]/;

type PathRule = { readonly kind: "subpath"; readonly root: string } | { readonly kind: "regex"; readonly regex: string };

function hasControlCharacter(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

function globToRegex(pattern: string): string {
  const body = pattern
    .replace(/[.^$+()|\\]/g, "\\$&")
    .replace(/\*\*\//g, "__GLOBSTAR_SLASH__")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("__GLOBSTAR_SLASH__", "(.*/)?")
    .replaceAll("__GLOBSTAR__", ".*");
  return `^${body}$`;
}

function parseRule(rule: string): PathRule | string {
  if (!path.isAbsolute(rule)) return `relative path rule ${rule}`;
  if (UNSUPPORTED_GLOB.test(rule)) return `unsupported glob syntax in ${rule}`;
  if (hasControlCharacter(rule) || rule.includes('"')) return `control or quote character in ${rule}`;
  const stripped = rule.endsWith("/**") ? rule.slice(0, -3) : rule;
  if (!GLOB.test(stripped)) return { kind: "subpath", root: stripped.replace(/\/+$/, "") || "/" };
  return { kind: "regex", regex: globToRegex(rule) };
}

function isNestedOrEqual(inner: string, outer: string): boolean {
  return outer === "/" || inner === outer || inner.startsWith(`${outer}/`);
}

class ProfileBuilder {
  readonly lines: string[] = [];
  readonly params: Record<string, string> = {};
  #counter = 0;

  param(prefix: string, value: string): string {
    const name = `${prefix}_${this.#counter}`;
    this.#counter += 1;
    this.params[name] = value;
    return `(param "${name}")`;
  }

  filter(rule: PathRule, prefix: string): string {
    return rule.kind === "subpath" ? `(subpath ${this.param(prefix, rule.root)})` : `(regex ${JSON.stringify(rule.regex)})`;
  }
}

function parseAll(rules: readonly string[]): { ok: true; rules: PathRule[] } | { ok: false; reason: string } {
  const out: PathRule[] = [];
  for (const raw of rules) {
    const parsed = parseRule(raw);
    if (typeof parsed === "string") return { ok: false, reason: parsed };
    out.push(parsed);
  }
  return { ok: true, rules: out };
}

export function compileFileWorkerProfile(input: FileWorkerProfileInput): CompileResult {
  const absolute = [input.sessionTmpDir, ...(input.writeTarget ? [input.writeTarget] : []), ...input.createDirs];
  const relative = absolute.find((p) => !path.isAbsolute(p) || hasControlCharacter(p));
  if (relative !== undefined) return { ok: false, reason: `invalid worker path ${JSON.stringify(relative)}` };

  const denyRead = parseAll(input.policy.filesystem.denyRead);
  if (!denyRead.ok) return denyRead;
  const allowRead = parseAll(input.policy.filesystem.allowRead);
  if (!allowRead.ok) return allowRead;
  const denyWrite = parseAll(input.policy.filesystem.denyWrite);
  if (!denyWrite.ok) return denyWrite;

  const b = new ProfileBuilder();
  b.lines.push(
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    '(allow file-write-data (literal "/dev/null"))',
    `(allow file-write* (subpath ${b.param("SCRATCH", input.sessionTmpDir)}))`,
  );
  if (input.writeTarget) b.lines.push(`(allow file-write* (literal ${b.param("TARGET", input.writeTarget)}))`);
  for (const dir of input.createDirs) b.lines.push(`(allow file-write-create (literal ${b.param("MKDIR", dir)}))`);

  for (const rule of denyRead.rules) b.lines.push(`(deny file-read* ${b.filter(rule, "DENY_READ")})`);
  for (const rule of allowRead.rules) b.lines.push(`(allow file-read* ${b.filter(rule, "ALLOW_READ")})`);
  const allowRoots = allowRead.rules.flatMap((r) => (r.kind === "subpath" ? [r.root] : []));
  for (const rule of denyRead.rules) {
    if (rule.kind === "subpath" && allowRoots.some((root) => isNestedOrEqual(rule.root, root))) {
      b.lines.push(`(deny file-read* ${b.filter(rule, "DENY_READ")})`);
    }
  }
  if (denyRead.rules.length > 0) {
    // Directory metadata only, so realpath() can traverse ancestors of allowed paths.
    b.lines.push("(allow file-read-metadata (vnode-type DIRECTORY))");
  }

  for (const rule of denyWrite.rules) b.lines.push(`(deny file-write* ${b.filter(rule, "DENY_WRITE")})`);
  return { ok: true, compiled: { profile: b.lines.join("\n"), params: b.params } };
}

/** `-D NAME=value` arguments for `/usr/bin/sandbox-exec`. */
export function profileParamArgs(params: Readonly<Record<string, string>>): string[] {
  return Object.entries(params).flatMap(([name, value]) => ["-D", `${name}=${value}`]);
}
