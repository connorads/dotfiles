// BB workflow file-path policy (deny with bypass):
//
// `bb workflows validate --file` and `bb workflows run --file` reject paths
// outside the origin workspace (such as `$BB_THREAD_STORAGE` or `/tmp`).
// Set `BB_WORKFLOW_FILE_OK=1` to bypass deliberately.

import path from "node:path";

import { isBypassed } from "./secret-paths.ts";
import { BB_COMMANDS, commandName } from "./shell.ts";
import type { Deny } from "./policy.ts";

export const BB_WORKFLOW_FILE_BYPASS_VAR = "BB_WORKFLOW_FILE_OK";

const WORKFLOW_GROUPS: ReadonlySet<string> = new Set(["workflows", "workflow"]);
const WORKFLOW_VERBS: ReadonlySet<string> = new Set(["validate", "run"]);
const HELP_FLAGS: ReadonlySet<string> = new Set(["--help", "-h"]);
const BB_GLOBAL_VALUE_OPTS: ReadonlySet<string> = new Set(["--server", "--server-url", "--config", "--data-dir", "--host"]);

const ALWAYS_EXTERNAL_PATTERNS: readonly RegExp[] = [
  /^\$(?:\{)?BB_THREAD_STORAGE(?:\})?(?:\/|$)/,
  /^\$(?:\{)?TMPDIR(?:\})?(?:\/|$)/,
  /^\/(?:private\/)?tmp(?:\/|$)/,
  /^\/var\/tmp(?:\/|$)/,
  /(?:^|\/)\.bb\/thread-storage(?:\/|$)/,
];

function isExternalPath(rawPath: string, cwd: string | undefined): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  for (const pattern of ALWAYS_EXTERNAL_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  if (!cwd) return false;
  if (trimmed.startsWith("$") || trimmed.startsWith("~")) return false;
  const base = path.resolve(cwd);
  const resolved = path.resolve(base, trimmed);
  const rel = path.relative(base, resolved);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function extractWorkflowFileFlag(argv: readonly string[]): string | undefined {
  const positionals: string[] = [];
  let fileArg: string | undefined;
  let options = true;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (HELP_FLAGS.has(arg)) return undefined;
      if (arg === "--file" || arg === "-f") {
        fileArg = argv[i + 1];
        i += 1;
        continue;
      }
      if (arg.startsWith("--file=")) {
        fileArg = arg.slice("--file=".length);
        continue;
      }
      if (!arg.includes("=") && BB_GLOBAL_VALUE_OPTS.has(arg)) {
        i += 1;
        continue;
      }
      continue;
    }
    positionals.push(arg);
  }
  if (positionals.length < 2) return undefined;
  if (!WORKFLOW_GROUPS.has(positionals[0]!) || !WORKFLOW_VERBS.has(positionals[1]!)) return undefined;
  return fileArg;
}

export function checkBbWorkflowFile(
  argv: readonly string[],
  env: ReadonlyMap<string, string>,
  cwd?: string,
): Deny | undefined {
  if (!BB_COMMANDS.has(commandName(argv[0]))) return undefined;
  if (isBypassed(env, BB_WORKFLOW_FILE_BYPASS_VAR)) return undefined;
  const filePath = extractWorkflowFileFlag(argv);
  if (filePath === undefined) return undefined;
  if (!isExternalPath(filePath, cwd)) return undefined;
  return {
    kind: "deny",
    policy: "bb_workflow_file",
    bypass: BB_WORKFLOW_FILE_BYPASS_VAR,
    reason:
      `BB workflow \`--file\` requires a path inside the origin workspace (got \`${filePath}\`). `
      + "Pass external scripts (such as `$BB_THREAD_STORAGE` or `/tmp`) inline via `--script` instead. "
      + `Prefix \`${BB_WORKFLOW_FILE_BYPASS_VAR}=1\` to bypass deliberately.`,
  };
}
