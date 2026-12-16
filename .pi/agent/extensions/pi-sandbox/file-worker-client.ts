import { spawn } from "node:child_process";

import { MAX_RESPONSE_BYTES, parseWorkerResponse, type FileWorkerRequest, type FileWorkerResponse } from "./file-worker-protocol.ts";
import { profileParamArgs, type CompiledProfile } from "./seatbelt-profile.ts";

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const DEFAULT_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 2_000;

export interface RunFileWorkerInput {
  readonly request: FileWorkerRequest;
  readonly profile: CompiledProfile;
  readonly nodePath: string;
  readonly workerPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * Runs one confined worker process and returns its typed response.
 * sandbox-exec is spawned directly (no shell) in its own process group, which
 * is killed and reaped on abort, timeout or oversized output before returning.
 * Every protocol, profile or launch failure becomes `{ ok: false }`.
 */
export function runFileWorker(input: RunFileWorkerInput): Promise<FileWorkerResponse> {
  return new Promise((resolve) => {
    if (input.signal?.aborted) {
      resolve({ ok: false, error: "Operation aborted" });
      return;
    }
    const child = spawn(
      SANDBOX_EXEC,
      ["-p", input.profile.profile, ...profileParamArgs(input.profile.params), input.nodePath, input.workerPath],
      { shell: false, detached: true, env: input.env, cwd: input.request.scratchDir, stdio: ["pipe", "pipe", "ignore"] },
    );

    const chunks: Buffer[] = [];
    let size = 0;
    let failure: string | null = null;
    let settled = false;

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    const stop = (reason: string) => {
      failure ??= reason;
      killGroup("SIGTERM");
      setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
    };

    const timer = setTimeout(() => stop("file worker timed out"), input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const onAbort = () => stop("Operation aborted");
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (response: FileWorkerResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(response);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        stop("file worker output exceeded the size limit");
        return;
      }
      chunks.push(chunk);
    });
    child.on("error", (err) => {
      failure ??= `could not launch file worker: ${err.message}`;
      finish({ ok: false, error: failure });
    });
    child.on("close", (code) => {
      // Reap anything the worker left behind (rg/fd) before releasing locks.
      killGroup("SIGKILL");
      if (failure) {
        finish({ ok: false, error: failure });
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.length === 0) {
        finish({ ok: false, error: `file worker exited with code ${code ?? "null"} and no response` });
        return;
      }
      finish(parseWorkerResponse(raw));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(JSON.stringify(input.request));
  });
}
