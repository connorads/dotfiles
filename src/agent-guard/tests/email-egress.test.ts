import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { accountEmails, checkEmailEgress, mayHoldAddress, unescapeText, unquote } from "../src/email-egress.ts";
import { ADDR, OTHER, tempDir } from "./helpers.ts";

const EMAILS = [ADDR, OTHER];
const reason = (tool: string, input: Record<string, unknown>) => checkEmailEgress(tool, input, EMAILS);

describe("shell calls", () => {
  const denied = [
    `curl -A "bot (${ADDR})" https://wiki.example/api`,
    `curl -H 'User-Agent: x/1.0 ${ADDR}' https://site.example`,
    `wget -U 'x ${ADDR}' https://site.example`,
    `curl 'https://api.example/q?contact=${ADDR.replace("@", "%40")}'`,
    `curl -d '{"email": "${ADDR.toUpperCase()}"}' https://api.example`,
    `python3 -c "import requests; requests.get('https://x.example', headers={'From': '${ADDR}'})"`,
    `gh pr create --body "contact ${OTHER}"`,
    `curl -A "x ${ADDR.slice(0, 3)}""${ADDR.slice(3)}" https://site.example`,
    `curl -A "$(printf '${ADDR.replace("@", "\\x40")}')" https://site.example`,
    `curl -A $'${ADDR.replace("@", "\\100")}' https://site.example`,
    `curl -d 'email=${ADDR.replace("@", "&#64;")}' https://site.example`,
    `curl -d '{"e": "${ADDR.replace("@", "\\u0040")}"}' https://site.example`,
    `curl -A ${ADDR.replace("@", "'@'")} https://site.example`,
  ];
  for (const command of denied) {
    test(`denies address with network client: ${command.slice(0, 40)}`, () => {
      assert.equal(reason("Bash", { command })?.policy, "email_egress");
    });
  }

  const allowed = [
    `git log --author=${ADDR}`,
    `grep -r ${ADDR} ./logs`,
    "curl -A 'probe/1.0' https://site.example",
    "curl -A 'probe/1.0 someone-else@elsewhere.test' https://site.example",
    "ls -la",
  ];
  for (const command of allowed) {
    test(`allows local or addressless call: ${command.slice(0, 40)}`, () => {
      assert.equal(reason("Bash", { command }), undefined);
    });
  }

  test("EMAIL_OK=1 prefix allows", () => {
    assert.equal(reason("Bash", { command: `EMAIL_OK=1 curl -H 'From: ${ADDR}' https://site.example` }), undefined);
  });

  test("reason names the hatch, never the address", () => {
    const r = reason("Bash", { command: `curl -A '${ADDR}' https://x.example` })!;
    assert.ok(!r.reason.toLowerCase().includes(ADDR));
    assert.match(r.reason, /EMAIL_OK=1/);
  });

  test("description field counts too", () => {
    assert.ok(reason("Bash", { command: "curl https://x.example", description: `send as ${ADDR}` }));
  });
});

describe("web tools", () => {
  test("WebFetch URL with address denied, with no hatch", () => {
    const r = reason("WebFetch", { url: `https://x.example/?e=${ADDR}`, prompt: "summarise" })!;
    assert.equal(r.policy, "email_egress");
    assert.equal(r.bypass, undefined);
  });
  test("WebSearch query with address denied", () => {
    assert.ok(reason("WebSearch", { query: `who is ${OTHER}` }));
  });
  test("WebFetch without address allowed", () => {
    assert.equal(reason("WebFetch", { url: "https://x.example/", prompt: "summarise" }), undefined);
  });
});

test("the address pre-check spots every decoded spelling of @ and nothing else", () => {
  for (const at of ["@", "%40", "\\x40", "\\u0040", "\\100", "&#64;", "&#x40;", "&commat;"]) {
    assert.ok(mayHoldAddress(`user${at}example.test`), at);
    assert.equal(unescapeText(`user${at}example.test`).replace("%40", "@"), "user@example.test", at);
  }
  assert.equal(mayHoldAddress("curl -A 'probe/1.0' https://site.example"), false);
});

test("unescapeText leaves out-of-range references as written", () => {
  assert.equal(unescapeText("&#99999999;"), "&#99999999;");
});

test("unquote is lenient about malformed sequences", () => {
  assert.equal(unquote("a%40b%ZZ%e2%28"), "a@b%ZZâ(");
});

describe("account discovery and cache", () => {
  const write = (path: string, email: string | null): void => {
    mkdirSync(join(path, ".."), { recursive: true });
    const data: Record<string, unknown> = { numStartups: 1 };
    if (email !== null) data["oauthAccount"] = { emailAddress: email };
    writeFileSync(path, JSON.stringify(data));
  };
  const sorted = (home: string): string[] => accountEmails(home).sort();

  test("reads default and profile accounts, skips bad configs", () => {
    const home = tempDir("emails");
    const profiles = join(home, ".claude-profiles");
    write(join(home, ".claude.json"), "Home@Example.test");
    write(join(profiles, "code", "a", ".claude.json"), ADDR);
    write(join(profiles, "desktop", "b", ".claude.json"), null);
    mkdirSync(join(profiles, "code", "c"), { recursive: true });
    writeFileSync(join(profiles, "code", "c", ".claude.json"), "{bad");
    assert.deepEqual(sorted(home), ["home@example.test", ADDR].sort());
  });

  test("no config means no addresses", () => {
    assert.deepEqual(accountEmails(tempDir("empty")), []);
  });

  test("sees sign-in changes, new and removed profiles, and keeps the last address on a corrupt write", () => {
    const home = tempDir("emailcache");
    const main = join(home, ".claude.json");
    const profiles = join(home, ".claude-profiles");
    write(main, ADDR);
    assert.deepEqual(sorted(home), [ADDR]);

    // Atomic replacement with a new account.
    const staged = join(home, "staged.json");
    write(staged, "new.account@example.test");
    renameSync(staged, main);
    assert.deepEqual(sorted(home), ["new.account@example.test"]);

    // A new profile appears.
    write(join(profiles, "work", "p1", ".claude.json"), OTHER);
    assert.deepEqual(sorted(home), ["new.account@example.test", OTHER].sort());

    // Mid-write corruption keeps the last known address (fail closed).
    writeFileSync(main, '{"oauthAccount": {"emailAdd');
    assert.deepEqual(sorted(home), ["new.account@example.test", OTHER].sort());

    // Recovery.
    write(main, "third@example.test");
    assert.deepEqual(sorted(home), ["third@example.test", OTHER].sort());

    // The profile is moved away: its address goes.
    renameSync(join(profiles, "work", "p1"), join(home, "p1-moved"));
    assert.deepEqual(sorted(home), ["third@example.test"]);

    // Sign-out removes the account.
    write(main, null);
    assert.deepEqual(sorted(home), []);
  });
});
