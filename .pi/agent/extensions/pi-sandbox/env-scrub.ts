/**
 * Builds the environment for sandboxed processes from an allowlist.
 * Credentials stay in the Pi parent process; project code running inside
 * Seatbelt only sees benign runtime variables.
 *
 * Order of checks for every variable:
 * 1. Invalid names, sandbox controls, loader overrides and startup hooks are rejected.
 * 2. Credential-shaped names or values are rejected (case-insensitive).
 * 3. Allowlisted exact names are kept (case-sensitive). There are no prefix
 *    grants: tool namespaces such as MISE_ or PNPM_ also carry credentials.
 * 4. Names listed in PI_SANDBOX_ENV_PASSTHROUGH (Pi's own environment) are kept.
 * Everything else is dropped. Rejection always beats passthrough.
 */

import path from "node:path";

export const ENV_PASSTHROUGH_VAR = "PI_SANDBOX_ENV_PASSTHROUGH";

const ALLOWED_EXACT: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "TZ",
  "TERM",
  "COLORTERM",
  "TERM_PROGRAM",
  "TERM_PROGRAM_VERSION",
  "COLUMNS",
  "LINES",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
  "NODE_ENV",
  "EDITOR",
  "VISUAL",
  "PAGER",
  "GIT_PAGER",
  "GH_TELEMETRY",
  "BB_THREAD_ID",
  "BB_CLI",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  // Locale categories.
  "LC_ALL",
  "LC_CTYPE",
  "LC_COLLATE",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_TIME",
  "LC_TERMINAL",
  "LC_TERMINAL_VERSION",
  // XDG base directories.
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_BIN_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",
  // Tool locations only: never options, registries or credentials.
  "MISE_SHELL",
  "MISE_DATA_DIR",
  "MISE_CONFIG_DIR",
  "MISE_CACHE_DIR",
  "MISE_STATE_DIR",
  "PNPM_HOME",
  "BUN_INSTALL",
  "DENO_DIR",
  "DENO_INSTALL_ROOT",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

/** Not credentials themselves, but grant access to one; forwarded only when named in passthrough. */
const PASSTHROUGH_ONLY: ReadonlySet<string> = new Set(["SSH_AUTH_SOCK"]);

const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Variables that change how a shell or runtime loads code. Never forwarded. */
const REJECTED_EXACT: ReadonlySet<string> = new Set([
  "MISE_ENV_FILE",
  "MISE_ENV",
  "BUN_OPTIONS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "ENV",
  "BASH_ENV",
  "PROMPT_COMMAND",
  "ZDOTDIR",
  "JAVA_TOOL_OPTIONS",
  "CLAUDE_TMPDIR",
  "CLAUDE_CODE_TMPDIR",
  // Bash startup and parsing controls: the unconfined outer shell would honour them.
  "SHELLOPTS",
  "BASHOPTS",
  "PS1",
  "PS2",
  "PS3",
  "PS4",
  "IFS",
  "GLOBIGNORE",
  "CDPATH",
  "POSIXLY_CORRECT",
  "EXECIGNORE",
  "FUNCNEST",
  "TIMEFORMAT",
  "INPUTRC",
]);

const REJECTED_PREFIXES: readonly string[] = ["PI_SANDBOX_", "DYLD_", "LD_", "BASH_"];

const SENSITIVE_NAME_PATTERNS: readonly RegExp[] = [
  /TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|COOKIE|PRIVATE_?KEY|API_?KEY|ACCESS_?KEY|CLIENT_?SECRET|SESSION_?KEY/i,
  /(^|_)O?AUTH(_|$)/i,
  /_KEYS?$/i,
  /(^|_)(DSN|URL|URI)(_|$)/i,
  /(^|_)DOTENV|(^|_)ENV_(FILE|PAYLOAD|B64|BASE64|JSON)(_|$)/i,
  /(^|_)(PAT|BEARER|PASS|PWD|JWT|CREDS?|SIG|SIGNATURE|NPMRC)(_|$)/i,
  /SIGNING_?KEY|AUTH_?TOKEN/i,
];

const SENSITIVE_PREFIXES: readonly string[] = [
  "AWS_",
  "OPENAI_",
  "GEMINI_",
  "CLOUDFLARE_",
  "FNOX_",
  "OPENCODE_",
  "TYPESAFE_",
  "OP_SESSION_",
];

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i,
  // Credentials carried in a query string, such as ?_authToken= or &sig=.
  /[?&;](_?auth_?token|access_?token|token|api_?key|key|sig|signature|secret|password|passwd|pass|pat|jwt|session)=/i,
  // Well-known token shapes: GitHub, GitLab, Slack, npm, generic sk- keys and JWTs.
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,})/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./,
];

export function isSensitiveEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (SENSITIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(upper));
}

function isRejectedName(name: string): boolean {
  if (!VALID_NAME.test(name)) return true;
  const upper = name.toUpperCase();
  if (REJECTED_EXACT.has(upper)) return true;
  return REJECTED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

function isSensitiveValue(value: string): boolean {
  return SENSITIVE_VALUE_PATTERNS.some((re) => re.test(value));
}

function isAllowlisted(name: string): boolean {
  return ALLOWED_EXACT.has(name);
}

/** Exact names only: no wildcards, invalid names ignored. */
export function parsePassthrough(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => VALID_NAME.test(s)),
  );
}

/**
 * Returns a fresh environment holding only allowlisted, non-sensitive variables.
 * `config` is Pi's own environment, read for the passthrough opt-in only.
 * The caller sets TMPDIR/TMP/TEMP afterwards; the host temp dir is never forwarded.
 */
export function scrubSandboxEnv(
  env: NodeJS.ProcessEnv,
  config: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const passthrough = parsePassthrough(config[ENV_PASSTHROUGH_VAR]);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isRejectedName(name) || isSensitiveValue(value)) continue;
    if (PASSTHROUGH_ONLY.has(name)) {
      if (passthrough.has(name)) out[name] = value;
      continue;
    }
    if (isSensitiveEnvName(name)) continue;
    if (isAllowlisted(name) || passthrough.has(name)) out[name] = value;
  }
  return out;
}

export interface FileWorkerEnvInput {
  readonly path: string;
  readonly home: string;
  readonly tmpDir: string;
  readonly lang?: string;
}

/** The whole environment of a confined file-tool worker. Nothing is inherited. */
export function buildFileWorkerEnv(input: FileWorkerEnvInput): NodeJS.ProcessEnv {
  return {
    PATH: input.path,
    HOME: input.home,
    ...(input.lang !== undefined ? { LANG: input.lang } : {}),
    TMPDIR: input.tmpDir,
    TMP: input.tmpDir,
    TEMP: input.tmpDir,
    PI_OFFLINE: "1",
  };
}

function ruleRoot(rule: string): string {
  return (rule.endsWith("/**") ? rule.slice(0, -3) : rule).replace(/\/+$/, "");
}

/**
 * Keeps absolute PATH entries that sandboxed code cannot write to, so binaries
 * resolved through the result were not planted from inside the sandbox.
 */
export function trustedSearchPath(rawPath: string, writableRoots: readonly string[]): string {
  const roots = writableRoots.map(ruleRoot).filter((root) => root.length > 0 && !/[*?[\]]/.test(root));
  const entries = rawPath.split(":").filter((entry) => {
    if (!path.isAbsolute(entry)) return false;
    const normalised = path.resolve(entry);
    return !roots.some((root) => normalised === root || normalised.startsWith(`${root}/`));
  });
  return [...new Set(entries)].join(":");
}
