import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { decide, evaluateAntigravity, evaluateClaude } from "../src/policy.ts";
import { BB_WHATSAPP_RPC_REASON, checkWhatsapp } from "../src/whatsapp.ts";
import { fixtureOptions } from "./helpers.ts";

const DENIED_METHODS = [
  "unlockChats",
  "mintGrant",
  "revokeGrant",
  "openDraft",
  "saveDraft",
  "listDrafts",
  "openWhatsAppApp",
  "listAllGrants",
  "revokeGrantById",
] as const;

describe("whatsapp_bypass", () => {
  for (const method of DENIED_METHODS) {
    for (const command of [
      `bb plugin rpc whatsapp ${method}`,
      `bb plugin rpc call whatsapp ${method}`,
    ]) {
      test(`hard-denies: ${command}`, () => {
        const d = decide({ kind: "shell", command }, fixtureOptions());
        assert.equal(d.kind, "deny", command);
        assert.equal(d.policy, "whatsapp_bypass", command);
        assert.equal(d.bypass, undefined, command);
        assert.equal(d.reason, `This command ${BB_WHATSAPP_RPC_REASON}`, command);
      });
    }
  }

  const flagAndWrapperCases = [
    "bb plugin rpc call --input '{}' whatsapp unlockChats",
    "bb plugin rpc call --input='{}' whatsapp mintGrant",
    "bb plugin rpc call --input-file payload.json --json whatsapp saveDraft",
    "bb plugin rpc call --input-file=payload.json whatsapp openDraft",
    "bb plugin rpc call -i '{}' whatsapp listDrafts",
    "bb plugin rpc call -f payload.json whatsapp openWhatsAppApp",
    "bb --verbose plugin rpc whatsapp listAllGrants",
    "bb --server http://127.0.0.1:4321 plugin rpc call whatsapp revokeGrantById",
    '"$BB_CLI" plugin rpc whatsapp unlockChats',
    '"${BB_CLI}" plugin rpc call whatsapp mintGrant',
    "/opt/bb/bin/bb plugin rpc call whatsapp saveDraft",
    "bb plugin rpc call --input --help whatsapp unlockChats",
    "bb plugin rpc call --input-file --help whatsapp mintGrant",
    "bb plugin rpc call -i -h whatsapp saveDraft",
    "bb plugin rpc call -f --help whatsapp revokeGrantById",
    "bb plugin rpc call whatsapp unlockChats --input --help",
    "bb plugin rpc call -- whatsapp unlockChats",
    "bb plugin rpc call -- whatsapp unlockChats --help",
    "env FOO=1 bb plugin rpc call whatsapp openDraft",
    "echo ok && bb plugin rpc call whatsapp unlockChats",
    "bb plugin rpc call whatsapp gatewayHealth; bb plugin rpc call whatsapp mintGrant",
    "bash -c 'bb plugin rpc call whatsapp saveDraft'",
    "bash -lc 'bb plugin rpc whatsapp listAllGrants'",
    "eval 'bb plugin rpc whatsapp revokeGrantById'",
    'git commit -m "$(bb plugin rpc call whatsapp mintGrant)"',
  ];

  for (const command of flagAndWrapperCases) {
    test(`hard-denies with flags/wrappers: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "whatsapp_bypass", command);
      assert.equal(d.bypass, undefined, command);
    });
  }

  const allowed = [
    "bb plugin rpc whatsapp gatewayHealth",
    "bb plugin rpc call whatsapp gatewayHealth",
    "bb plugin rpc call --json whatsapp gatewayHealth",
    "bb plugin rpc whatsapp threadState",
    "bb plugin rpc call whatsapp threadState",
    "bb plugin rpc call --input '{}' whatsapp threadState",
    "bb plugin rpc list whatsapp",
    "bb plugin rpc inspect whatsapp",
    "bb plugin rpc inspect whatsapp unlockChats",
    "bb plugin rpc inspect whatsapp mintGrant",
    "bb plugin rpc help call whatsapp unlockChats",
    "bb plugin rpc --help",
    "bb plugin rpc -h",
    "bb plugin rpc call --help",
    "bb plugin rpc call -h",
    "bb plugin rpc call whatsapp unlockChats --help",
    "bb plugin rpc call whatsapp mintGrant -h",
    "bb plugin rpc whatsapp saveDraft --help",
    "bb --help plugin rpc whatsapp unlockChats",
    "bb plugin --help rpc call whatsapp revokeGrantById",
    "bb plugin rpc call --help whatsapp openWhatsAppApp",
    "bb thread tell thr_1 'plugin rpc whatsapp unlockChats'",
    "echo 'bb plugin rpc call whatsapp mintGrant'",
    'git commit -m "block bb plugin rpc call whatsapp unlockChats"',
    'dotfiles commit -m "guard bb plugin rpc whatsapp saveDraft"',
  ];

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass", command);
    });
  }

  test("direct checkWhatsapp handles denied, allowed, and empty argv", () => {
    const denied = checkWhatsapp(["bb", "plugin", "rpc", "call", "whatsapp", "unlockChats"]);
    assert.equal(denied?.kind, "deny");
    assert.equal(denied?.policy, "whatsapp_bypass");
    assert.equal(denied?.bypass, undefined);
    assert.equal(denied?.reason, `This command ${BB_WHATSAPP_RPC_REASON}`);

    assert.equal(checkWhatsapp(["bb", "plugin", "rpc", "call", "whatsapp", "gatewayHealth"]), undefined);
    assert.equal(checkWhatsapp(["bb", "plugin", "rpc", "call", "whatsapp", "threadState"]), undefined);
    assert.equal(checkWhatsapp(["bb", "plugin", "rpc", "call", "whatsapp", "unlockChats", "--help"]), undefined);
    assert.equal(checkWhatsapp(["echo", "bb", "plugin", "rpc", "whatsapp", "unlockChats"]), undefined);
    assert.equal(checkWhatsapp([]), undefined);
  });

  test("adapters enforce whatsapp_bypass", () => {
    const claudeOut = evaluateClaude(
      { tool_name: "Bash", tool_input: { command: "bb plugin rpc call whatsapp mintGrant" } },
      { secretPaths: [] },
    );
    assert.equal(claudeOut.exitCode, 2);
    assert.match(claudeOut.stderr, /BB WhatsApp plugin RPC/);

    const agyOut = evaluateAntigravity(
      { toolCall: { name: "run_command", args: { CommandLine: "bb plugin rpc call whatsapp unlockChats" } } },
      { secretPaths: [] },
    );
    assert.equal(JSON.parse(agyOut.stdout).decision, "deny");
  });
});
