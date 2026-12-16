import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export const SCOPE = "mcp offline_access";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export type Endpoints = {
  issuer: string;
  resource: string;
  token: string;
  registration: string;
  /** Absent when the server offers no browser sign-in. */
  authorization: string | undefined;
  /** Absent when the server offers no device sign-in. */
  device: string | undefined;
  revocation: string | undefined;
  /** RFC 9207: the callback must then carry this issuer as `iss`. */
  issInResponse: boolean;
};

/** How a client signs in: in a browser it returns to, or with a code typed anywhere. */
export type SignInMethod = { kind: "browser"; redirectUri: string } | { kind: "device" };

export type CallbackMode = "loopback" | "app-url";
export type CallbackTarget = { redirectUri: string; mode: CallbackMode };

/**
 * Picks the OAuth redirect URI from server-owned bases only. Uses `appUrl`
 * when it is a clean HTTPS base matching the browser's current origin so
 * Tailscale/HTTPS sessions return automatically; otherwise stays on loopback.
 */
export function resolveCallbackTarget({
  loopbackBaseUrl,
  appUrl,
  callbackPath,
  browserOrigin,
}: {
  loopbackBaseUrl: string;
  appUrl?: string | null;
  callbackPath: string;
  browserOrigin?: string | null;
}): CallbackTarget {
  const path = callbackPath.startsWith("/") ? callbackPath : `/${callbackPath}`;
  const parsedApp = appUrl ? URL.parse(appUrl.trim()) : null;
  const parsedBrowser = browserOrigin ? URL.parse(browserOrigin.trim()) : null;
  if (
    parsedApp
    && parsedApp.protocol === "https:"
    && !parsedApp.username
    && !parsedApp.password
    && !parsedApp.search
    && !parsedApp.hash
    && parsedBrowser
    && parsedBrowser.origin === parsedApp.origin
  ) {
    const base = `${parsedApp.origin}${parsedApp.pathname.replace(/\/+$/, "")}`;
    return { redirectUri: `${base}${path}`, mode: "app-url" };
  }
  return { redirectUri: `${loopbackBaseUrl.replace(/\/+$/, "")}${path}`, mode: "loopback" };
}

export type ParsedCallbackInput = { ok: true; params: URLSearchParams } | { ok: false; message: string };

/**
 * Extracts OAuth callback parameters from a pasted redirect URL or query string.
 * Requires `state` plus `code` or `error` before touching any pending sign-in.
 */
export function parseCallbackInput(raw: string): ParsedCallbackInput {
  let trimmed = raw.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'"))
      || (trimmed.startsWith("<") && trimmed.endsWith(">")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) {
    return { ok: false, message: "Paste the full redirect URL from your browser's address bar." };
  }

  let params: URLSearchParams | null = null;
  const parsed = URL.parse(trimmed);
  if (parsed) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, message: "Paste the http or https redirect URL from your browser's address bar." };
    }
    params = parsed.searchParams;
  } else {
    const withoutHash = trimmed.split("#", 1)[0] ?? "";
    const queryIndex = withoutHash.indexOf("?");
    if (queryIndex >= 0) {
      params = new URLSearchParams(withoutHash.slice(queryIndex + 1));
    } else if (withoutHash.includes("=")) {
      params = new URLSearchParams(withoutHash);
    }
  }

  if (!params) {
    return { ok: false, message: "Paste the full redirect URL from your browser's address bar." };
  }
  if (!params.get("state")?.trim()) {
    return { ok: false, message: "That link is missing its OAuth state. Copy the full URL from your browser's address bar after approving." };
  }
  if (!params.get("code")?.trim() && !params.get("error")?.trim()) {
    return { ok: false, message: "That link has no authorization code. Finish approving in Executor, then copy the redirected URL." };
  }
  return { ok: true, params };
}

export type Tokens = { accessToken: string; refreshToken: string; expiresAt: number };

export type DeviceStart = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string | undefined;
  expiresAt: number;
  intervalSeconds: number;
};

/** `kind` decides what the UI offers: retry, sign in again, or nothing. */
export class OAuthError extends Error {
  readonly kind: "discovery" | "registration" | "unsupported" | "denied" | "expired" | "invalid-grant" | "invalid-client" | "network";

  constructor(kind: OAuthError["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

const ProtectedResource = z.object({ resource: z.string(), authorization_servers: z.array(z.string()).min(1) });
const ServerMetadata = z.object({
  issuer: z.string(),
  token_endpoint: z.url(),
  registration_endpoint: z.url(),
  authorization_endpoint: z.url().optional(),
  device_authorization_endpoint: z.url().optional(),
  revocation_endpoint: z.url().optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
});
const Registered = z.object({ client_id: z.string().min(1) });
const DeviceResponse = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url(),
  verification_uri_complete: z.url().optional(),
  expires_in: z.number(),
  interval: z.number().optional(),
});
const TokenResponse = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number() });
const TokenError = z.object({ error: z.string() });

