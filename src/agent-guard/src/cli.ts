// agent-guard CLI: one process per hook call.
//
//   agent-guard claude       Claude Code PreToolUse
//   agent-guard codex        Codex PreToolUse
//   agent-guard antigravity  Antigravity PreToolUse
//   agent-guard grok         Grok Build CLI PreToolUse
//   agent-guard eval         {"kind":"shell","command":...} | {"kind":"path","path":...}
//
// Output goes through writeFileSync on fds 1 and 2: touching process.stdout
// makes Bun build its stream wrappers, about 3 ms per call. Stdin is capped at
// 4 MiB. Oversize, unreadable or malformed input fails closed in the target
// host's deny shape.

import { readSync, writeFileSync } from "node:fs";

import {
  AGENT_PROFILES,
  decide,
  evaluateAntigravity,
  evaluateClaude,
  evaluateCodex,
  evaluateGrok,
  type AdapterOptions,
  type AgentName,
  type Decision,
  type HookOutput,
  type PolicyOptions,
} from "./policy.ts";

export const MAX_STDIN_BYTES = 4 * 1024 * 1024;

type Mode = "claude" | "codex" | "antigravity" | "grok" | "eval";
const MODES: ReadonlySet<string> = new Set(["claude", "codex", "antigravity", "grok", "eval"]);

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

type ReadResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly detail: string };

function readStdin(): ReadResult {
  const chunks: Buffer[] = [];
  let total = 0;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buffer, 0, buffer.length, null);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "EAGAIN") {
        Atomics.wait(PAUSE, 0, 0, 1);
        continue;
      }
      if (code === "EOF") break;
      return { ok: false, detail: `stdin unreadable: ${code ?? "error"}` };
    }
    if (n === 0) break;
    total += n;
    if (total > MAX_STDIN_BYTES) return { ok: false, detail: `stdin exceeds ${MAX_STDIN_BYTES} bytes` };
    chunks.push(Buffer.from(buffer.subarray(0, n)));
  }
  return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
}

function failClosed(mode: Mode, detail: string): HookOutput {
  const reason = `agent-guard could not read this tool call (${detail}), so it is blocked.`;
  if (mode === "antigravity") {
    return { exitCode: 0, stdout: JSON.stringify({ decision: "deny", reason }) + "\n", stderr: "" };
  }
  if (mode === "eval") {
    return { exitCode: 0, stdout: JSON.stringify({ decision: "deny", policy: "policy_input", reason }) + "\n", stderr: "" };
  }
  return { exitCode: 2, stdout: "", stderr: reason + "\n" };
}

function evalReply(decision: Decision): HookOutput {
  const body = decision.kind === "pass"
    ? { decision: "pass" }
    : { decision: decision.kind, policy: decision.policy, reason: decision.reason };
  return { exitCode: 0, stdout: JSON.stringify(body) + "\n", stderr: "" };
}

function evaluateEval(payload: unknown, opts: AdapterOptions = {}): HookOutput {
  const input = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
  const agent = typeof input["agent"] === "string" && input["agent"] in AGENT_PROFILES ? (input["agent"] as AgentName) : "eval";
  const own = Array.isArray(input["own"])
    ? input["own"].filter((item): item is string => typeof item === "string")
    : AGENT_PROFILES[agent].own;
  const cwd = typeof input["cwd"] === "string" ? input["cwd"] : opts.cwd;
  const options: PolicyOptions = {
    own,
    ...(opts.home === undefined ? {} : { home: opts.home }),
    ...(opts.secretPaths === undefined ? {} : { secretPaths: opts.secretPaths }),
    ...(cwd === undefined ? {} : { cwd }),
  };
  if (input["kind"] === "shell" && typeof input["command"] === "string") {
    return evalReply(decide({ kind: "shell", command: input["command"] }, options));
  }
  if (input["kind"] === "path" && typeof input["path"] === "string") {
    return evalReply(decide({ kind: "path", path: input["path"] }, options));
  }
  return failClosed("eval", 'expected {"kind":"shell","command":...} or {"kind":"path","path":...}');
}

export function run(mode: Mode, raw: ReadResult, opts: AdapterOptions = {}): HookOutput {
  if (!raw.ok) return failClosed(mode, raw.detail);
  let payload: unknown;
  try {
    payload = JSON.parse(raw.text);
  } catch {
    return failClosed(mode, "stdin is not valid JSON");
  }
  switch (mode) {
    case "claude":
      return evaluateClaude(payload, opts);
    case "codex":
      return evaluateCodex(payload, opts);
    case "antigravity":
      return evaluateAntigravity(payload, opts);
    case "grok":
      return evaluateGrok(payload, opts);
    case "eval":
      return evaluateEval(payload, opts);
  }
}

function main(): number {
  const mode = process.argv[2];
  if (mode === undefined || !MODES.has(mode)) {
    writeFileSync(2, "usage: agent-guard <claude|codex|antigravity|grok|eval> < payload.json\n");
    return 2;
  }
  let output: HookOutput;
  try {
    output = run(mode as Mode, readStdin(), { cwd: process.cwd() });
  } catch (error) {
    output = failClosed(mode as Mode, `internal error: ${error instanceof Error ? error.name : "unknown"}`);
  }
  if (output.stdout) writeFileSync(1, output.stdout);
  if (output.stderr) writeFileSync(2, output.stderr);
  return output.exitCode;
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) process.exit(main());
