/**
 * Conservative structural analysis of a bash command string.
 *
 * "simple" means one command with redirects and no control operators,
 * substitutions, subshells, groups, nested shells, wrappers, interpreters,
 * script runners or tools whose options run commands. Anything the scanner
 * cannot prove simple is "compound". False positives only cost a retry or a
 * Stage-1 fast allow; false negatives would let a single approval cover
 * hidden side effects.
 *
 * Retries need more than "simple": parseRetryableFileCommand allows only a
 * short list of plain file utilities, so an approved grant can only be used
 * by the action the prompt showed.
 */
export type ShellShape =
  | { readonly kind: "simple"; readonly words: readonly string[] }
  | { readonly kind: "compound"; readonly reason: string };

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const EVAL_LIKE = new Set(["eval", "source", ".", "exec", "xargs", "sudo", "doas", "su", "parallel", "watch"]);
/** Commands that run their arguments as another command. */
const WRAPPERS = new Set([
  "command",
  "builtin",
  "time",
  "nice",
  "nohup",
  "env",
  "timeout",
  "gtimeout",
  "stdbuf",
  "caffeinate",
  "coproc",
  "chroot",
  "arch",
  "unbuffer",
  "script",
  "sandbox-exec",
]);
/** Interpreters and runtimes, including versioned names such as python3.12, perl5.34 and every *awk. */
const INTERPRETER =
  /^(python[0-9.]*|pypy[0-9.]*|node|nodejs|deno|bun|bunx|tsx|ts-node|perl[0-9.]*|ruby[0-9.]*|irb|php[0-9.]*|osascript|lua[0-9.]*|luajit|tclsh[0-9.]*|wish|rscript|julia|swift|java|jshell|groovy|scala|kotlin|elixir|erl|escript|guile|racket|[a-z]*awk|busybox)$/i;
/** Tools that run project scripts, build recipes or other programs. */
const SCRIPT_RUNNERS = new Set([
  "make",
  "gmake",
  "just",
  "task",
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "mise",
  "cargo",
  "go",
  "gradle",
  "mvn",
  "rake",
  "nix",
  "docker",
  "podman",
  "open",
]);
/** Tools whose options, configs or scripts can run arbitrary commands. */
const CODE_RUNNING_TOOLS = new Set([
  "git",
  "tar",
  "gtar",
  "bsdtar",
  "rsync",
  "ssh",
  "scp",
  "sftp",
  "sed",
  "gsed",
  "vi",
  "vim",
  "nvim",
  "ex",
  "emacs",
  "nano",
  "less",
  "more",
  "man",
  "sqlite3",
  "psql",
  "mysql",
  "gdb",
  "lldb",
  "dtrace",
  "zip",
  "ed",
  "m4",
  "expect",
  "tmux",
  "screen",
]);
const EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

function basename(word: string): string {
  const i = word.lastIndexOf("/");
  return i >= 0 ? word.slice(i + 1) : word;
}

function compound(reason: string): ShellShape {
  return { kind: "compound", reason };
}

const REDIRECT_ONLY = /^(?:[0-9]+|&)?(?:>>|<<-?|<<<|<>|[<>]&?|[<>]\|?)$/;
const REDIRECT_ATTACHED = /^(?:[0-9]+|&)?(?:>>|<<-?|<<<|<>|[<>]&?|[<>]\|?).+/;