/**
 * RFC 9728 then RFC 8414: the resource names its issuer, and the issuer's
 * origin serves the endpoints. Both identities must match exactly, so a
 * hostile metadata document cannot redirect the sign-in.
 */
export async function discover(resource: URL, fetch: FetchLike): Promise<Endpoints> {
  const metadataUrl = `${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}${resource.search}`;
  const protectedResource = await getJson(fetch, metadataUrl, ProtectedResource, "discovery");
  if (protectedResource.resource !== resource.href) {
    throw new OAuthError("discovery", `Executor names a different resource: ${protectedResource.resource}`);
  }
  const issuer = protectedResource.authorization_servers[0]!;
  const issuerUrl = new URL(issuer);
  const serverUrl = `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerUrl.pathname.replace(/\/$/, "")}`;
  const metadata = await getJson(fetch, serverUrl, ServerMetadata, "discovery");
  if (metadata.issuer !== issuer) throw new OAuthError("discovery", "Authorization server issuer does not match.");
  return {
    issuer,
    resource: protectedResource.resource,
    token: metadata.token_endpoint,
    registration: metadata.registration_endpoint,
    authorization: metadata.authorization_endpoint,
    device: metadata.device_authorization_endpoint,
    revocation: metadata.revocation_endpoint,
    issInResponse: metadata.authorization_response_iss_parameter_supported === true,
  };
}

/** A public client: no secret, so nothing beyond the grant itself needs protecting. */
export async function registerClient(endpoints: Endpoints, method: SignInMethod, fetch: FetchLike): Promise<string> {
  const grants = method.kind === "browser"
    ? { grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], redirect_uris: [method.redirectUri] }
    : { grant_types: [DEVICE_GRANT, "refresh_token"], response_types: [] };
  const body = JSON.stringify({ client_name: "BB Executor plugin", token_endpoint_auth_method: "none", scope: SCOPE, ...grants });
  const registered = await postJson(fetch, endpoints.registration, { body, contentType: "application/json", schema: Registered, kind: "registration" });
  return registered.client_id;
}

export type BrowserStart = { url: string; state: string; verifier: string };

/** RFC 7636 S256 and RFC 8707: the resource binds the grant to one connection URL. */
export function startBrowser(endpoints: Endpoints, clientId: string, redirectUri: string): BrowserStart {
  if (!endpoints.authorization) throw new OAuthError("unsupported", "This server offers no browser sign-in. Use a code instead.");
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(24).toString("base64url");
  const url = new URL(endpoints.authorization);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: endpoints.resource,
  }).toString();
  return { url: url.href, state, verifier };
}

/**
 * Reads the redirect back to BB. `state` has already matched a pending
 * sign-in; this checks the server's answer and, per RFC 9207, its issuer.
 */
export function readCallback(endpoints: Endpoints, params: URLSearchParams): { code: string } {
  const iss = params.get("iss");
  if (iss !== null ? iss !== endpoints.issuer : endpoints.issInResponse) {
    throw new OAuthError("discovery", "The sign-in came back from a different server. Start again.");
  }
  const error = params.get("error");
  if (error === "access_denied") throw new OAuthError("denied", "Sign-in was declined.");
  if (error) throw new OAuthError("network", `The server refused the sign-in: ${error}`);
  const code = params.get("code");
  if (!code) throw new OAuthError("network", "The sign-in came back without a code. Start again.");
  return { code };
}

export async function exchangeCode(
  endpoints: Endpoints,
  grant: { clientId: string; code: string; redirectUri: string; verifier: string },
  fetch: FetchLike,
  now = Date.now(),
): Promise<Tokens> {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: grant.clientId,
    code: grant.code,
    redirect_uri: grant.redirectUri,
    code_verifier: grant.verifier,
    resource: endpoints.resource,
  });
  return toTokens(await postJson(fetch, endpoints.token, { body: form, schema: TokenResponse, kind: "network" }), now);
}

export async function startDevice(endpoints: Endpoints, clientId: string, fetch: FetchLike, now = Date.now()): Promise<DeviceStart> {
  if (!endpoints.device) throw new OAuthError("unsupported", "This server offers no sign-in with a code. Use browser sign-in.");
  const form = new URLSearchParams({ client_id: clientId, scope: SCOPE, resource: endpoints.resource });
  const started = await postJson(fetch, endpoints.device, { body: form, schema: DeviceResponse, kind: "registration" });
  return {
    deviceCode: started.device_code,
    userCode: started.user_code,
    verificationUri: started.verification_uri,
    verificationUriComplete: started.verification_uri_complete,
    expiresAt: now + started.expires_in * 1000,
    intervalSeconds: started.interval ?? 5,
  };
}

