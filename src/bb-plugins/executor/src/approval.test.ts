import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approvalPayloadSchema,
  approvalResponseSchema,
  boundApprovalArgs,
  describeApprovalSubmission,
  extractAccountLabels,
  parsePendingInteraction,
  ThreadApprovalQueue,
} from "./approval.ts";

test("parsePendingInteraction parses structuredContent approval-required", () => {
  const parsed = parsePendingInteraction({
    content: [{ type: "text", text: "ignored when structuredContent present" }],
    structuredContent: {
      status: "approval-required",
      requestId: "apr_123",
      invocation: {
        app: "app_mail",
        tool: "gmail.draft",
        input: { to: ["alex@northwind.test"], subject: "Tuesday", body: "Works for me." },
        accounts: { app: {}, user: { google: { id: "acc_1", provider: "google", method: "oauth", label: "sam@northwind.test" } } },
      },
      elicitation: { message: "Approve gmail.draft" },
      expiresAt: 1_900_000_000_000,
    },
  });

  assert.ok(parsed);
  assert.equal(parsed.kind, "approval");
  assert.equal(parsed.requestId, "apr_123");
  assert.equal(parsed.appId, "app_mail");
  assert.equal(parsed.tool, "gmail.draft");
  assert.deepEqual(parsed.input, { to: ["alex@northwind.test"], subject: "Tuesday", body: "Works for me." });
  assert.equal(parsed.message, "Approve gmail.draft");
  assert.equal(parsed.expiresAt, 1_900_000_000_000);
  assert.deepEqual(parsed.accounts, ["sam@northwind.test"]);
});

test("parsePendingInteraction falls back to JSON text content and handles input-required", () => {
  const payload = {
    status: "input-required",
    requestId: "elc_456",
    tool: { app: "app_billing", tool: "refund.create" },
    elicitation: {
      mode: "form",
      message: "Confirm refund reason",
      requestedSchema: {
        type: "object",
        properties: {
          reason: { type: "string", title: "Reason", enum: ["duplicate", "damaged"] },
          notify: { type: "boolean", title: "Notify customer", default: true },
        },
        required: ["reason"],
      },
    },
    expiresAt: 1_900_000_000_000,
  };
  const parsed = parsePendingInteraction({
    content: [{ type: "text", text: JSON.stringify(payload) }],
  });

  assert.ok(parsed);
  assert.equal(parsed.kind, "input");
  assert.equal(parsed.requestId, "elc_456");
  assert.equal(parsed.appId, "app_billing");
  assert.equal(parsed.tool, "refund.create");
  assert.equal(parsed.message, "Confirm refund reason");
  assert.equal(parsed.fields.length, 2);
  assert.equal(parsed.fields[0]?.name, "reason");
  assert.equal(parsed.fields[0]?.required, true);
  assert.deepEqual(parsed.fields[0]?.enum, ["duplicate", "damaged"]);
  assert.equal(parsed.fields[1]?.name, "notify");
  assert.equal(parsed.fields[1]?.type, "boolean");
  assert.equal(parsed.fields[1]?.default, true);
});

test("parsePendingInteraction returns null for completed or error results", () => {
  assert.equal(
    parsePendingInteraction({ content: [], structuredContent: { status: "completed", execution: { ok: true } } }),
    null,
  );
  assert.equal(
    parsePendingInteraction({ content: [{ type: "text", text: "boom" }], isError: true }),
    null,
  );
});

test("extractAccountLabels handles single and array slots and skips empty objects", () => {
  assert.deepEqual(extractAccountLabels(undefined), []);
  assert.deepEqual(
    extractAccountLabels({
      app: { svc: { id: "acc_svc", name: "Service Bot" } },
      user: {
        primary: { id: "acc_1", label: "alex@northwind.test" },
        extra: [{ id: "acc_2", email: "ops@northwind.test" }],
      },
    }),
    ["alex@northwind.test", "ops@northwind.test", "Service Bot"],
  );
});

test("boundApprovalArgs preserves small args, wraps primitives, and caps huge payloads", () => {
  const small = boundApprovalArgs({ subject: "Hi", count: 2 });
  assert.equal(small.truncated, false);
  assert.deepEqual(small.arguments, { subject: "Hi", count: 2 });

  const primitive = boundApprovalArgs("raw-value");
  assert.equal(primitive.truncated, false);
  assert.deepEqual(primitive.arguments, { input: "raw-value" });

  const huge: Record<string, string> = {};
  for (let i = 0; i < 40; i++) huge[`field_${i}`] = "x".repeat(2000);
  const bounded = boundApprovalArgs(huge);
  assert.equal(bounded.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.arguments), "utf8") <= 16_500);
});

test("approvalPayloadSchema and approvalResponseSchema validate approval and input shapes", () => {
  const payload = approvalPayloadSchema.parse({
    kind: "approval",
    connectionId: "work",
    connectionName: "Work",
    appId: "app_mail",
    appName: "Google",
    tool: "gmail.draft",
    arguments: { subject: "Hello" },
  });
  assert.equal(payload.kind, "approval");

  assert.deepEqual(approvalResponseSchema.parse({ action: "allow-once" }), { action: "allow-once" });
  assert.deepEqual(approvalResponseSchema.parse({ action: "allow-thread" }), { action: "allow-thread", scope: "tool" });
  assert.deepEqual(approvalResponseSchema.parse({ action: "always-allow", scope: "app" }), { action: "always-allow", scope: "app" });
  assert.deepEqual(approvalResponseSchema.parse({ action: "submit", content: { reason: "duplicate", notify: true } }), {
    action: "submit",
    content: { reason: "duplicate", notify: true },
  });
});

test("describeApprovalSubmission formats readable summaries", () => {
  assert.deepEqual(describeApprovalSubmission("Google", "gmail.draft", { action: "allow-once" }), {
    title: "Allowed Google / gmail.draft once",
  });
  assert.deepEqual(describeApprovalSubmission("Google", "gmail.draft", { action: "always-allow", scope: "tool" }), {
    title: "Always allowed Google / gmail.draft",
  });
  assert.deepEqual(describeApprovalSubmission("Google", "gmail.draft", { action: "always-allow", scope: "app" }), {
    title: "Always allowed all Google tools",
  });
  assert.deepEqual(describeApprovalSubmission("Google", "gmail.draft", { action: "deny", note: "Wait for tomorrow" }), {
    title: "Denied Google / gmail.draft",
    detail: "Wait for tomorrow",
  });
  assert.deepEqual(describeApprovalSubmission("Billing", "refund.create", { action: "submit", content: { reason: "duplicate" } }), {
    title: "Submitted input for Billing / refund.create",
  });
});

test("ThreadApprovalQueue serialises tasks per thread without blocking other threads", async () => {
  const queue = new ThreadApprovalQueue();
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });

  const p1 = queue.enqueue("thr-1", async () => {
    order.push("t1-a-start");
    await firstGate;
    order.push("t1-a-end");
    return "a";
  });
  const p2 = queue.enqueue("thr-1", async () => {
    order.push("t1-b");
    return "b";
  });
  const p3 = queue.enqueue("thr-2", async () => {
    order.push("t2");
    return "c";
  });

  assert.equal(await p3, "c");
  assert.deepEqual(order, ["t1-a-start", "t2"]);
  releaseFirst();
  assert.deepEqual(await Promise.all([p1, p2]), ["a", "b"]);
  assert.deepEqual(order, ["t1-a-start", "t2", "t1-a-end", "t1-b"]);
});
