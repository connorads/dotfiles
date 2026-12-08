import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { checkCua, CUA_BYPASS_VAR } from "../src/cua.ts";
import { decide, evaluateAntigravity } from "../src/policy.ts";
import { parseCommand } from "../src/shell.ts";
import { fixtureOptions } from "./helpers.ts";

function cua(command: string): ReturnType<typeof checkCua> {
  const segment = parseCommand(command).segments[0]!;
  return checkCua(segment.argv, segment.env);
}

describe("cua_automation", () => {
  const gated = [
    "cua-driver call launch_app '{\"bundle_id\":\"net.whatsapp.WhatsApp\"}'",
    "cua-driver call --text launch_app '{\"app_name\":\"WhatsApp\"}'",
    "cua-driver call --socket /tmp/cua.sock click '{\"pid\":1,\"x\":10,\"y\":20}'",
    "cua-driver call --socket=/tmp/cua.sock type_text '{\"text\":\"hi\"}'",
    "cua-driver call --screenshot-out-file /tmp/s.png get_window_state '{\"pid\":1}'",
    "cua-driver call --screenshot-out-file=/tmp/s.png screenshot '{}'",
    "/opt/homebrew/bin/cua-driver call list_windows '{}'",
    "cua-driver test --json",
    "cua-driver permissions grant",
    "cua-driver permissions vnc shot /tmp/out.png",
    "cua-driver mcp",
    "cua-driver serve",
    "cua-driver revoke",
    "cua-driver call click '{}' -v",
    "cua-driver future-action",
  ];

  for (const command of gated) {
    test(`blocks unprompted GUI command: ${command}`, () => {
      const d = cua(command);
      assert.equal(d?.kind, "deny", command);
      assert.equal(d?.policy, "cua_automation", command);
      assert.equal(d?.bypass, CUA_BYPASS_VAR, command);
      assert.match(d!.reason, /explicitly asked/i);
      assert.match(d!.reason, /secret path/i);
      assert.match(d!.reason, /CUA_OK=1/);
    });

    test(`allows explicitly prefixed command: ${command}`, () => {
      const d = cua(`CUA_OK=1 ${command}`);
      assert.equal(d, undefined, command);
    });
  }

  test("hard-denies cua-driver stop even with CUA_OK=1", () => {
    for (const command of ["cua-driver stop", "CUA_OK=1 cua-driver stop", "/opt/homebrew/bin/cua-driver stop"]) {
      const d = cua(command);
      assert.equal(d?.kind, "deny", command);
      assert.equal(d?.policy, "cua_automation", command);
      assert.equal(d?.bypass, undefined, command);
      assert.match(d!.reason, /shared daemon/i);
    }
  });

  const allowed = [
    "cua-driver",
    "cua-driver --help",
    "cua-driver -h",
    "cua-driver --version",
    "cua-driver -v",
    "cua-driver help",
    "cua-driver call --help",
    "cua-driver stop --help",
    "cua-driver list-tools",
    "cua-driver describe click",
    "cua-driver status",
    "cua-driver doctor --json",
    "cua-driver diagnose",
    "cua-driver manifest --pretty",
    "cua-driver check-update --json",
    "cua-driver sessions",
    "cua-driver config",
    "cua-driver permissions status --json",
    "cua-driver history status",
    "cua-driver channel status",
    "cua-driver skills status",
    "cua-driver skills path",
    "cua-driver kwin-capture status",
    "cua-driver autostart status",
    "cua-driver call --text get_guide '{\"topic\":\"overview\"}'",
    "cua-driver call get_guide '{\"topic\":\"overview\"}'",
    "cua-driver call --socket /tmp/cua.sock --text get_guide '{}'",
    "cua-driver call end_session '{\"session\":\"wa-read\"}'",
    "cua-driver call --text end_session '{}'",
    "echo 'cua-driver call launch_app'",
  ];

  for (const command of allowed) {
    test(`allows read-only, help, or session-cleanup command: ${command}`, () => {
      assert.equal(cua(command), undefined, command);
    });
  }

  test("catches chained and nested cua-driver calls via decide()", () => {
    const opts = fixtureOptions();
    for (const command of [
      "echo ok && cua-driver call list_windows '{}'",
      "bash -c 'cua-driver call click \"{}\"'",
    ]) {
      const d = decide({ kind: "shell", command }, opts);
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "cua_automation", command);
    }
    assert.equal(decide({ kind: "shell", command: "git commit -m 'gate cua-driver call'" }, opts).kind, "pass");
  });

  test("antigravity adapter denies without CUA_OK=1 and allows with CUA_OK=1", () => {
    const denyOut = evaluateAntigravity(
      { toolCall: { name: "run_command", args: { CommandLine: "cua-driver call launch_app '{}'" } } },
      { secretPaths: [] },
    );
    assert.equal(JSON.parse(denyOut.stdout).decision, "deny");

    const allowOut = evaluateAntigravity(
      { toolCall: { name: "run_command", args: { CommandLine: "CUA_OK=1 cua-driver call launch_app '{}'" } } },
      { secretPaths: [] },
    );
    assert.equal(JSON.parse(allowOut.stdout).decision, "allow");
  });
});