/** RFC 8628 polling: wait the interval, slow down when asked, stop on approval, denial or expiry. */
export async function pollDevice(
  endpoints: Endpoints,
  clientId: string,
  start: DeviceStart,
  options: { fetch: FetchLike; signal: AbortSignal; sleep?: (ms: number, signal: AbortSignal) => Promise<void>; now?: () => number },
): Promise<Tokens> {
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  let interval = start.intervalSeconds;
  for (;;) {
    await sleep(interval * 1000, options.signal);
    if (now() >= start.expiresAt) throw new OAuthError("expired", "The sign-in code expired. Start again.");
    const form = new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: start.deviceCode, client_id: clientId });
    const response = await send(options.fetch, endpoints.token, { method: "POST", body: form, signal: options.signal });
    if (response.ok) return toTokens(await parse(response, TokenResponse, "network"), now());
    if (response.status === 429) {
      interval += 5;
      continue;
    }
    const { error } = await parse(response, TokenError, "network");
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5;
      continue;
    }
    if (error === "access_denied") throw new OAuthError("denied", "Sign-in was declined in Executor.");
    if (error === "expired_token") throw new OAuthError("expired", "The sign-in code expired. Start again.");
    throw new OAuthError("network", `Executor refused the sign-in: ${error}`);
  }
}

/** Refresh tokens rotate: the caller must persist the new one before any other refresh. */
export async function refresh(
  endpoints: Endpoints,
  grant: { clientId: string; refreshToken: string },
  fetch: FetchLike,
  now = Date.now(),
): Promise<Tokens> {
  const form = new URLSearchParams({ grant_type: "refresh_token", client_id: grant.clientId, refresh_token: grant.refreshToken });
  const response = await send(fetch, endpoints.token, { method: "POST", body: form });
  if (response.ok) return toTokens(await parse(response, TokenResponse, "network"), now);
  const parsed = TokenError.safeParse(await response.json().catch(() => null));
  if (parsed.success) {
    if (parsed.data.error === "invalid_grant") {
      throw new OAuthError("invalid-grant", "Executor ended this sign-in. Sign in again.");
    }
    if (parsed.data.error === "invalid_client" || parsed.data.error === "unauthorized_client") {
      throw new OAuthError("invalid-client", "Executor no longer recognizes this sign-in. Sign in again.");
    }
  }
  if (response.status === 401) {
    throw new OAuthError("invalid-grant", "Executor rejected this sign-in. Sign in again.");
  }
  throw new OAuthError("network", `Token refresh failed (HTTP ${response.status}).`);
}

/** Best effort: the grant also dies when Executor revokes the connection. */
export async function revoke(endpoints: Endpoints, clientId: string, refreshToken: string, fetch: FetchLike): Promise<void> {
  if (!endpoints.revocation) return;
  const form = new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId });
  await send(fetch, endpoints.revocation, { method: "POST", body: form }).catch(() => undefined);
}

function toTokens(token: z.infer<typeof TokenResponse>, now: number): Tokens {
  return { accessToken: token.access_token, refreshToken: token.refresh_token, expiresAt: now + token.expires_in * 1000 };
}

async function getJson<T>(fetch: FetchLike, url: string, schema: z.ZodType<T>, kind: OAuthError["kind"]): Promise<T> {
  const response = await send(fetch, url, { method: "GET" });
  if (!response.ok) throw new OAuthError(kind, `${url} answered HTTP ${response.status}.`);
  return parse(response, schema, kind);
}

async function postJson<T>(
  fetch: FetchLike,
  url: string,
  request: { body: string | URLSearchParams; contentType?: string; schema: z.ZodType<T>; kind: OAuthError["kind"] },
): Promise<T> {
  const headers = request.contentType ? { "content-type": request.contentType } : undefined;
  const response = await send(fetch, url, { method: "POST", body: request.body, ...(headers ? { headers } : {}) });
  if (!response.ok) throw new OAuthError(request.kind, `${new URL(url).pathname} answered HTTP ${response.status}.`);
  return parse(response, request.schema, request.kind);
}

/**
 * Redirects are never followed, so a token request cannot be led to another
 * host. A redirect usually means a sign-in gateway guards the endpoint.
 */
async function send(fetch: FetchLike, url: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    response = await fetch(url, { ...init, redirect: "manual", headers });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new OAuthError("network", `Could not reach ${new URL(url).origin}.`);
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    const target = URL.parse(response.headers.get("location") ?? "", url)?.host ?? "another page";
    throw new OAuthError("unsupported", `${new URL(url).pathname} on ${new URL(url).host} redirects to ${target}, so an app cannot use it.`);
  }
  return response;
}

async function parse<T>(response: Response, schema: z.ZodType<T>, kind: OAuthError["kind"]): Promise<T> {
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new OAuthError(kind, `Unexpected response from ${new URL(response.url || "http://x").pathname}.`);
  return parsed.data;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}
