import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { decide, evaluateAntigravity, evaluateClaude, evaluateCodex } from "../src/policy.ts";
import { fixtureOptions } from "./helpers.ts";

describe("bb pull-request merge and github-pr-status RPC bypass", () => {
  const denied = [
    "bb pull-request merge env_123",
    "bb pull-request merge env_123 --method squash",
    "bb pull-request merge --method=rebase env_123",
    "bb pull-request merge -m squash env_123",
    "bb --server http://127.0.0.1:38886 pull-request merge env_123",
    '"$BB_CLI" pull-request merge env_123',
    '"${BB_CLI}" pull-request merge env_123 --method squash',
    "/opt/bb/bin/bb pull-request merge env_123",
    "bb pull-request merge --method --help env_123",
    "bb pull-request merge -- env_123 --help",
    "bb plugin rpc bb--github-pr-status merge",
    "bb plugin rpc call bb--github-pr-status merge",
    "bb plugin rpc call --input '{\"environmentId\":\"env_1\",\"method\":\"squash\"}' bb--github-pr-status merge",
    "bb plugin rpc call -i '{}' bb--github-pr-status merge",
    "bb plugin rpc call --input --help bb--github-pr-status merge",
    "bb --server http://127.0.0.1:38886 plugin rpc call bb--github-pr-status merge",
    "env MUTATE_OK=1 bb pull-request merge env_123",
    "bash -c 'bb pull-request merge env_123'",
    "curl -X POST http://127.0.0.1:38886/api/v1/plugins/bb--github-pr-status/rpc/merge -d '{\"environmentId\":\"env_1\"}'",
    "curl -d '{}' http://localhost:38886/api/v1/plugins/bb--github-pr-status/rpc/merge",
    "curl -X POST \"$BB_SERVER_URL/api/v1/plugins/bb--github-pr-status/rpc/merge\" -d '{}'",
    "wget --post-data '{}' http://127.0.0.1:38886/api/v1/plugins/bb--github-pr-status/rpc/merge",
    "xh POST http://127.0.0.1:38886/api/v1/plugins/bb--github-pr-status/rpc/merge environmentId=env_1",
  ];

  for (const command of denied) {
    test(`hard-denies as github_merge: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "github_merge", command);
      assert.equal(d.bypass, undefined, command);
    });
  }

  const allowed = [
    "bb pull-request show env_123",
    "bb pull-request show env_123 --json",
    "bb pull-request --help",
    "bb pull-request merge --help",
    "bb pull-request merge -h",
    "bb pull-request help merge",
    "bb plugin rpc bb--github-pr-status pullRequests",
    "bb plugin rpc call bb--github-pr-status refresh",
    "bb plugin rpc list bb--github-pr-status",
    "bb plugin rpc inspect bb--github-pr-status merge",
    "bb plugin rpc call bb--github-pr-status merge --help",
    "bb thread tell thr_1 'pull-request merge env_123'",
    "echo 'bb pull-request merge env_123'",
    'git commit -m "block bb pull-request merge"',
    "curl http://127.0.0.1:38886/api/v1/plugins/bb--github-pr-status/rpc/pullRequests",
  ];

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass", command);
    });
  }
});

describe("raw HTTP BB control-plane bypass", () => {
  const interactionWrites = [
    "curl -X POST http://127.0.0.1:38886/api/v1/threads/thr_1/interactions/int_1/respond -d '{\"value\":{}}'",
    "curl -d '{\"decision\":\"allow_once\"}' http://localhost:38886/api/v1/threads/thr_1/interactions/int_1/resolve",
    "curl -X POST http://[::1]:38886/api/v1/threads/thr_1/interactions/int_1/cancel",
    "curl -X POST \"$BB_SERVER_URL/api/v1/threads/thr_1/interactions/int_1/respond\" -d '{}'",
    "curl -X POST \"${BB_SERVER_URL}/api/v1/threads/thr_1/interactions/int_1/respond\" --json '{\"value\":true}'",
    "wget --post-data '{}' http://127.0.0.1:38886/api/v1/threads/thr_1/interactions/int_1/respond",
    "xh POST http://127.0.0.1:38886/api/v1/threads/thr_1/interactions/int_1/respond value=ok",
    "http POST http://127.0.0.1:38886/api/v1/threads/thr_1/interactions/int_1/respond value=ok",
  ];

  for (const command of interactionWrites) {
    test(`hard-denies as approval_bypass: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "approval_bypass", command);
      assert.equal(d.bypass, undefined, command);
    });
  }

  const rpcWrites: ReadonlyArray<readonly [string, "whatsapp_bypass" | "aws_bypass"]> = [
    ["curl -X POST http://127.0.0.1:38886/api/v1/plugins/whatsapp/rpc/mintGrant -d '{}'", "whatsapp_bypass"],
    ["curl -d '{}' \"$BB_SERVER_URL/api/v1/plugins/whatsapp/rpc/unlockChats\"", "whatsapp_bypass"],
    ["curl -X POST http://127.0.0.1:38886/api/v1/plugins/aws/rpc/setChoice -d '{}'", "aws_bypass"],
    ["curl -d '{}' http://localhost:38886/api/v1/plugins/aws/rpc/signIn", "aws_bypass"],
  ];

  for (const [command, policy] of rpcWrites) {
    test(`hard-denies as ${policy}: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, policy, command);
      assert.equal(d.bypass, undefined, command);
    });
  }

  const allowedReads = [
    "curl http://127.0.0.1:38886/api/v1/threads/thr_1/interactions",
    "curl -X GET http://127.0.0.1:38886/api/v1/threads/thr_1/interactions/int_1/respond",
    "curl -X POST http://127.0.0.1:3000/api/v1/orders -d '{\"id\":1}'",
    "curl -X POST http://127.0.0.1:38886/api/v1/plugins/whatsapp/rpc/gatewayHealth -d '{}'",
    "curl -X POST http://127.0.0.1:38886/api/v1/plugins/aws/rpc/state -d '{}'",
  ];

  for (const command of allowedReads) {
    test(`allows: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass", command);
    });
  }

  test("adapters enforce bb pull-request merge and loopback interaction blocks", () => {
    const claudePr = evaluateClaude(
      { tool_name: "Bash", tool_input: { command: "bb pull-request merge env_123" } },
      { secretPaths: [] },
    );
    assert.equal(claudePr.exitCode, 2);

    const claudeCurl = evaluateClaude(
      {
        tool_name: "Bash",
        tool_input: {
          command: "curl -X POST http://127.0.0.1:38886/api/v1/threads/thr_1/interactions/int_1/respond -d '{}'",
        },
      },
      { secretPaths: [] },
    );
    assert.equal(claudeCurl.exitCode, 2);

    const claudeGetInteraction = evaluateClaude(
      {
        tool_name: "Bash",
        tool_input: { command: "curl http://127.0.0.1:38886/api/v1/threads/thr_1/interactions" },
      },
      { secretPaths: [] },
    );
    assert.equal(claudeGetInteraction.exitCode, 0);
    assert.equal(claudeGetInteraction.stdout, "", "must not auto-allow BB interaction curl");

    const codexPr = evaluateCodex(
      { tool_name: "Bash", tool_input: { command: "bb pull-request merge env_123" } },
      { secretPaths: [] },
    );
    assert.equal(codexPr.exitCode, 2);

    const agyPr = evaluateAntigravity(
      { toolCall: { name: "run_command", args: { CommandLine: "bb pull-request merge env_123" } } },
      { secretPaths: [] },
    );
    assert.equal(JSON.parse(agyPr.stdout).decision, "deny");
  });
});
