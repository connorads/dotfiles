// Live debugger policy (`debugger_attach`).
//
// With macOS developer mode off, a debugger that launches or attaches to a
// process raises a Touch ID prompt on the user's screen. An agent cannot see
// that prompt: its command hangs, and the prompt outlives the killed command.
// Crash reports and static tools give the same backtrace without a prompt.

import { isBypassed } from "./secret-paths.ts";
import { commandName } from "./shell.ts";
import type { Deny } from "./policy.ts";

export const DEBUGGER_BYPASS_VAR = "DEBUGGER_OK";

const DEBUGGERS: ReadonlySet<string> = new Set(["lldb", "rust-lldb", "debugserver"]);
const INFO_FLAGS: ReadonlySet<string> = new Set(["--help", "-h", "--version", "-v", "--python-path", "-P"]);

const XCRUN_VALUE_OPTS: ReadonlySet<string> = new Set(["--sdk", "-sdk", "--toolchain", "-toolchain"]);
const XCRUN_FIND_OPTS: ReadonlySet<string> = new Set(["--find", "-find", "-f"]);

export const DEBUGGER_REASON =
  "This command runs a live debugger, which raises a macOS Touch ID prompt on the user's screen and hangs until they "
  + "answer it. For a crash backtrace, read the newest `.ips` report for the program in "
  + "`~/Library/Logs/DiagnosticReports` (run the program once without the debugger if there is none), and use `atos` "
  + `or \`nm\` to resolve addresses. Re-run with a \`${DEBUGGER_BYPASS_VAR}=1\` prefix only when the user agreed in `
  + "this conversation to approve the prompt.";

/** The command `xcrun` executes, or nothing when it only looks a tool up. */
function xcrunCommand(args: readonly string[]): readonly string[] {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (XCRUN_FIND_OPTS.has(arg)) return [];
    if (XCRUN_VALUE_OPTS.has(arg)) i += 1;
    else if (!arg.startsWith("-")) return args.slice(i);
  }
  return [];
}

export function checkDebugger(argv: readonly string[], env: ReadonlyMap<string, string>): Deny | undefined {
  const command = commandName(argv[0]) === "xcrun" ? xcrunCommand(argv.slice(1)) : argv;
  if (!DEBUGGERS.has(commandName(command[0]))) return undefined;
  if (command.length === 2 && INFO_FLAGS.has(command[1]!)) return undefined;
  if (isBypassed(env, DEBUGGER_BYPASS_VAR)) return undefined;
  return { kind: "deny", policy: "debugger_attach", reason: DEBUGGER_REASON, bypass: DEBUGGER_BYPASS_VAR };
}
