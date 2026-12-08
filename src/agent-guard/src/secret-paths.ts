// Secret-path policy: the textual twin of the srt sandbox's denyRead list.
//
// The list is read at run time from ~/.config/srt/base.json
// (`filesystem.denyRead`; override with AGENT_GUARD_SRT_CONFIG) so the guard
// and the sandbox cannot drift. The parsed index is cached against the file's
// mtime, size and inode, so a long-lived host (OpenCode, Pi) picks up edits
// on its next call. A missing, unreadable, malformed or empty config fails
// closed to FALLBACK_SECRET_PATHS.
//
// Matching is component-wise: `~/.ssh/id` and `$HOME/.ssh` match `.ssh`,
// `~/.ssherfoo` does not. A shell command that touches a secret path asks at
// tier 3: only a human can approve it, so no env prefix routes around it. A
// file tool denies outright. Obfuscated access (constructed paths, interpreters
// opening files) evades a textual guard; srt is the OS-level backstop.

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Ask, Deny } from "./policy.ts";

// Fail-closed snapshot of ~/.config/srt/base.json filesystem.denyRead,
// home-relative. A test asserts it stays a subset of the live list.
export const FALLBACK_SECRET_PATHS: readonly string[] = [
  ".ssh",
  ".config/gh",
  ".aws",
  ".granted",
  ".config/gcloud",
  ".netrc",
  ".config/fnox",
  ".fnox",
  "Library/Keychains",
  ".zshrc.local",
  ".docker/config.json",
  ".gnupg",
  ".cloudflared",
  ".gemini/.env",
  ".gemini/oauth_creds.json",
  ".gemini/google_accounts.json",
  ".gemini/mcp-oauth-tokens.json",
  ".gemini/mcp-oauth-tokens-v2.json",
  ".gemini/antigravity",
  ".gemini/antigravity-cli/.env",
  ".gemini/antigravity-cli/auth.json",
  ".gemini/antigravity-cli/mcp",
  ".gemini/antigravity-cli/daemon",
  ".local/share/agy-profiles",
  ".config/op",
  ".kube",
  ".password-store",
  ".codex/auth.json",
  ".pi/agent/auth.json",
  ".local/share/opencode/auth.json",
  ".grok/auth.json",
  ".local/share/amp/secrets.json",
  ".config/hcloud",
  ".local/share/atuin/key",
  ".bb/auth.json",
  ".bb/auth-secret",
  ".bb/machine-environment-key",
  ".config/.wrangler/config",
  "Library/Preferences/.wrangler/config",
  ".config/cloudflare/config",
  "Library/Preferences/cloudflare/config",
  "Library/Group Containers/group.net.whatsapp.WhatsApp.shared",
  "Library/Application Support/wa-gateway",
  ".bb/plugins/whatsapp/secrets",
];

export const BYPASS_FALSEY: ReadonlySet<string> = new Set(["", "0", "false", "False", "no"]);

/** True when `name` carries a deliberate (non-falsey) opt-out value. */
export function isBypassed(env: ReadonlyMap<string, string>, name: string): boolean {
  const value = env.get(name);
  return value !== undefined && !BYPASS_FALSEY.has(value);
}

interface SecretEntry {
  /** As shown to the agent: `~/.ssh` or an absolute path. */
  readonly display: string;
  readonly homeRelative: boolean;
  readonly parts: readonly string[];
}

export interface SecretIndex {
  readonly source: "config" | "fallback";
  readonly entries: readonly SecretEntry[];
}

function normalise(parts: readonly string[]): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out;
}

function toEntry(raw: string): SecretEntry | undefined {
  const trimmed = raw.trim().replace(/\/\*\*?$/, "");
  if (trimmed === "" || trimmed === "~") return undefined;
  if (trimmed.startsWith("/")) {
    const parts = normalise(trimmed.split("/"));
    return parts.length > 0 ? { display: "/" + parts.join("/"), homeRelative: false, parts } : undefined;
  }
  const rel = trimmed.startsWith("~/") ? trimmed.slice(2) : trimmed;
  const parts = normalise(rel.split("/"));
  return parts.length > 0 ? { display: "~/" + parts.join("/"), homeRelative: true, parts } : undefined;
}

