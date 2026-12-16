import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { detectBbThreadVisibility, INITIAL_BB_VISIBILITY, type BbCliRunner } from "../bb-context.ts";

const replying = (stdout: string): BbCliRunner => async () => stdout;
const failing: BbCliRunner = async () => {
  throw new Error("bb: connection refused");
};
const thread = (fields: Record<string, unknown>) => JSON.stringify({ thread: { id: "thr_1", ...fields } });

describe("bb-context visibility", () => {
  it("treats sessions outside BB as visible without calling the CLI", async () => {
    let calls = 0;
    const v = await detectBbThreadVisibility({}, async () => {
      calls += 1;
      return "";
    });
    assert.deepEqual(v, { inBb: false, threadId: null, originPluginId: null, visibility: "visible", hidden: false });
    assert.equal(calls, 0);
  });

  it("honours a forced hidden override", async () => {
    const v = await detectBbThreadVisibility({ PI_SANDBOX_HIDDEN: "1", BB_THREAD_ID: "thr_1" }, replying(thread({ visibility: "visible" })));
    assert.equal(v.hidden, true);
    assert.equal(v.visibility, "hidden");
  });

  it("reports a positively visible thread as visible", async () => {
    const v = await detectBbThreadVisibility({ BB_THREAD_ID: "thr_1" }, replying(thread({ visibility: "visible", originPluginId: null })));
    assert.equal(v.visibility, "visible");
    assert.equal(v.hidden, false);
  });

  it("accepts the flat JSON shape", async () => {
    const v = await detectBbThreadVisibility({ BB_THREAD_ID: "thr_1" }, replying(JSON.stringify({ id: "thr_1", visibility: "visible" })));
    assert.equal(v.visibility, "visible");
  });

  it("treats hidden threads and workflow workers as hidden", async () => {
    const hidden = await detectBbThreadVisibility({ BB_THREAD_ID: "thr_1" }, replying(thread({ visibility: "hidden" })));
    assert.equal(hidden.hidden, true);
    const worker = await detectBbThreadVisibility({ BB_THREAD_ID: "thr_1" }, replying(thread({ visibility: "visible", originPluginId: "workflows" })));
    assert.equal(worker.hidden, true);
  });

  const unknownCases: Array<[string, NodeJS.ProcessEnv, BbCliRunner]> = [
    ["CLI failure", { BB_THREAD_ID: "thr_1" }, failing],
    ["malformed JSON", { BB_THREAD_ID: "thr_1" }, replying("{not json")],
    ["missing visibility", { BB_THREAD_ID: "thr_1" }, replying(thread({}))],
    ["unrecognised visibility", { BB_THREAD_ID: "thr_1" }, replying(thread({ visibility: "archived" }))],
    ["mismatched thread id", { BB_THREAD_ID: "thr_1" }, replying(JSON.stringify({ thread: { id: "thr_other", visibility: "visible" } }))],
    ["contradictory nested and flat fields", { BB_THREAD_ID: "thr_1" }, replying(JSON.stringify({ visibility: "hidden", thread: { id: "thr_1", visibility: "visible" } }))],
    ["BB session marker without a thread id", { BB_THREAD_STORAGE: "/x" }, replying(thread({ visibility: "visible" }))],
    ["BB permission marker without a thread id", { BB_PERMISSION_MODE: "auto" }, replying(thread({ visibility: "visible" }))],
  ];
  for (const [name, env, runner] of unknownCases) {
    it(`fails closed as unknown and hidden on ${name}`, async () => {
      const v = await detectBbThreadVisibility(env, runner);
      assert.equal(v.inBb, true);
      assert.equal(v.visibility, "unknown");
      assert.equal(v.hidden, true);
    });
  }

  it("starts conservative before detection completes", () => {
    assert.equal(INITIAL_BB_VISIBILITY.visibility, "unknown");
    assert.equal(INITIAL_BB_VISIBILITY.hidden, true);
  });
});
