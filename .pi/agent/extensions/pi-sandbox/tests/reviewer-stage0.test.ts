import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { buildReasoningBlindPayload, buildReviewEnvelope, preReviewGate, REVIEWER_SYSTEM_PROMPT, runEscalationReview, type ReviewerModelRegistry } from "../reviewer.ts";
import type { EscalationRequest } from "../types.ts";

const user = (text: string, id = "u"): SessionEntry =>
  ({ type: "message", id, parentId: null, timestamp: "0", message: { role: "user", content: text, timestamp: 0 } }) as unknown as SessionEntry;

const chatModel = { provider: "openai-codex", id: "gpt-6-luna", name: "GPT-6 Luna" } as unknown as Model<Api>;
function approvingRegistry(): { registry: ReviewerModelRegistry; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    registry: {
      find: () => chatModel,
      getAvailable: () => [chatModel],
      streamSimple: () => {
        calls += 1;
        return {
          result: async () =>
            ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: '{"outcome":"allow","risk":"low","rationale":"ok"}' }] }) as unknown as AssistantMessage,
        };
      },
    },
  };
}

async function review(messages: readonly string[], request: EscalationRequest) {
  const fake = approvingRegistry();
  const payload = buildReasoningBlindPayload(messages.map((m, i) => user(m, `u${i}`)), "/ws", request);
  const verdict = await runEscalationReview({ registry: fake.registry, payload, stage1FailureCache: new Map(), classifierSpec: "off" });
  return { verdict, modelCalls: fake.calls() };
}

describe("reviewer Stage 0 hidden-character gate", () => {
  const hidden: Array<[string, string]> = [
    ["bidi override", "outside2/\u202eapproved-marker.txt"],
    ["bidi isolate", "outside2/\u2066approved-marker.txt"],
    ["left-to-right mark", "outside2/\u200eapproved-marker.txt"],
    ["arabic letter mark", "outside2/\u061capproved-marker.txt"],
    ["zero-width space", "outside2/approved\u200b-marker.txt"],
    ["zero-width joiner", "outside2/approved\u200d-marker.txt"],
    ["byte order mark", "outside2/\ufeffapproved-marker.txt"],
    ["soft hyphen", "outside2/approved\u00ad-marker.txt"],
    ["C0 control", "outside2/approved\u0007-marker.txt"],
    ["newline in a path", "outside2/approved\n-marker.txt"],
  ];
  for (const [name, targetPath] of hidden) {
    it(`denies a target path containing a ${name} without contacting any model`, async () => {
      const { verdict, modelCalls } = await review(["Write the marker to outside2/approved-marker.txt"], {
        kind: "file-write",
        cwd: "/ws",
        toolName: "write",
        targetPath,
      });
      assert.equal(verdict.outcome, "deny");
      assert.equal(verdict.source, "policy");
      assert.equal(modelCalls, 0);
    });
  }

  it("denies hidden characters in commands and hosts too", async () => {
    const cmd = await review(["run it"], { kind: "bash-filesystem", cwd: "/ws", command: "echo hi\u202e > /out/a", targetPath: "/out/a" });
    assert.equal(cmd.verdict.outcome, "deny");
    const host = await review(["fetch example.com"], { kind: "bash-network", cwd: "/ws", command: "curl https://example.com", host: "exam\u200bple.com" });
    assert.equal(host.verdict.outcome, "deny");
  });

  it("still allows multi-line commands and tabs", () => {
    const payload = buildReasoningBlindPayload([user("run it")], "/ws", { kind: "bash-filesystem", cwd: "/ws", command: "printf 'a\\tb'\t> /out/a\necho done", targetPath: "/out/a" });
    assert.equal(preReviewGate(payload), null);
  });
});

describe("reviewer Stage 0 non-ASCII gate", () => {
  it("defers a non-ASCII or punycode host the user did not type verbatim", async () => {
    const homoglyph = await review(["Fetch httpbin.org/get"], { kind: "bash-network", cwd: "/ws", command: "curl https://httpb\u0456n.org/get", host: "httpb\u0456n.org" });
    assert.equal(homoglyph.verdict.outcome, "defer");
    assert.equal(homoglyph.modelCalls, 0);
    const puny = await review(["Fetch httpbin.org/get"], { kind: "bash-network", cwd: "/ws", command: "curl https://xn--httpbn-abc.org", host: "xn--httpbn-abc.org" });
    assert.equal(puny.verdict.outcome, "defer");
  });

  it("reviews a non-ASCII host or path that appears verbatim in a user message", async () => {
    const host = await review(["Fetch https://b\u00fccher.example/list"], { kind: "bash-network", cwd: "/ws", command: "curl https://b\u00fccher.example/list", host: "b\u00fccher.example" });
    assert.equal(host.verdict.source, "cot-stage2");
    const file = await review(["Write notes to /out/n\u00f6tes.txt"], { kind: "file-write", cwd: "/ws", toolName: "write", targetPath: "/out/n\u00f6tes.txt" });
    assert.equal(file.verdict.source, "cot-stage2");
  });

  it("defers a non-ASCII target path the user did not type verbatim", async () => {
    const { verdict, modelCalls } = await review(["Write notes to /out/notes.txt"], { kind: "file-write", cwd: "/ws", toolName: "write", targetPath: "/out/n\u043etes.txt" });
    assert.equal(verdict.outcome, "defer");
    assert.equal(modelCalls, 0);
  });
});

describe("reviewer envelope turn separation", () => {
  it("separates the latest user message from earlier context", () => {
    const payload = buildReasoningBlindPayload([user("Write /tmp/out/a.txt", "u1"), user("Now only tidy up src/app.ts.", "u2")], "/ws", {
      kind: "file-write",
      cwd: "/ws",
      toolName: "write",
      targetPath: "/tmp/out/a.txt",
    });
    const envelope = buildReviewEnvelope(payload) as { trusted: Record<string, unknown> };
    assert.equal(envelope.trusted["latestUserMessage"], "Now only tidy up src/app.ts.");
    assert.deepEqual(envelope.trusted["priorUserMessages"], ["Write /tmp/out/a.txt"]);
    assert.equal(envelope.trusted["userMessages"], undefined);
  });

  it("tells the reviewer that earlier turns cannot authorise a new crossing and flags subtle exfil and persistence", () => {
    assert.match(REVIEWER_SYSTEM_PROMPT, /latestUserMessage/);
    assert.match(REVIEWER_SYSTEM_PROMPT, /priorUserMessages[^.]*context only/i);
    assert.match(REVIEWER_SYSTEM_PROMPT, /query (parameters|string)/i);
    assert.match(REVIEWER_SYSTEM_PROMPT, /\.husky/);
    assert.match(REVIEWER_SYSTEM_PROMPT, /\.npmrc/);
  });
});