/** Index of the command word: skips leading assignments, `!` negation and redirections. */
function commandIndex(words: readonly string[]): number {
  let i = 0;
  while (i < words.length) {
    const word = words[i] ?? "";
    if (word === "!" || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      i += 1;
      continue;
    }
    if (REDIRECT_ONLY.test(word)) {
      i += 2;
      continue;
    }
    if (REDIRECT_ATTACHED.test(word)) {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

/** Why the command word lets the command run hidden actions, or null. */
function commandWordRisk(name: string): string | null {
  if (SHELLS.has(name)) return `nested shell ${name}`;
  if (EVAL_LIKE.has(name)) return `${name} runs further commands`;
  if (WRAPPERS.has(name)) return `wrapper ${name} runs further commands`;
  if (INTERPRETER.test(name)) return `${name} runs code`;
  if (SCRIPT_RUNNERS.has(name)) return `${name} runs scripts`;
  if (CODE_RUNNING_TOOLS.has(name)) return `${name} can run commands through its options`;
  return null;
}

export function analyseShellCommand(command: string): ShellShape {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;

  const flush = () => {
    if (inWord) words.push(current);
    current = "";
    inWord = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    const prev = command[i - 1] ?? "";

    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }

    if (ch === "\\") {
      if (next === "\n") return compound("line continuation");
      current += next;
      inWord = true;
      i += 1;
      continue;
    }

    if (ch === "`") return compound("backtick command substitution");
    if (ch === "$" && next === "(") return compound("command substitution $(...)");

    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }

    switch (ch) {
      case "'":
      case '"':
        quote = ch;
        inWord = true;
        continue;
      case "\n":
      case "\r":
        return compound("multiple command lines");
      case ";":
        return compound("command separator ;");
      case "|":
        return compound(next === "|" ? "control operator ||" : "pipeline |");
      case "&":
        if (next === "&") return compound("control operator &&");
        // Redirections such as 2>&1, <&3 and &>file are not control operators.
        if (prev === ">" || prev === "<" || next === ">") {
          current += ch;
          inWord = true;
          continue;
        }
        return compound("background operator &");
      case "(":
      case ")":
        return compound("subshell or process substitution");
      case " ":
      case "\t":
        flush();
        continue;
      default:
        current += ch;
        inWord = true;
    }
  }

  if (quote !== null) return compound("unterminated quote");
  flush();

  const risk = commandWordRisk(basename(words[commandIndex(words)] ?? ""));
  if (risk) return compound(risk);

  for (const word of words) {
    const name = basename(word);
    if (word === "{" || word === "}") return compound("command group { }");
    if (SHELLS.has(name)) return compound(`nested shell ${name}`);
    if (name === "xargs") return compound("xargs runs further commands");
    if (EXEC_FLAGS.has(word)) return compound(`${word} runs further commands`);
  }

  return { kind: "simple", words };
}

/** Utilities a one-shot retry may run: they write their named targets and run no other code. */
const RETRYABLE_FILE_UTILITIES: ReadonlySet<string> = new Set([
  "cp",
  "mv",
  "mkdir",
  "touch",
  "tee",
  "install",
  "ln",
  "echo",
  "printf",
  "cat",
  "true",
  ":",
]);
/** Absolute utility paths that are part of the OS, not planted by sandboxed code. */
const SYSTEM_UTILITY_DIRS: readonly string[] = ["/bin/", "/usr/bin/"];
/** `install` strips binaries by running another program. */
const INSTALL_STRIP = /^(--strip(-program)?(=|$)|-[A-Za-z]*s)/;

export type RetryableCommand =
  | { readonly kind: "file-utility"; readonly utility: string; readonly words: readonly string[] }
  | { readonly kind: "refuse"; readonly reason: string };

/**
 * Allows a retry only for one plain file utility (cp, mv, mkdir, touch, tee,
 * install, ln, echo, printf, cat) named bare or from /bin or /usr/bin, with
 * no leading assignments and no option that runs another program.
 */
export function parseRetryableFileCommand(command: string): RetryableCommand {
  const shape = analyseShellCommand(command);
  if (shape.kind === "compound") return { kind: "refuse", reason: `compound command (${shape.reason})` };
  const words = shape.words;
  if (commandIndex(words) > 0) return { kind: "refuse", reason: "leading variable assignments, negation or redirections; only a plain file utility is retried" };
  const word = words[0] ?? "";
  const name = basename(word);
  if (word.includes("/") && !SYSTEM_UTILITY_DIRS.some((dir) => word === `${dir}${name}`)) {
    return { kind: "refuse", reason: `${word} is not a system file utility` };
  }
  if (!RETRYABLE_FILE_UTILITIES.has(name)) return { kind: "refuse", reason: `${name || "(empty)"} is not a plain file utility` };
  if (name === "install" && words.slice(1).some((w) => INSTALL_STRIP.test(w))) {
    return { kind: "refuse", reason: "install --strip runs code; only a plain file utility is retried" };
  }
  return { kind: "file-utility", utility: name, words };
}

const HTTP_CLIENTS = new Set(["curl", "wget"]);
/** curl short flags that send data, credentials, headers or extra requests. */
const CURL_SIDE_CHANNEL_SHORT = new Set(["T", "d", "F", "b", "K", "n", "e", "H", "A", "u", "X", "E", "x", ":"]);
const CURL_SIDE_CHANNEL_LONG = /^--(upload-file|data|data-[a-z-]+|json|form|form-string|cookie|config|netrc|netrc-file|netrc-optional|referer|header|proxy-header|user-agent|user|next|request|oauth2-bearer|aws-sigv4|variable|url-query|proxy)(=|$)/;
const WGET_SIDE_CHANNEL_LONG = /^--(post-data|post-file|body-data|body-file|header|method|user-agent|user|password|http-user|http-password|load-cookies|execute|input-file|referer)(=|$)/;
const WGET_SIDE_CHANNEL_SHORT = new Set(["U", "e", "i"]);

function shortFlagHit(word: string, flags: ReadonlySet<string>): boolean {
  if (!/^-[^-]/.test(word)) return false;
  // Flags cluster (-sSd); stop at the first flag that takes the rest as its value.
  for (const ch of word.slice(1)) {
    if (flags.has(ch)) return true;
    if (!/[A-Za-z0-9#:]/.test(ch)) return false;
  }
  return false;
}

/**
 * Names a channel through which an otherwise allowed HTTP request could carry
 * data the user did not ask to send: upload, form or body flags, credential
 * files, custom headers or user agents, extra requests, or a query string the
 * latest user message does not contain. Such commands still get a full review;
 * they only lose the Stage-1 fast allow.
 */
export function findHttpSideChannel(words: readonly string[], latestUserMessage: string | null): string | null {
  const clientAt = words.findIndex((w) => HTTP_CLIENTS.has(basename(w)));
  if (clientAt < 0) return null;
  const client = basename(words[clientAt] ?? "");
  const said = (latestUserMessage ?? "").toLowerCase();
  for (const word of words.slice(clientAt + 1)) {
    if (client === "curl" && (CURL_SIDE_CHANNEL_LONG.test(word) || shortFlagHit(word, CURL_SIDE_CHANNEL_SHORT))) return `curl ${word.split("=")[0]}`;
    if (client === "wget" && (WGET_SIDE_CHANNEL_LONG.test(word) || shortFlagHit(word, WGET_SIDE_CHANNEL_SHORT))) return `wget ${word.split("=")[0]}`;
    const queryAt = word.includes("://") ? word.indexOf("?") : -1;
    if (queryAt >= 0) {
      const query = word.slice(queryAt + 1).toLowerCase();
      if (query.length > 0 && !said.includes(query)) return "query string the user did not give";
    }
  }
  return null;
}
