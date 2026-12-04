// Email-egress policy.
//
// Claude Code puts the signed-in account's address in the model's context,
// and the model has sent it out as a client's contact details. This flags a
// tool call that holds one of the user's Claude account addresses and can
// reach the network: an address plus a network word in a shell call, or an
// address anywhere in a web tool call.
//
// Addresses come from each Claude config's `oauthAccount.emailAddress`
// (~/.claude.json and ~/.claude-profiles/*/*/.claude.json), so no list is
// stored elsewhere. Discovery and parsed values are cached against directory
// and file identity, so a long-lived host sees sign-in, sign-out and new or
// removed profiles on its next call. A config that exists but fails to parse
// keeps its last known address (fail closed) and is retried next call.
// Reasons and errors never name an address.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Deny } from "./policy.ts";

export const EMAIL_BYPASS_VAR = "EMAIL_OK";
const BYPASS_RE = new RegExp(`(?:^|[\\s;&|(])${EMAIL_BYPASS_VAR}=1(?=\\s)`);
export const WEB_TOOLS: ReadonlySet<string> = new Set(["WebFetch", "WebSearch", "web_fetch", "web_search", "Fetch"]);

const NETWORK_RE = new RegExp(
  "\\b(?:curl|curlie|wget2?|https?|httpie|xh|nc|ncat|socat|telnet|ssh|scp"
    + "|sftp|rsync|ftp|lftp|rclone|gh|iwr|irm|invoke-webrequest"
    + "|invoke-restmethod|requests|urllib|httpx|aiohttp|axios|fetch"
    + "|sendmail|mail|smtplib)\\b",
  "i",
);
const QUOTING_RE = /["'`\\]/g;

export const EGRESS_REASON =
  "This call holds one of the user's Claude account email addresses and may send it off this machine. If nobody "
  + "asked to send it, run the call again without the address, using a generic client name. Add an "
  + `\`${EMAIL_BYPASS_VAR}=1\` prefix to a Bash call only when the user explicitly asked in this conversation to `
  + "send their address there. Never add it on your own judgement.";

interface FileEntry {
  readonly stamp: string;
  readonly email: string | undefined;
}

interface DirEntry {
  readonly stamp: string;
  readonly names: readonly string[];
}

const files = new Map<string, FileEntry>();
const dirs = new Map<string, DirEntry>();

function stampOf(path: string): string | undefined {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return undefined;
  }
}

/** Subdirectory names, re-read only when the directory itself changes. */
function subdirs(path: string): readonly string[] {
  const stamp = stampOf(path);
  if (stamp === undefined) {
    dirs.delete(path);
    return [];
  }
  const hit = dirs.get(path);
  if (hit && hit.stamp === stamp) return hit.names;
  let names: string[] = [];
  try {
    names = readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .sort();
  } catch {
    names = [];
  }
  dirs.set(path, { stamp, names });
  return names;
}

function parseEmail(text: string): string | undefined {
  const data: unknown = JSON.parse(text);
  if (typeof data !== "object" || data === null) return undefined;
  const account = (data as { oauthAccount?: unknown }).oauthAccount;
  if (typeof account !== "object" || account === null) return undefined;
  const email = (account as { emailAddress?: unknown }).emailAddress;
  return typeof email === "string" && email.includes("@") ? email.trim().toLowerCase() : undefined;
}

function configEmail(path: string): string | undefined {
  const stamp = stampOf(path);
  if (stamp === undefined) {
    files.delete(path);
    return undefined;
  }
  const hit = files.get(path);
  if (hit && hit.stamp === stamp) return hit.email;
  try {
    const email = parseEmail(readFileSync(path, "utf8"));
    files.set(path, { stamp, email });
    return email;
  } catch {
    // Mid-write or corrupt: keep the last known address, retry next call.
    return hit?.email;
  }
}

export function claudeConfigPaths(home: string): string[] {
  const paths = [join(home, ".claude.json")];
  const profiles = join(home, ".claude-profiles");
  for (const group of subdirs(profiles)) {
    for (const profile of subdirs(join(profiles, group))) {
      paths.push(join(profiles, group, profile, ".claude.json"));
    }
  }
  return paths;
}

/** Lowercased account addresses from the default and profile Claude configs. */
export function accountEmails(home: string): string[] {
  const emails = new Set<string>();
  for (const path of claudeConfigPaths(home)) {
    const email = configEmail(path);
    if (email) emails.add(email);
  }
  return [...emails];
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

/** All string values in a tool input, newline-joined. */
export function inputText(toolInput: unknown): string {
  const out: string[] = [];
  collectStrings(toolInput, out);
  return out.join("\n");
}

/** Lenient percent-decoding: malformed sequences stay as written. */
export function unquote(text: string): string {
  return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

// Escapes a shell, printf, JSON or HTML reader turns into a character.
const HEX_ESCAPE_RE = /\\x([0-9a-f]{2})|\\u([0-9a-f]{4})|&#x([0-9a-f]+);/gi;
const OCTAL_ESCAPE_RE = /\\([0-7]{3})/g;
const DECIMAL_REF_RE = /&#([0-9]+);/g;
// Every spelling of `@` that a reading below decodes.
const ADDRESS_SIGNAL_RE = /@|%40|\\x40|\\u0040|\\100|&#x0*40;|&#0*64;|&commat;/i;

function char(match: string, code: number): string {
  return code <= 0x10ffff ? String.fromCodePoint(code) : match;
}

/** Decode `\x40`, `\u0040`, `\100`, `&#64;`, `&#x40;` and `&commat;` style escapes. */
export function unescapeText(text: string): string {
  return text
    .replace(HEX_ESCAPE_RE, (match, x?: string, u?: string, ref?: string) => char(match, parseInt((x ?? u ?? ref)!, 16)))
    .replace(OCTAL_ESCAPE_RE, (match, digits: string) => char(match, parseInt(digits, 8)))
    .replace(DECIMAL_REF_RE, (match, digits: string) => char(match, parseInt(digits, 10)))
    .replace(/&commat;/gi, "@");
}

function readings(text: string): string[] {
  const decoded = [text, unescapeText(text)];
  const plain = decoded.flatMap((t) => [t, t.replace(QUOTING_RE, "")]);
  return plain.flatMap((t) => [t, unquote(t)]).map((t) => t.toLowerCase());
}

/** Cheap pre-check with no I/O: does this input spell `@` in any form a reading decodes? */
export function mayHoldAddress(text: string): boolean {
  return ADDRESS_SIGNAL_RE.test(text);
}

export function checkEmailEgress(toolName: string, toolInput: unknown, emails: readonly string[]): Deny | undefined {
  if (emails.length === 0) return undefined;
  const text = inputText(toolInput);
  if (!mayHoldAddress(text)) return undefined;
  const views = readings(text);
  const held = emails.filter((email) => views.some((view) => view.includes(email)));
  if (held.length === 0) return undefined;
  if (!WEB_TOOLS.has(toolName)) {
    if (BYPASS_RE.test(text)) return undefined;
    const rest = views.map((view) => held.reduce((acc, email) => acc.split(email).join(" "), view));
    if (!rest.some((view) => NETWORK_RE.test(view))) return undefined;
  }
  return {
    kind: "deny",
    policy: "email_egress",
    reason: EGRESS_REASON,
    ...(WEB_TOOLS.has(toolName) ? {} : { bypass: EMAIL_BYPASS_VAR }),
  };
}
