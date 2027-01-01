import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { checkDebugger, DEBUGGER_BYPASS_VAR } from "../src/debugger.ts";
import { decide } from "../src/policy.ts";
import { parseCommand } from "../src/shell.ts";
import { fixtureOptions } from "./helpers.ts";

function check(command: string): ReturnType<typeof checkDebugger> {
  const segment = parseCommand(command).segments[0]!;
  return checkDebugger(segment.argv, segment.env);
}

describe("debugger_attach", () => {
  const gated = [
    "lldb",
    "lldb ./app",
    "lldb -p 123",
    "lldb --batch -o run -k 'bt 14' -k quit ./app -- -k Suite",
    "lldb ./app -- --help",
    "lldb -o run ./app -- --version",
    "/usr/bin/lldb ./app",
    "timeout 30 lldb --batch -o run ./app",
    "rust-lldb target/debug/app",
    "debugserver localhost:1234 ./app",
    "xcrun lldb ./app",
    "/usr/bin/xcrun lldb ./app",
    "xcrun --sdk macosx lldb ./app",
    "xcrun -sdk macosx --toolchain default -r lldb ./app",
    "xcrun --run lldb ./app",
  ];

  for (const command of gated) {
    test(`blocks: ${command}`, () => {
      const d = check(command);
      assert.equal(d?.kind, "deny");
      assert.equal(d?.policy, "debugger_attach");
      assert.equal(d?.bypass, DEBUGGER_BYPASS_VAR);
      assert.match(d!.reason, /DiagnosticReports/);
      assert.match(d!.reason, /atos/);
      assert.match(d!.reason, /DEBUGGER_OK=1/);
    });

    test(`allows with the prefix: ${command}`, () => {
      assert.equal(check(`DEBUGGER_OK=1 ${command}`), undefined);
    });
  }

  const allowed = [
    "lldb --help",
    "lldb -h",
    "lldb --version",
    "lldb -v",
    "lldb -P",
    "xcrun --find lldb",
    "xcrun -f lldb",
    "xcrun --sdk macosx --find lldb",
    "xcrun atos -o ./app 0x1000",
    "xcrun --show-sdk-path",
    "atos -o ./app -l 0x1000 0x1234",
    "nm ./app",
    "which lldb",
    "man lldb",
    "pgrep -fl lldb",
    "brew info lldb",
    "echo 'lldb ./app'",
  ];

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      assert.equal(check(command), undefined);
    });
  }

  test("catches a debugger in a backgrounded, piped or nested command", () => {
    const opts = fixtureOptions();
    for (const command of [
      "cat > p.swift <<'E'\nprint(1)\nE\n(lldb --batch -o run -k \"bt 14\" -k quit .build/release/app -- -k Suite 2>&1 | tail -22) &\nwait",
      "bash -c 'lldb --batch -o run ./app'",
      "make && xcrun lldb ./app",
    ]) {
      const d = decide({ kind: "shell", command }, opts);
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "debugger_attach", command);
    }
  });

  test("ignores a commit message that names the debugger", () => {
    const command = "git commit -m 'block lldb ./app'";
    assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass");
  });
});
