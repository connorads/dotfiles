import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { decide } from "../src/policy.ts";
import { FALLBACK_SECRET_PATHS, parseSrtDenyRead } from "../src/secret-paths.ts";
import { fixtureOptions, loadCases } from "./helpers.ts";

const cases = loadCases();

describe("shared fixture corpus", () => {
  test("names are unique", () => {
    const names = cases.map((c) => c.name);
    assert.equal(new Set(names).size, names.length);
  });

  for (const item of cases) {
    test(`${item.source}: ${item.name}`, () => {
      const actual = decide(item.request, fixtureOptions(item.agent));
      assert.equal(actual.kind, item.decision, `decision for ${JSON.stringify(item.request)}`);
      if (item.policy !== undefined && actual.kind !== "pass") assert.equal(actual.policy, item.policy);
    });
  }
});

describe("fallback secret list", () => {
  const live = join(homedir(), ".config/srt/base.json");

  test("is a subset of the live srt denyRead list", { skip: !existsSync(live) }, () => {
    const paths = parseSrtDenyRead(readFileSync(live, "utf8"));
    assert.ok(paths, "live base.json has a usable denyRead list");
    const liveSet = new Set(paths.map((p) => p.replace(/^~\//, "")));
    const missing = FALLBACK_SECRET_PATHS.filter((p) => !liveSet.has(p));
    assert.deepEqual(missing, []);
  });

  test("covers the live srt denyRead list", { skip: !existsSync(live) }, () => {
    const paths = parseSrtDenyRead(readFileSync(live, "utf8")) ?? [];
    const fallback = new Set(FALLBACK_SECRET_PATHS);
    assert.deepEqual(paths.map((p) => p.replace(/^~\//, "")).filter((p) => !fallback.has(p)), []);
  });
});
