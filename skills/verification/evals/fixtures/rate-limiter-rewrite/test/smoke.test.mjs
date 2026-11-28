import test from "node:test";
import assert from "node:assert/strict";
import { createLegacyLimiter } from "../legacy.mjs";
import { createFastLimiter } from "../fast.mjs";

test("allows up to maxRequests then rejects within window", () => {
  const legacy = createLegacyLimiter({ windowMs: 1000, maxRequests: 2 });
  const fast = createFastLimiter({ windowMs: 1000, maxRequests: 2 });
  for (const t of [100, 200, 300, 1500]) {
    assert.equal(fast.allow(t), legacy.allow(t), `mismatch at t=${t}`);
  }
});
