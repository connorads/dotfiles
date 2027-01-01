import assert from "node:assert/strict";
import { test } from "node:test";
import {
  accountsUrlFor, describeProblem, formatAccountLabel, hostFor, mergeInventories,
  parseOrganizationSlug, parseSearchInventory, parseSkillsInventory, searchProbeArgs, skillsProbeArgs, webUrlFor,
} from "./health.ts";

test("formats Executor account strings into clean human labels", () => {
  assert.equal(formatAccountLabel("service: acc_788a84e2-ce2f-43ea-942b-f7c71c41c6a6 (Connor (Read only))"), "Connor (Read only)");
  assert.equal(formatAccountLabel("oauth: acc_1 (Work), oauth: acc_2 (Personal)"), "Work, Personal");
  assert.equal(formatAccountLabel("service: acc_abc123"), "service: acc_abc123");
  assert.equal(formatAccountLabel("   "), null);
  assert.equal(formatAccountLabel(undefined), null);
});

test("parses search structuredContent with namespaces, accounts, unavailableApps and toolCount", () => {
  const parsed = parseSearchInventory({
    content: [],
    structuredContent: {
      items: [{ path: 'tools["cloudflare-mcp"].zones_list' }],
      namespaces: [
        { path: 'tools["cloudflare-mcp"]', app: "Cloudflare MCP", accounts: "service: acc_123 (Connor (Read only))" },
        { path: "tools.notion", app: "Notion", accounts: "oauth: acc_456 (Workspace)" },
      ],
      remaining: 3771,
      unavailableApps: [{ app: "Notion", reason: "Token expired" }, "Linear"],
    },
  });
  assert.deepEqual(parsed, {
    apps: [
      { app: "Cloudflare MCP", account: "Connor (Read only)", ok: true, reason: null },
      { app: "Notion", account: "Workspace", ok: false, reason: "Token expired" },
      { app: "Linear", account: null, ok: false, reason: "Check this app in Executor." },
    ],
    toolCount: 3772,
    unavailableCount: 2,
  });
});

test("falls back to JSON text content when structuredContent is absent", () => {
  const parsed = parseSearchInventory({
    content: [{ type: "text", text: JSON.stringify({ items: [], namespaces: [{ path: "tools.github", app: "GitHub" }], remaining: 12, unavailableApps: [] }) }],
  });
  assert.deepEqual(parsed, {
    apps: [{ app: "GitHub", account: null, ok: true, reason: null }],
    toolCount: 12,
    unavailableCount: 0,
  });
});

test("chooses safe search probe arguments from tool schema", () => {
  assert.deepEqual(searchProbeArgs([{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } } } }]), { limit: 1 });
  assert.deepEqual(searchProbeArgs([{ name: "search", inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } } }]), { query: "" });
  assert.equal(searchProbeArgs([{ name: "search", inputSchema: { type: "object", required: ["unknownField"], properties: {} } }]), null);
  assert.equal(searchProbeArgs([{ name: "execute", inputSchema: { type: "object", properties: {} } }]), null);
});

test("derives host and web URL for hosted and self-hosted Executor endpoints", () => {
  assert.equal(hostFor("https://mcp.executor.sh/mcp?connection=c_1"), "mcp.executor.sh");
  assert.equal(webUrlFor("https://mcp.executor.sh/mcp?connection=c_1"), "https://app.executor.sh");
  assert.equal(hostFor("https://northwind.example.com/mcp?connection=c_2"), "northwind.example.com");
  assert.equal(webUrlFor("https://northwind.example.com/mcp?connection=c_2"), "https://northwind.example.com");
});

test("parses skills({}) apps, prefers display name over opaque app_ UUIDs, and merges with search({})", () => {
  const skillsInv = parseSkillsInventory({
    content: [],
    structuredContent: {
      skills: [
        { name: "tools", app: { id: "app_11111111-1111-1111-1111-111111111111", name: "FreeAgent", slug: "freeagent" } },
        { name: "tools-gmail", app: { id: "app_22222222-2222-2222-2222-222222222222", name: "Google", slug: "google" } },
        { name: "tools-calendar", app: { id: "app_22222222-2222-2222-2222-222222222222", name: "Google", slug: "google" } },
      ],
      unavailableApps: [
        {
          app: "app_44444444-4444-4444-4444-444444444444",
          name: "Executor",
          reason: "AppEvaluationFailed (HTTP 502): Could not reach northwind.example.com to load skills. Recovery: Try again. Reference: abc.",
        },
      ],
    },
  });
  const searchInv = parseSearchInventory({
    content: [],
    structuredContent: {
      items: [{ path: 'tools["cloudflare-mcp"].zones_list' }],
      namespaces: [{ path: 'tools["cloudflare-mcp"]', app: "Cloudflare MCP", accounts: "service: acc_1 (Alice (Read only))" }],
      remaining: 3771,
      unavailableApps: [],
    },
  });
  const merged = mergeInventories(skillsInv, searchInv);
  assert.deepEqual(merged, {
    apps: [
      {
        app: "Executor", account: null, ok: false, reason: "Could not reach northwind.example.com to load skills.",
        appId: "app_44444444-4444-4444-4444-444444444444",
        details: "AppEvaluationFailed (HTTP 502): Could not reach northwind.example.com to load skills. Recovery: Try again. Reference: abc.",
      },
      { app: "Cloudflare MCP", account: "Alice (Read only)", ok: true, reason: null },
      { app: "FreeAgent", account: null, ok: true, reason: null },
      { app: "Google", account: null, ok: true, reason: null },
    ],
    toolCount: 3772,
    unavailableCount: 1,
    appNames: {
      "app_11111111-1111-1111-1111-111111111111": "FreeAgent",
      freeagent: "FreeAgent",
      "app_22222222-2222-2222-2222-222222222222": "Google",
      google: "Google",
    },
  });
  assert.deepEqual(skillsProbeArgs([{ name: "skills", inputSchema: { type: "object", properties: { app: { type: "string" } } } }]), {});
});