export function buildSecretIndex(paths: readonly string[], source: SecretIndex["source"] = "config"): SecretIndex {
  const entries: SecretEntry[] = [];
  for (const path of paths) {
    const entry = toEntry(path);
    if (entry) entries.push(entry);
  }
  return { source, entries };
}

/** denyRead entries from srt config text, or undefined when unusable. */
export function parseSrtDenyRead(text: string): string[] | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof data !== "object" || data === null) return undefined;
  const filesystem = (data as { filesystem?: unknown }).filesystem;
  if (typeof filesystem !== "object" || filesystem === null) return undefined;
  const denyRead = (filesystem as { denyRead?: unknown }).denyRead;
  if (!Array.isArray(denyRead)) return undefined;
  const paths = denyRead.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "");
  return paths.length > 0 ? paths : undefined;
}

let fallbackIndex: SecretIndex | undefined;
let cached: { readonly path: string; readonly stamp: string; readonly index: SecretIndex } | undefined;

function fallback(): SecretIndex {
  fallbackIndex ??= buildSecretIndex(FALLBACK_SECRET_PATHS, "fallback");
  return fallbackIndex;
}

export function srtConfigPath(): string {
  return process.env["AGENT_GUARD_SRT_CONFIG"] || join(homedir(), ".config/srt/base.json");
}

/** The live secret index, re-read when the config file's identity changes. */
export function currentSecretIndex(): SecretIndex {
  const path = srtConfigPath();
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    cached = undefined;
    return fallback();
  }
  if (cached && cached.path === path && cached.stamp === stamp) return cached.index;
  let paths: string[] | undefined;
  try {
    paths = parseSrtDenyRead(readFileSync(path, "utf8"));
  } catch {
    paths = undefined;
  }
  const candidate = paths ? buildSecretIndex(paths, "config") : undefined;
  const index = candidate && candidate.entries.length > 0 ? candidate : fallback();
  cached = { path, stamp, index };
  return index;
}

export interface SecretContext {
  readonly index: SecretIndex;
  /** Home-relative paths the calling agent may read (its own login token). */
  readonly own: readonly string[];
  readonly home: string;
  /** Working directory for bare relative paths, when the host reports one. */
  readonly cwd?: string;
}

function splitAbs(path: string): string[] {
  return normalise(path.split("/"));
}

/**
 * Absolute component lists a path-like word may refer to, or [] when it is
 * not path-like for our purposes. Bare relative words are read against home
 * (agents here often run from $HOME) and against the working directory.
 */
export function candidatePaths(word: string, home: string, cwd?: string): string[][] {
  const homeParts = splitAbs(home);
  const under = (rest: string): string[][] => [normalise([...homeParts, ...rest.split("/")])];
  if (word === "~" || word.startsWith("~/")) return under(word.slice(1));
  if (word === "$HOME" || word.startsWith("$HOME/")) return under(word.slice(5));
  if (word === "${HOME}" || word.startsWith("${HOME}/")) return under(word.slice(7));
  if (word.startsWith("~")) {
    // ~user: only our own user's home is in scope.
    const slash = word.indexOf("/");
    const user = word.slice(1, slash === -1 ? undefined : slash);
    return user !== "" && user === homeParts[homeParts.length - 1] ? under(slash === -1 ? "" : word.slice(slash)) : [];
  }
  if (word.startsWith("/")) return [splitAbs(word)];
  if (word === "" || word.startsWith("$") || word.startsWith("-")) return [];
  const out = under("/" + word);
  if (cwd) out.push(normalise([...splitAbs(cwd), ...word.split("/")]));
  return out;
}

function startsWith(parts: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || prefix.length > parts.length) return false;
  for (let i = 0; i < prefix.length; i += 1) if (parts[i] !== prefix[i]) return false;
  return true;
}

