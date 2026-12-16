/**
 * Typed request/response for the confined file-tool worker. One request in
 * on stdin, one response out on stdout, both bounded JSON.
 */

import type { FileIdentity } from "./safe-file.ts";

export const FILE_TOOL_NAMES = ["read", "write", "edit", "grep", "find", "ls"] as const;
export type FileToolName = (typeof FILE_TOOL_NAMES)[number];

export function isFileToolName(value: string): value is FileToolName {
  return (FILE_TOOL_NAMES as readonly string[]).includes(value);
}

export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface FileWorkerRequest {
  readonly version: 1;
  readonly tool: FileToolName;
  readonly cwd: string;
  readonly params: Record<string, unknown>;
  readonly piPackageDir: string;
  readonly piVersion: string;
  readonly scratchDir: string;
  /** Canonical file the call may mutate (write/edit only). */
  readonly mutationTarget: string | null;
  /** Identity the host saw for the target: null means it was absent. */
  readonly expectedIdentity: FileIdentity | null;
  /** Canonical search root the host gated (grep/find/ls). */
  readonly searchRoot: string | null;
  readonly readPolicy: { readonly denyRead: readonly string[]; readonly allowRead: readonly string[] };
  readonly autoResizeImages: boolean;
}

export interface WorkerToolResult {
  readonly content: readonly unknown[];
  readonly details?: unknown;
}

export type FileWorkerResponse =
  | { readonly ok: true; readonly result: WorkerToolResult }
  | { readonly ok: false; readonly error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseWorkerResponse(raw: string): FileWorkerResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: "file worker returned malformed output" };
  }
  if (!isRecord(parsed)) return { ok: false, error: "file worker returned a non-object" };
  if (parsed["ok"] === false && typeof parsed["error"] === "string") return { ok: false, error: parsed["error"] };
  const result = parsed["result"];
  if (parsed["ok"] === true && isRecord(result) && Array.isArray(result["content"])) {
    return { ok: true, result: { content: result["content"], ...(result["details"] !== undefined ? { details: result["details"] } : {}) } };
  }
  return { ok: false, error: "file worker returned an unexpected shape" };
}
