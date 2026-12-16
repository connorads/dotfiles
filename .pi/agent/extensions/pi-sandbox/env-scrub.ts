/**
 * Builds the environment for sandboxed bash. Credentials stay in the Pi
 * parent process; project code running inside Seatbelt never sees them.
 *
 * Names are matched case-insensitively. A deliberate exception can be made
 * with PI_SANDBOX_ENV_PASSTHROUGH=NAME[,NAME...] in Pi's own environment.
 */

export const ENV_PASSTHROUGH_VAR = "PI_SANDBOX_ENV_PASSTHROUGH";

const SENSITIVE_NAME_PATTERNS: readonly RegExp[] = [
  /(^|_)(API_?KEYS?|ACCESS_?KEY(_ID)?|SECRET(_ACCESS)?(_?KEY)?|SECRETS|TOKENS?|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|PRIVATE_?KEY|COOKIES?|SESSION_?KEY|AUTH_?KEY|CLIENT_?SECRET)(_|$)/i,
  /_KEY$/i,
  /(^|_)(DATABASE_URL|DSN)$/i,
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

export function isSensitiveEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (SENSITIVE_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(upper));
}

function parsePassthrough(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
}

/**
 * Returns a copy of `env` without credential-shaped variables.
 * `config` is Pi's own environment, read for the passthrough opt-in only.
 */
export function scrubSandboxEnv(
  env: NodeJS.ProcessEnv,
  config: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const passthrough = parsePassthrough(config[ENV_PASSTHROUGH_VAR]);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (name === ENV_PASSTHROUGH_VAR) continue;
    if (isSensitiveEnvName(name) && !passthrough.has(name)) continue;
    out[name] = value;
  }
  return out;
}
