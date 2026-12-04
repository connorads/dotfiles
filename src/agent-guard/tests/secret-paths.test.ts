import assert from "node:assert/strict";
import { renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { decide } from "../src/policy.ts";
import {
  buildSecretIndex,
  candidatePaths,
  currentSecretIndex,
  FALLBACK_SECRET_PATHS,
  matchSecret,
  scanRawSecrets,
} from "../src/secret-paths.ts";
import { FIXTURE_HOME, tempDir } from "./helpers.ts";

const index = buildSecretIndex(FALLBACK_SECRET_PATHS);
const ctx = { index, own: [], home: FIXTURE_HOME };

describe("matchSecret", () => {
  test("names the matching entry", () => {
    assert.equal(matchSecret("~/.ssh/id_rsa", ctx), "~/.ssh");
    assert.equal(matchSecret(`${FIXTURE_HOME}/.config/gh/hosts.yml`, ctx), "~/.config/gh");
    assert.equal(matchSecret("~/.granted/config", ctx), "~/.granted");
  });

  test("component-wise, not prefix-wise", () => {
    assert.equal(matchSecret("~/.ssherfoo", ctx), undefined);
    assert.equal(matchSecret("~/.config/ghost", ctx), undefined);
    assert.equal(matchSecret("~/.granted-notes/readme", ctx), undefined);
  });

  test("gemini guards credentials while keeping hooks, skills and artifacts readable", () => {
    assert.equal(matchSecret("~/.gemini/config/hooks.json", ctx), undefined);
    assert.equal(matchSecret("~/.gemini/antigravity-cli/builtin/skills/example/SKILL.md", ctx), undefined);
    assert.equal(matchSecret("~/.gemini/antigravity-cli/brain/conv/plan.md", ctx), undefined);
    assert.equal(matchSecret("~/.gemini/.env", ctx), "~/.gemini/.env");
    assert.equal(matchSecret("~/.gemini/oauth_creds.json", ctx), "~/.gemini/oauth_creds.json");
    assert.equal(matchSecret("~/.gemini/antigravity-cli/.env", ctx), "~/.gemini/antigravity-cli/.env");
    assert.equal(matchSecret("~/.gemini/antigravity-cli/mcp/mcp_oauth_tokens.json", ctx), "~/.gemini/antigravity-cli/mcp");
    assert.equal(matchSecret("~/.gemini/antigravity-cli/daemon/ipc.sock", ctx), "~/.gemini/antigravity-cli/daemon");
    assert.equal(matchSecret("~/.gemini/antigravity/state", ctx), "~/.gemini/antigravity");
    assert.equal(matchSecret("~/.local/share/agy-profiles/secondary/home/.gemini/antigravity-cli/.env", ctx), "~/.local/share/agy-profiles");
  });

  test("home and its ancestors are not secrets", () => {
    assert.equal(matchSecret("~", ctx), undefined);
    assert.equal(matchSecret("/home", ctx), undefined);
  });

  test("own paths are exempt, other agents' are not", () => {
    const codex = { ...ctx, own: [".codex/auth.json"] };
    assert.equal(matchSecret("~/.codex/auth.json", codex), undefined);
    assert.equal(matchSecret("~/.pi/agent/auth.json", codex), "~/.pi/agent/auth.json");
  });

  test("bare relative paths resolve against home and cwd", () => {
    assert.deepEqual(candidatePaths("gh/hosts.yml", FIXTURE_HOME, `${FIXTURE_HOME}/.config`), [
      ["home", "fixture", "gh", "hosts.yml"],
      ["home", "fixture", ".config", "gh", "hosts.yml"],
    ]);
    assert.equal(matchSecret("gh/hosts.yml", { ...ctx, cwd: `${FIXTURE_HOME}/.config` }), "~/.config/gh");
    assert.equal(matchSecret("gh/hosts.yml", ctx), undefined);
  });

  test("absolute entries outside home match too", () => {
    const abs = { ...ctx, index: buildSecretIndex(["/etc/synthetic-secret"]) };
    assert.equal(matchSecret("/etc/synthetic-secret/key", abs), "/etc/synthetic-secret");
  });

  test("raw scan finds spellings inside an open quote, with or without an env prefix", () => {
    assert.equal(scanRawSecrets("echo 'x ~/.aws/credentials", ctx)?.policy, "secret_path");
    assert.equal(scanRawSecrets(`echo '${FIXTURE_HOME}/.netrc`, ctx)?.policy, "secret_path");
    assert.equal(scanRawSecrets("SECRETS_OK=1 echo '~/.aws/credentials", ctx)?.kind, "ask");
    assert.equal(scanRawSecrets("echo 'nothing here", ctx), undefined);
  });

  test("shell access asks a human at tier 3; a file tool denies", () => {
    const shell = decide({ kind: "shell", command: "cat ~/.ssh/id_rsa" }, { home: FIXTURE_HOME, secretPaths: FALLBACK_SECRET_PATHS });
    assert.ok(shell.kind === "ask" && shell.tier === 3 && shell.reason.includes("~/.ssh"));
    assert.match(shell.reason, /no env prefix bypasses it/);
    const tool = decide({ kind: "path", path: "~/.ssh/id_rsa" }, { home: FIXTURE_HOME, secretPaths: FALLBACK_SECRET_PATHS });
    assert.ok(tool.kind === "deny" && tool.bypass === undefined);
  });
});

describe("live srt config loading", () => {
  let dir: string;
  let config: string;
  const previous = process.env["AGENT_GUARD_SRT_CONFIG"];
  const home = "/home/cachetest";
  const verdict = (path: string): string => decide({ kind: "path", path }, { home }).kind;

  before(() => {
    dir = tempDir("srt");
    config = join(dir, "base.json");
    process.env["AGENT_GUARD_SRT_CONFIG"] = config;
  });

  after(() => {
    if (previous === undefined) delete process.env["AGENT_GUARD_SRT_CONFIG"];
    else process.env["AGENT_GUARD_SRT_CONFIG"] = previous;
  });

  const write = (denyRead: unknown): void => {
    writeFileSync(config, JSON.stringify({ filesystem: { denyRead } }));
  };

  test("missing config fails closed to the fallback list", () => {
    assert.equal(currentSecretIndex().source, "fallback");
    assert.equal(verdict("~/.ssh/id"), "deny");
  });

  test("reads the config and picks up edits without a restart", () => {
    write(["~/.synthetic-one"]);
    assert.equal(currentSecretIndex().source, "config");
    assert.equal(verdict("~/.synthetic-one/key"), "deny");
    assert.equal(verdict("~/.ssh/id"), "pass");

    write(["~/.synthetic-two", "~/.ssh"]);
    assert.equal(verdict("~/.synthetic-one/key"), "pass");
    assert.equal(verdict("~/.synthetic-two/key"), "deny");
    assert.equal(verdict("~/.ssh/id"), "deny");
  });

  test("same-size rewrite is seen through mtime", () => {
    write(["~/.synthetic-aaa"]);
    assert.equal(verdict("~/.synthetic-aaa"), "deny");
    write(["~/.synthetic-bbb"]);
    const future = new Date(Date.now() + 5_000);
    utimesSync(config, future, future);
    assert.equal(verdict("~/.synthetic-aaa"), "pass");
    assert.equal(verdict("~/.synthetic-bbb"), "deny");
  });

  test("atomic replacement is seen through the inode", () => {
    const staged = join(dir, "staged.json");
    writeFileSync(staged, JSON.stringify({ filesystem: { denyRead: ["~/.synthetic-ccc"] } }));
    renameSync(staged, config);
    assert.equal(verdict("~/.synthetic-ccc"), "deny");
    assert.equal(verdict("~/.synthetic-bbb"), "pass");
  });

  for (const [label, body] of [
    ["corrupt JSON", "{not json"],
    ["empty denyRead", JSON.stringify({ filesystem: { denyRead: [] } })],
    ["missing filesystem", JSON.stringify({ network: {} })],
    ["non-string entries", JSON.stringify({ filesystem: { denyRead: [1, null, ""] } })],
    ["empty normalised entries", JSON.stringify({ filesystem: { denyRead: [".", "~", "/"] } })],
  ] as const) {
    test(`${label} fails closed to the fallback list`, () => {
      writeFileSync(config, body);
      assert.equal(currentSecretIndex().source, "fallback");
      assert.equal(verdict("~/.ssh/id"), "deny");
      assert.equal(verdict("~/.synthetic-ccc"), "pass");
    });
  }

  test("recovers when the config is fixed", () => {
    write(["~/.synthetic-ddd"]);
    assert.equal(currentSecretIndex().source, "config");
    assert.equal(verdict("~/.synthetic-ddd"), "deny");
  });
});