/** The secret entry a path-like word falls under, or undefined. */
export function matchSecret(word: string, ctx: SecretContext): string | undefined {
  const homeParts = splitAbs(ctx.home);
  for (const parts of candidatePaths(word, ctx.home, ctx.cwd)) {
    if (parts.length <= homeParts.length && startsWith(homeParts, parts)) continue;
    if (ctx.own.some((own) => startsWith(parts, [...homeParts, ...normalise(own.split("/"))]))) continue;
    for (const entry of ctx.index.entries) {
      const full = entry.homeRelative ? [...homeParts, ...entry.parts] : entry.parts;
      if (startsWith(parts, full)) return entry.display;
    }
  }
  return undefined;
}

/** Pieces of a word that may each be a path: `--flag=~/x`, `VAR=~/x`, `-i~/x`, `@~/x`. */
export function wordPieces(word: string): string[] {
  const pieces = [word, ...word.split("=").slice(1)];
  if (/^-[A-Za-z]./.test(word) && !word.startsWith("--")) pieces.push(word.slice(2));
  if (word.startsWith("@")) pieces.push(word.slice(1));
  return pieces;
}

const SHELL_REASON_TAIL =
  " (srt denyRead twin; see ~/.config/srt/AGENTS.md two-layer model). Only the user can approve this, and no "
  + "env prefix bypasses it. Where the host cannot prompt the user, ask them in chat to run the command.";

export function shellSecretAsk(display: string): Ask {
  return {
    kind: "ask",
    policy: "secret_path",
    tier: 3,
    reason: `This command touches the protected secret path ${display}${SHELL_REASON_TAIL}`,
  };
}

/** Words of one shell command that touch a secret path. */
export function checkShellWords(words: readonly string[], ctx: SecretContext): Ask | undefined {
  for (const word of words) {
    for (const piece of wordPieces(word)) {
      const found = matchSecret(piece, ctx);
      if (found) return shellSecretAsk(found);
    }
  }
  return undefined;
}

/** File-tool path check (read, edit, write, grep, ...). No bypass: tools carry no env prefix. */
export function checkToolPath(path: string, ctx: SecretContext): Deny | undefined {
  const found = matchSecret(path, ctx);
  if (!found) return undefined;
  return {
    kind: "deny",
    policy: "secret_path",
    reason: `This tool call touches the protected secret path ${found} (srt denyRead twin; see ~/.config/srt/AGENTS.md two-layer model).`,
  };
}

const RE_SPECIAL = /[.*+?^${}()|[\]\\]/g;
const fallbackRes = new WeakMap<SecretIndex, Map<string, RegExp>>();

/**
 * Raw-text scan for commands the lexer could not close: home-anchored or
 * absolute-home spellings of a secret path, wherever they appear.
 */
export function scanRawSecrets(command: string, ctx: SecretContext): Ask | undefined {
  let perHome = fallbackRes.get(ctx.index);
  if (!perHome) {
    perHome = new Map();
    fallbackRes.set(ctx.index, perHome);
  }
  let re = perHome.get(ctx.home);
  if (!re) {
    const homeEntries = ctx.index.entries.filter((entry) => entry.homeRelative);
    const anchors = ["~", "\\$HOME", "\\$\\{HOME\\}", ctx.home.replace(RE_SPECIAL, "\\$&")];
    const alternatives = homeEntries.map((entry) => entry.parts.join("/").replace(RE_SPECIAL, "\\$&"));
    re = new RegExp(`(?:${anchors.join("|")})/(${alternatives.join("|")})(?=$|[/\\s'"\`;|&()<>])`, "g");
    perHome.set(ctx.home, re);
  }
  re.lastIndex = 0;
  for (const match of command.matchAll(re)) {
    const found = matchSecret(`~/${match[1]!}`, ctx);
    if (found) return shellSecretAsk(found);
  }
  return undefined;
}
