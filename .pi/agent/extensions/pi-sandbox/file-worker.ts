/**
 * Confined host file-tool worker. Runs inside `/usr/bin/sandbox-exec` with a
 * per-call profile, so the kernel enforces denyRead, denyWrite and mandatory
 * protections on every open made by Pi's own tool code, rg and fd.
 *
 * Reads one FileWorkerRequest from stdin and writes one FileWorkerResponse
 * to stdout. Never returns raw subprocess diagnostics on a denial.
 */

import { access, mkdir, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { canonicalizeTarget, isReadDeniedBy, type ReadRules } from "./file-gate.ts";
import { isFileToolName, MAX_REQUEST_BYTES, type FileWorkerRequest, type FileWorkerResponse, type WorkerToolResult } from "./file-worker-protocol.ts";
import { probeNoFollowAny, SafeMutationFile, type MutationExpectation } from "./safe-file.ts";

interface WorkerToolDefinition {
  execute(id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: { cwd: string }): Promise<WorkerToolResult>;
}
type ToolFactory = (cwd: string, options?: Record<string, unknown>) => WorkerToolDefinition;

const FACTORY_EXPORTS: Record<FileWorkerRequest["tool"], string> = {
  read: "createReadToolDefinition",
  write: "createWriteToolDefinition",
  edit: "createEditToolDefinition",
  grep: "createGrepToolDefinition",
  find: "createFindToolDefinition",
  ls: "createLsToolDefinition",
};

const KERNEL_DENIAL = /permission denied|operation not permitted|\bEPERM\b|\bEACCES\b/i;
const DENIAL_MESSAGE = "Blocked by the OS sandbox: the kernel denied access under the sandbox policy.";

class WorkerRefusal extends Error {}

async function importPi(request: FileWorkerRequest, relative: string): Promise<Record<string, unknown>> {
  const url = pathToFileURL(path.join(request.piPackageDir, "dist", relative)).href;
  return (await import(url)) as Record<string, unknown>;
}

async function readStdin(limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > limit) throw new WorkerRefusal("request too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function parseRequest(raw: string): FileWorkerRequest {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || parsed["version"] !== 1) throw new WorkerRefusal("unsupported request version");
  const tool = parsed["tool"];
  if (typeof tool !== "string" || !isFileToolName(tool)) throw new WorkerRefusal("unknown tool");
  for (const key of ["cwd", "piPackageDir", "piVersion", "scratchDir"] as const) {
    if (typeof parsed[key] !== "string") throw new WorkerRefusal(`missing ${key}`);
  }
  const policy = parsed["readPolicy"];
  if (!isRecord(policy) || !isStringArray(policy["denyRead"]) || !isStringArray(policy["allowRead"])) {
    throw new WorkerRefusal("missing read policy");
  }
  if (!isRecord(parsed["params"])) throw new WorkerRefusal("missing params");
  // SAFETY: every field the worker reads was checked above; the host is the only writer.
  return parsed as unknown as FileWorkerRequest;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Same resolution as the host gate: follows every symlink, including dangling ones. */
function canonicalFile(p: string): string {
  const resolved = canonicalizeTarget(p);
  if (!resolved.ok) throw new WorkerRefusal(`ambiguous path resolution (${resolved.reason})`);
  return resolved.path;
}

function expectationOf(request: FileWorkerRequest): MutationExpectation {
  return request.expectedIdentity ? { kind: "existing", identity: request.expectedIdentity } : { kind: "absent" };
}

/** Opens the approved target once per call and reuses the handle for every read and write. */
class MutationSession {
  #file: SafeMutationFile | null = null;
  readonly #request: FileWorkerRequest;

  constructor(request: FileWorkerRequest) {
    this.#request = request;
  }

  async file(p: string): Promise<SafeMutationFile> {
    const target = this.#request.mutationTarget;
    if (!target) throw new WorkerRefusal("no mutation was approved for this call");
    if (canonicalFile(p) !== target) throw new WorkerRefusal(`${p} is not the approved target ${target}`);
    if (this.#request.tool === "edit" && !this.#request.expectedIdentity) throw new WorkerRefusal(`File not found: ${p}`);
    this.#file ??= await SafeMutationFile.open(target, expectationOf(this.#request));
    return this.#file;
  }

  async close(): Promise<void> {
    await this.#file?.close();
    this.#file = null;
  }
}

function mutationOptions(request: FileWorkerRequest, session: MutationSession): Record<string, unknown> {
  if (request.tool === "write") {
    return {
      operations: {
        mkdir: async (dir: string) => {
          await mkdir(dir, { recursive: true });
        },
        writeFile: async (p: string, content: string) => (await session.file(p)).replace(content),
      },
    };
  }
  return {
    operations: {
      access: async (p: string) => {
        await session.file(p);
      },
      readFile: async (p: string) => (await session.file(p)).read(),
      writeFile: async (p: string, content: string) => (await session.file(p)).replace(content),
    },
  };
}

function lsOptions(rules: ReadRules): Record<string, unknown> {
  return {
    operations: {
      exists,
      stat: (p: string) => stat(p),
      readdir: async (dir: string) => {
        // Rules name canonical paths: check entries under the real directory too, not only a symlink alias.
        const real = await realpath(dir);
        return (await readdir(dir)).filter((name) => !isReadDeniedBy(path.join(dir, name), rules) && !isReadDeniedBy(path.join(real, name), rules));
      },
    },
  };
}

async function checkSearchRoot(request: FileWorkerRequest): Promise<void> {
  if (!request.searchRoot) throw new WorkerRefusal("missing search root");
  const pathUtils = await importPi(request, "core/tools/path-utils.js");
  const resolveToCwd = pathUtils["resolveToCwd"];
  if (typeof resolveToCwd !== "function") throw new WorkerRefusal("Pi path-utils contract changed");
  const raw = request.params["path"];
  const lexical = String(resolveToCwd(typeof raw === "string" && raw.length > 0 ? raw : ".", request.cwd));
  let canonical: string;
  try {
    canonical = await realpath(lexical);
  } catch {
    return; // Missing roots are reported by Pi itself.
  }
  if (canonical !== request.searchRoot) throw new WorkerRefusal("search root changed after it was checked");
}

function resultText(result: WorkerToolResult): string {
  return result.content
    .map((block) => (isRecord(block) && block["type"] === "text" && typeof block["text"] === "string" ? block["text"] : ""))
    .join("\n");
}

function checkFindResults(request: FileWorkerRequest, result: WorkerToolResult): void {
  const root = request.searchRoot ?? request.cwd;
  const listing = resultText(result).split("\n\n[")[0] ?? "";
  for (const line of listing.split("\n")) {
    if (line.length === 0 || line === "No files found matching pattern") continue;
    if (isReadDeniedBy(path.resolve(root, line), request.readPolicy)) {
      throw new WorkerRefusal("find results include a denyRead path; narrow the search");
    }
  }
}

function toolOptions(request: FileWorkerRequest, session: MutationSession): Record<string, unknown> {
  switch (request.tool) {
    case "write":
    case "edit":
      return mutationOptions(request, session);
    case "ls":
      return lsOptions(request.readPolicy);
    case "read":
      return { autoResizeImages: request.autoResizeImages };
    case "grep":
    case "find":
      return {};
  }
}

async function run(request: FileWorkerRequest): Promise<WorkerToolResult> {
  const config = await importPi(request, "config.js");
  if (config["VERSION"] !== request.piVersion) throw new WorkerRefusal(`Pi version mismatch (${String(config["VERSION"])})`);
  if ((request.tool === "write" || request.tool === "edit") && !(await probeNoFollowAny(request.scratchDir))) {
    throw new WorkerRefusal("O_NOFOLLOW_ANY is unavailable; refusing to mutate files");
  }
  if (request.tool === "grep" || request.tool === "find" || request.tool === "ls") await checkSearchRoot(request);

  const mod = await importPi(request, `core/tools/${request.tool}.js`);
  const factory = mod[FACTORY_EXPORTS[request.tool]];
  if (typeof factory !== "function") throw new WorkerRefusal(`Pi ${request.tool} tool contract changed`);
  const session = new MutationSession(request);
  try {
    const definition = (factory as ToolFactory)(request.cwd, toolOptions(request, session));
    const result = await definition.execute("pi-sandbox-worker", request.params, undefined, undefined, { cwd: request.cwd });
    if (request.tool === "find") checkFindResults(request, result);
    // rg exits 2 on a kernel-denied file, so Pi rejects and describeFailure replaces the raw stderr.
    return { content: result.content, ...(result.details !== undefined ? { details: result.details } : {}) };
  } finally {
    await session.close();
  }
}

function describeFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof WorkerRefusal) return message;
  if (KERNEL_DENIAL.test(message)) return DENIAL_MESSAGE;
  return message.slice(0, 2_000);
}

async function main(): Promise<void> {
  let response: FileWorkerResponse;
  try {
    const request = parseRequest(await readStdin(MAX_REQUEST_BYTES));
    response = { ok: true, result: await run(request) };
  } catch (err) {
    response = { ok: false, error: describeFailure(err) };
  }
  await new Promise<void>((resolve) => process.stdout.write(JSON.stringify(response), () => resolve()));
}

await main();