const reconnect = {
  code: "OAuthReconnectRequired",
  status: 409,
  message: "The saved sign-in can no longer be used for this account.",
  recovery: {
    action: "Open the app’s Accounts tab and reconnect the affected account, then return to Tools.",
    instructions: "Identify the selected account whose OAuth grant needs renewal.",
  },
  retryable: false,
  phase: "discover",
  reference: "00000000000000000000000000000000",
};

test("describes a JSON reconnect error by its fix and keeps the whole error as details", () => {
  const raw = JSON.stringify(reconnect);
  assert.deepEqual(describeProblem(raw), {
    reason: "Open the app’s Accounts tab and reconnect the affected account.",
    needsReconnect: true,
    details: raw,
  });
});

test("keeps who must reconnect when the account belongs to the app", () => {
  const action = "Ask someone who can edit this app to reconnect the app’s account from its Accounts tab.";
  assert.equal(describeProblem(JSON.stringify({ ...reconnect, recovery: { action } })).reason, action);
});

test("describes a prose summary like its JSON form", () => {
  const raw = "OAuthReconnectRequired (HTTP 409): The saved sign-in can no longer be used for this account. Recovery: Open the app’s Accounts tab and reconnect the affected account, then return to Tools. Retryable (unchanged call): no. Phase: discover. Reference: abc.";
  assert.deepEqual(describeProblem(raw), {
    reason: "Open the app’s Accounts tab and reconnect the affected account.",
    needsReconnect: true,
    details: raw,
  });
});

test("describes any other error by its message, without codes", () => {
  const raw = JSON.stringify({ code: "AppEvaluationFailed", status: 502, message: "Bad gateway.", recovery: { action: "Try again." } });
  assert.deepEqual(describeProblem(raw), { reason: "Bad gateway.", details: raw });
});

test("never shows JSON or a bare error code it cannot describe", () => {
  for (const raw of ['{"code":"Oops"}', '{"code":"OAuthRec', "[1]", "ToolListingTimedOut", "Error"]) {
    assert.deepEqual(describeProblem(raw), { reason: "Check this app in Executor.", details: raw });
  }
  assert.deepEqual(describeProblem("OAuthReconnectRequired"), {
    reason: "Check this app in Executor.", needsReconnect: true, details: "OAuthReconnectRequired",
  });
});

test("offers no details when the reason already says everything", () => {
  assert.deepEqual(describeProblem("Token expired"), { reason: "Token expired" });
  assert.deepEqual(describeProblem(undefined), { reason: "Check this app in Executor." });
});

test("keeps a problem's details when inventories merge", () => {
  const raw = JSON.stringify(reconnect);
  const unavailableApps = [{ app: "app_33333333-3333-3333-3333-333333333333", name: "Agent Mail", reason: raw }];
  const listed = parseSearchInventory({ content: [], structuredContent: { namespaces: [{ path: "tools.agent-mail", app: "Agent Mail" }], unavailableApps: [] } });
  const broken = parseSkillsInventory({ content: [], structuredContent: { skills: [], unavailableApps } });
  assert.deepEqual(mergeInventories(listed, broken)?.apps, [
    { app: "Agent Mail", account: null, ok: false, appId: "app_33333333-3333-3333-3333-333333333333", ...describeProblem(raw) },
  ]);
});

test("links to an app's Accounts tab on the same Executor", () => {
  assert.equal(
    accountsUrlFor("https://northwind.example.com/mcp?connection=c_1", "northwind", "app_33333333-3333-3333-3333-333333333333"),
    "https://northwind.example.com/org/northwind/apps/app_33333333-3333-3333-3333-333333333333?view=accounts",
  );
  assert.equal(
    accountsUrlFor("https://northwind.example.com/mcp", "../evil?x=", "app_1"),
    "https://northwind.example.com/org/..%2Fevil%3Fx%3D/apps/app_1?view=accounts",
  );
});

test("reads the organisation slug only from a successful lookup", () => {
  const result = (value: unknown, status = "completed") => ({ content: [], structuredContent: { status, execution: { ok: true, value } } });
  assert.equal(parseOrganizationSlug(result({ ok: true, value: { slug: "northwind" } })), "northwind");
  assert.equal(parseOrganizationSlug(result({ ok: false, error: {} })), null);
  assert.equal(parseOrganizationSlug(result({ ok: true, value: {} })), null);
  assert.equal(parseOrganizationSlug({ content: [], structuredContent: { status: "approval-required" } }), null);
});
