/**
 * Conservative structural analysis of a bash command string.
 *
 * "simple" means one command with redirects and no control operators,
 * substitutions, subshells, groups, nested shells, eval-like builtins or
 * inline interpreter code. Anything the scanner cannot prove simple is
 * "compound". False positives only cost a retry; false negatives would let a
 * single approval cover hidden side effects.
 */
export type ShellShape =
  | { readonly kind: "simple"; readonly words: readonly string[] }
  | { readonly kind: "compound"; readonly reason: string };

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const EVAL_LIKE = new Set(["eval", "source", ".", "exec", "xargs", "sudo", "doas", "su", "parallel", "watch"]);
const INTERPRETERS = new Set([
  "python",
  "python2",
  "python3",
  "node",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
  "osascript",
  "lua",
  "awk",
  "gawk",
]);
const INLINE_CODE_FLAGS = new Set(["-c", "-e", "-E", "--eval", "-p", "--print", "-r", "--run"]);
const EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

function basename(word: string): string {
  const i = word.lastIndexOf("/");
  return i >= 0 ? word.slice(i + 1) : word;
}

function compound(reason: string): ShellShape {
  return { kind: "compound", reason };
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

  // Find the command word: skip leading VAR=value assignments.
  let cmdIndex = 0;
  while (cmdIndex < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[cmdIndex] ?? "")) cmdIndex += 1;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    const name = basename(word);
    if (word === "{" || word === "}") return compound("command group { }");
    if (SHELLS.has(name)) return compound(`nested shell ${name}`);
    if (EXEC_FLAGS.has(word)) return compound(`${word} runs further commands`);
    if (i >= cmdIndex && EVAL_LIKE.has(name) && (i === cmdIndex || name === "xargs")) {
      return compound(`${name} runs further commands`);
    }
    if (INTERPRETERS.has(name) && words.slice(i + 1).some((w) => INLINE_CODE_FLAGS.has(w))) {
      return compound(`inline ${name} code`);
    }
    if (INTERPRETERS.has(name) && (name === "awk" || name === "gawk")) {
      return compound("awk program");
    }
  }

  return { kind: "simple", words };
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
