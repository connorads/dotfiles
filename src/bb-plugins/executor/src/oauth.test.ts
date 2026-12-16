import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCallbackInput, resolveCallbackTarget } from "./oauth.ts";

const CALLBACK_PATH = "/api/v1/plugins/executor/http/oauth/callback";
const LOOPBACK = "http://127.0.0.1:38886";

test("resolveCallbackTarget uses app-url only when https appUrl matches browserOrigin", () => {
  assert.deepEqual(
    resolveCallbackTarget({
      loopbackBaseUrl: LOOPBACK,
      appUrl: "https://bb.northwind.test/",
      callbackPath: CALLBACK_PATH,
      browserOrigin: "https://bb.northwind.test",
    }),
    { redirectUri: `https://bb.northwind.test${CALLBACK_PATH}`, mode: "app-url" },
  );

  assert.deepEqual(
    resolveCallbackTarget({
      loopbackBaseUrl: LOOPBACK,
      appUrl: "https://bb.northwind.test/app/",
      callbackPath: CALLBACK_PATH,
      browserOrigin: "https://bb.northwind.test",
    }),
    { redirectUri: `https://bb.northwind.test/app${CALLBACK_PATH}`, mode: "app-url" },
  );
});

test("resolveCallbackTarget stays on loopback when origin mismatches, appUrl is absent, or appUrl is unsafe", () => {
  const cases = [
    { appUrl: null, browserOrigin: "https://bb.northwind.test" },
    { appUrl: "https://bb.northwind.test", browserOrigin: undefined },
    { appUrl: "https://bb.northwind.test", browserOrigin: "http://127.0.0.1:38886" },
    { appUrl: "https://bb.northwind.test", browserOrigin: "https://relay.northwind.test" },
    { appUrl: "http://bb.northwind.test", browserOrigin: "http://bb.northwind.test" },
    { appUrl: "https://user:pass@bb.northwind.test", browserOrigin: "https://bb.northwind.test" },
    { appUrl: "https://bb.northwind.test?foo=1", browserOrigin: "https://bb.northwind.test" },
    { appUrl: "not-a-url", browserOrigin: "https://bb.northwind.test" },
  ];
  for (const input of cases) {
    assert.deepEqual(
      resolveCallbackTarget({ loopbackBaseUrl: `${LOOPBACK}/`, callbackPath: CALLBACK_PATH, ...input }),
      { redirectUri: `${LOOPBACK}${CALLBACK_PATH}`, mode: "loopback" },
      JSON.stringify(input),
    );
  }
});

test("parseCallbackInput accepts full callback URLs, bare query strings, wrappers and OAuth error callbacks", () => {
  const full = parseCallbackInput(
    "  <http://127.0.0.1:38886/api/v1/plugins/executor/http/oauth/callback?code=abc123&state=st_1&iss=https%3A%2F%2Fauth.test%2Fapi%2Fauth#frag>  ",
  );
  assert.equal(full.ok, true);
  if (full.ok) {
    assert.equal(full.params.get("code"), "abc123");
    assert.equal(full.params.get("state"), "st_1");
    assert.equal(full.params.get("iss"), "https://auth.test/api/auth");
  }

  const query = parseCallbackInput('"?code=abc123&state=st_2&iss=https%3A%2F%2Fauth.test%2Fapi%2Fauth"');
  assert.equal(query.ok, true);
  if (query.ok) {
    assert.equal(query.params.get("code"), "abc123");
    assert.equal(query.params.get("state"), "st_2");
  }

  const bare = parseCallbackInput("code=abc123&state=st_3#ignored");
  assert.equal(bare.ok, true);
  if (bare.ok) {
    assert.equal(bare.params.get("code"), "abc123");
    assert.equal(bare.params.get("state"), "st_3");
  }

  const denied = parseCallbackInput("https://bb.northwind.test/api/v1/plugins/executor/http/oauth/callback?error=access_denied&state=st_4&iss=https%3A%2F%2Fauth.test%2Fapi%2Fauth");
  assert.equal(denied.ok, true);
  if (denied.ok) {
    assert.equal(denied.params.get("error"), "access_denied");
    assert.equal(denied.params.get("state"), "st_4");
  }
});

test("parseCallbackInput refuses empty, malformed, state-less or code-less inputs", () => {
  const empty = parseCallbackInput("   ");
  assert.equal(empty.ok, false);

  const garbage = parseCallbackInput("not a callback");
  assert.equal(garbage.ok, false);

  const missingState = parseCallbackInput("http://127.0.0.1:38886/oauth/callback?code=abc123");
  assert.equal(missingState.ok, false);
  if (!missingState.ok) assert.match(missingState.message, /state/i);

  const missingCode = parseCallbackInput("http://127.0.0.1:38886/oauth/callback?state=st_1");
  assert.equal(missingCode.ok, false);
  if (!missingCode.ok) assert.match(missingCode.message, /code/i);

  const badScheme = parseCallbackInput("javascript:alert(1)?code=a&state=b");
  assert.equal(badScheme.ok, false);
});
