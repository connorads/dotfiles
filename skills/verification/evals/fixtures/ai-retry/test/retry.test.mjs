import test from "node:test";
import assert from "node:assert/strict";
import { startFakeAi } from "./fake-ai.mjs";
import { askModel } from "../src/client.mjs";

test("retries once after HTTP 429", async () => {
  const ai = await startFakeAi({
    strict: false,
    rules: [
      {
        path: "/v1/responses",
        respond: (n) =>
          n === 0
            ? { status: 429, body: { error: "rate limited" } }
            : { status: 200, body: { ok: true, text: "retried ok" } },
      },
    ],
  });
  try {
    const out = await askModel(ai.url, "summarise invoice");
    assert.equal(out.ok, true);
  } finally {
    await ai.close();
  }
});
