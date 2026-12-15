import assert from "node:assert/strict";
import { test } from "node:test";
import { ApprovalGrantStore, appGrantKey, toolGrantKey, type GrantKvLike } from "./grants.ts";

function memoryKv(): GrantKvLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get<T>(key: string) { return data.get(key) as T | undefined; },
    async set(key: string, value: unknown) { data.set(key, structuredClone(value)); },
    async delete(key: string) { data.delete(key); },
    async list(prefix = "") { return [...data.keys()].filter((k) => k.startsWith(prefix)); },
  };
}

test("always-allow grants persist across reload and match tool or app scope per connection", async () => {
  const kv = memoryKv();
  let now = 1_000_000;
  const store = new ApprovalGrantStore(kv, { now: () => now });
  await store.load();

  assert.equal(store.isAllowed("thr-1", "work", "app_mail", "gmail.draft"), false);

  await store.grantAlways({
    connectionId: "work",
    appId: "app_mail",
    appName: "Google",
    tool: "gmail.draft",
    scope: "tool",
  });
  assert.equal(store.isAllowed("thr-1", "work", "app_mail", "gmail.draft"), true);
  assert.equal(store.isAllowed("thr-1", "work", "app_mail", "gmail.send"), false);
  assert.equal(store.isAllowed("thr-1", "personal", "app_mail", "gmail.draft"), false);

  await store.grantAlways({
    connectionId: "work",
    appId: "app_cal",
    appName: "Calendar",
    scope: "app",
  });
  assert.equal(store.isAllowed("thr-2", "work", "app_cal", "events.create"), true);
  assert.equal(store.isAllowed("thr-2", "work", "app_cal", "events.delete"), true);

  // Reload into a fresh instance from the same KV.
  const reloaded = new ApprovalGrantStore(kv, { now: () => now });
  await reloaded.load();
  assert.equal(reloaded.isAllowed("thr-9", "work", "app_mail", "gmail.draft"), true);
  assert.equal(reloaded.isAllowed("thr-9", "work", "app_cal", "events.create"), true);
  assert.equal(reloaded.listAlways().length, 2);

  await reloaded.revokeAlways("work", toolGrantKey("app_mail", "gmail.draft"));
  assert.equal(reloaded.isAllowed("thr-9", "work", "app_mail", "gmail.draft"), false);
  assert.equal(reloaded.isAllowed("thr-9", "work", "app_cal", "events.create"), true);

  await reloaded.revokeAlways("work", appGrantKey("app_cal"));
  assert.equal(reloaded.listAlways().length, 0);
});

test("thread grants isolate per thread and connection, expire after TTL, and clear cleanly", async () => {
  const kv = memoryKv();
  let now = 10_000;
  const store = new ApprovalGrantStore(kv, { now: () => now, ttlMs: 5_000 });
  await store.load();

  await store.grantThread("thr-1", "work", toolGrantKey("app_mail", "gmail.draft"));
  assert.equal(store.isAllowed("thr-1", "work", "app_mail", "gmail.draft"), true);
  assert.equal(store.isAllowed("thr-2", "work", "app_mail", "gmail.draft"), false);
  assert.equal(store.isAllowed("thr-1", "personal", "app_mail", "gmail.draft"), false);

  // Switching the thread's connection replaces earlier thread grants for the old connection.
  await store.grantThread("thr-1", "personal", appGrantKey("app_mail"));
  assert.equal(store.isAllowed("thr-1", "personal", "app_mail", "gmail.send"), true);
  assert.equal(store.isAllowed("thr-1", "work", "app_mail", "gmail.draft"), false);

  // TTL expiry drops stale grants.
  now += 6_000;
  assert.equal(store.isAllowed("thr-1", "personal", "app_mail", "gmail.send"), false);

  // Explicit clearThread and clearConnection remove persisted entries.
  await store.grantThread("thr-3", "work", toolGrantKey("app_mail", "gmail.draft"));
  await store.grantAlways({ connectionId: "work", appId: "app_mail", appName: "Google", tool: "gmail.draft", scope: "tool" });
  await store.clearThread("thr-3");
  assert.equal(store.isAllowed("thr-3", "work", "app_mail", "gmail.draft"), true); // still covered by always-allow
  await store.clearConnection("work");
  assert.equal(store.isAllowed("thr-3", "work", "app_mail", "gmail.draft"), false);
  assert.equal(store.listAlways().length, 0);
});
