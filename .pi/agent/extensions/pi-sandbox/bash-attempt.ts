/**
 * Shapes one sandboxed bash attempt. SRT tags Seatbelt log lines with the
 * first 100 characters of the wrapped command, so every attempt starts with a
 * fresh opaque comment that fills that window: violations can then be matched
 * to exactly one attempt. A preamble inside confinement sets the private temp
 * dir and restores the user's PATH (the outer shell runs with a trusted PATH).
 */

import { randomBytes } from "node:crypto";

/** SRT encodes this many leading characters into each violation's tag. */
export const SRT_TAG_WINDOW = 100;
/** Directories the unconfined outer shell may resolve `env` and `sandbox-exec` from. */
export const TRUSTED_OUTER_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const JAVA_IPV4_FLAG = "-Djava.net.preferIPv4Stack=true";

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A fixed-length random marker longer than SRT's tag window. */
export function newAttemptTag(): string {
  return `# pi-sandbox-attempt-${randomBytes(48).toString("hex")}`;
}

export interface AttemptEnvironment {
  readonly tmpDir: string;
  /** The scrubbed user PATH, restored only inside confinement. */
  readonly path: string;
  /** SRT forces IPv4 for Java when local binding is allowed; keep only that flag. */
  readonly allowLocalBinding: boolean;
}

export function buildAttemptCommand(command: string, tag: string, env: AttemptEnvironment): string {
  if (tag.length < SRT_TAG_WINDOW || tag.includes("\n")) throw new Error("attempt tag must fill the SRT tag window on one line");
  const tmp = shellQuote(env.tmpDir);
  const java = env.allowLocalBinding ? `export JAVA_TOOL_OPTIONS=${shellQuote(JAVA_IPV4_FLAG)}` : "unset JAVA_TOOL_OPTIONS";
  return [
    tag,
    `export TMPDIR=${tmp} TMP=${tmp} TEMP=${tmp} PATH=${shellQuote(env.path)}`,
    `unset CLAUDE_CODE_TMPDIR CLAUDE_TMPDIR; ${java}`,
    command,
  ].join("\n");
}

/** Outer-shell environment: scrubbed variables, trusted PATH, private temp. */
export function outerShellEnv(scrubbed: NodeJS.ProcessEnv, tmpDir: string): NodeJS.ProcessEnv {
  return { ...scrubbed, PATH: TRUSTED_OUTER_PATH, TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir };
}
