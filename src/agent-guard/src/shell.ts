// POSIX-ish shell lexer and command model for the guard policies.
//
// Not a shell. It recovers enough structure for textual guards to reason per
// command: typed tokens keep quoted separators literal, `<`/`>` split from
// words so `cat<file` cannot hide a path, newlines and `( ) &` split commands,
// `#` at a word boundary starts a comment,
// heredoc bodies stay opaque data, and command substitutions (`$(...)`,
// backticks, `<(...)`) are returned as nested sources to analyse on their own.
//
// A command the lexer cannot close (unbalanced quote or substitution) is
// lexed again leniently - the open construct runs to end of input - and the
// result is marked incomplete so callers add raw-text fallback scans. A real
// shell refuses such a command with a syntax error, so lenient structure only
// has to be conservative, not exact.

export type TokenKind = "word" | "sep" | "redir" | "heredoc";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  /** word: any part was quoted. heredoc: delimiter was quoted (body is literal). */
  readonly quoted: boolean;
  /** Command substitutions this token runs, as source text. */
  readonly substitutions: readonly string[];
}

export interface LexResult {
  readonly tokens: readonly Token[];
  /** Command substitutions found at this level, as source text. */
  readonly substitutions: readonly string[];
  /** False when the lexer had to close an open quote or substitution at end of input. */
  readonly complete: boolean;
}

export type NestedCommand =
  | { readonly kind: "source"; readonly text: string }
  | { readonly kind: "argv"; readonly argv: readonly string[] };

export interface Segment {
  /** Every word, including redirect targets and env assignments, for textual scans. */
  readonly words: readonly string[];
  /** The command that runs: env prefix, redirects and known wrappers removed. */
  readonly argv: readonly string[];
  /** Env assignments from the prefix and from wrappers such as `env` and `sudo`. */
  readonly env: ReadonlyMap<string, string>;
  /** Heredoc and here-string bodies attached to this command. */
  readonly stdinBodies: readonly string[];
  /** Commands this one runs in turn: `bash -c`, `eval`, `find -exec`, `xargs`, a heredoc fed to a shell. */
  readonly nested: readonly NestedCommand[];
  /** Directories a wrapper changes to first (`env -C`, `sudo -D`), in order. */
  readonly chdir: readonly string[];
  /** Command substitutions in this command's words and heredocs, as source text. */
  readonly substitutions: readonly string[];
}

export interface ParsedCommand {
  readonly segments: readonly Segment[];
  readonly substitutions: readonly string[];
  readonly complete: boolean;
}

/** Levels of commands run by commands (`bash -c`, `$(...)`) that policies follow. */
export const MAX_NESTING = 8;

export const BB_COMMANDS: ReadonlySet<string> = new Set(["bb", "$BB_CLI", "${BB_CLI}"]);

class LexError extends Error {}

interface LexState {
  readonly src: string;
  i: number;
  readonly lenient: boolean;
  incomplete: boolean;
  /** >0 while scanning inside a substitution: nested ones are found when it is re-lexed. */
  substDepth: number;
  readonly substitutions: string[];
  /** Count of `substitutions` already attached to a token. */
  attached: number;
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
}

const REDIRECT_OPS = ["<<<", "<<-", "<<", "<&", "<>", "<", ">>", ">&", ">|", ">"] as const;
const ENV_ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const FD_PREFIX_RE = /^[0-9]+$/;

function sep(text: string): Token {
  return { kind: "sep", text, quoted: false, substitutions: [] };
}

function redir(text: string): Token {
  return { kind: "redir", text, quoted: false, substitutions: [] };
}

/** Substitutions recorded since the last token that could hold them. */
function takeSubstitutions(st: LexState): readonly string[] {
  // Inside a substitution nothing is recorded, and what is pending belongs to the outer word.
  if (st.substDepth > 0) return [];
  const taken = st.substitutions.slice(st.attached);
  st.attached = st.substitutions.length;
  return taken;
}

function unterminated(st: LexState, what: string): void {
  if (!st.lenient) throw new LexError(`unterminated ${what}`);
  st.incomplete = true;
  st.i = st.src.length;
}

function readSingle(st: LexState): string {
  const end = st.src.indexOf("'", st.i);
  if (end === -1) {
    const rest = st.src.slice(st.i);
    unterminated(st, "single quote");
    return rest;
  }
  const text = st.src.slice(st.i, end);
  st.i = end + 1;
  return text;
}

const ANSI_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v", e: "\x1b", E: "\x1b",
};

function readAnsiC(st: LexState): string {
  let out = "";
  const src = st.src;
  while (st.i < src.length) {
    const ch = src[st.i]!;
    if (ch === "'") {
      st.i += 1;
      return out;
    }
    if (ch === "\\" && st.i + 1 < src.length) {
      const next = src[st.i + 1]!;
      out += ANSI_ESCAPES[next] ?? next;
      st.i += 2;
      continue;
    }
    out += ch;
    st.i += 1;
  }
  unterminated(st, "$' quote");
  return out;
}

function record(st: LexState, text: string): void {
  if (st.substDepth === 0) st.substitutions.push(text);
}

/** Scan `$(...)` from just after `$(`; returns the inner source. */
function readSubstitution(st: LexState): string {
  const start = st.i;
  st.substDepth += 1;
  const closed = lexUntil(st, true).closed;
  st.substDepth -= 1;
  const text = st.src.slice(start, closed ? st.i - 1 : st.i);
  record(st, text);
  return text;
}

/** Scan a backtick substitution from just after the opening backtick. */
function readBacktick(st: LexState): string {
  const src = st.src;
  let inner = "";
  while (st.i < src.length) {
    const ch = src[st.i]!;
    if (ch === "`") {
      st.i += 1;
      record(st, inner);
      return inner;
    }
    if (ch === "\\" && st.i + 1 < src.length) {
      const next = src[st.i + 1]!;
      inner += next === "`" || next === "\\" || next === "$" ? next : ch + next;
      st.i += 2;
      continue;
    }
    inner += ch;
    st.i += 1;
  }
  unterminated(st, "backtick");
  record(st, inner);
  return inner;
}

function readDouble(st: LexState): string {
  const src = st.src;
  let out = "";
  while (st.i < src.length) {
    const ch = src[st.i]!;
    if (ch === '"') {
      st.i += 1;
      return out;
    }
    if (ch === "\\" && st.i + 1 < src.length) {
      const next = src[st.i + 1]!;
      if (next === "\n") {
        st.i += 2;
        continue;
      }
      out += '$`"\\'.includes(next) ? next : ch + next;
      st.i += 2;
      continue;
    }
    if (ch === "$" && src[st.i + 1] === "(") {
      st.i += 2;
      out += "$(" + readSubstitution(st) + ")";
      continue;
    }
    if (ch === "`") {
      st.i += 1;
      out += "`" + readBacktick(st) + "`";
      continue;
    }
    out += ch;
    st.i += 1;
  }
  unterminated(st, "double quote");
  return out;
}

/** Record `$(...)` and backtick substitutions inside an expanding heredoc body. */
function scanExpansions(parent: LexState, body: string): void {
  if (parent.substDepth > 0) return;
  const st: LexState = {
    src: body,
    i: 0,
    lenient: parent.lenient,
    incomplete: false,
    substDepth: 0,
    substitutions: parent.substitutions,
    attached: 0,
  };
  while (st.i < body.length) {
    const ch = body[st.i]!;
    if (ch === "\\") st.i += 2;
    else if (ch === "$" && body[st.i + 1] === "(") {
      st.i += 2;
      readSubstitution(st);
    } else if (ch === "`") {
      st.i += 1;
      readBacktick(st);
    } else st.i += 1;
  }
  if (st.incomplete) parent.incomplete = true;
}

function readHeredocs(st: LexState, pending: PendingHeredoc[], tokens: Token[]): void {
  const src = st.src;
  for (const doc of pending) {
    let body = "";
    while (st.i < src.length) {
      const nl = src.indexOf("\n", st.i);
      const lineEnd = nl === -1 ? src.length : nl;
      const raw = src.slice(st.i, lineEnd);
      st.i = nl === -1 ? src.length : nl + 1;
      const line = doc.stripTabs ? raw.replace(/^\t+/, "") : raw;
      if (line === doc.delimiter) break;
      body += line + "\n";
    }
    if (!doc.quoted) scanExpansions(st, body);
    tokens.push({ kind: "heredoc", text: body, quoted: doc.quoted, substitutions: takeSubstitutions(st) });
  }
  pending.length = 0;
}

/**
 * Lex until end of input, or (inSubst) until the `)` closing a substitution.
 * `closed` reports whether that `)` was found.
 */
function lexUntil(st: LexState, inSubst: boolean): { tokens: Token[]; closed: boolean } {
  const src = st.src;
  const tokens: Token[] = [];
  const pending: PendingHeredoc[] = [];
  let word = "";
  let inWord = false;
  let wordQuoted = false;
  let expectDelimiter: { stripTabs: boolean } | undefined;
  let depth = 0;

  const pushWord = (): void => {
    if (!inWord) return;
    if (expectDelimiter) {
      pending.push({ delimiter: word, quoted: wordQuoted, stripTabs: expectDelimiter.stripTabs });
      expectDelimiter = undefined;
    }
    tokens.push({ kind: "word", text: word, quoted: wordQuoted, substitutions: takeSubstitutions(st) });
    word = "";
    inWord = false;
    wordQuoted = false;
  };

  while (st.i < src.length) {
    const ch = src[st.i]!;
    const next = src[st.i + 1];

    if (ch === " " || ch === "\t" || ch === "\r") {
      pushWord();
      st.i += 1;
    } else if (ch === "\n") {
      pushWord();
      st.i += 1;
      readHeredocs(st, pending, tokens);
      tokens.push(sep("\n"));
    } else if (ch === "#" && !inWord) {
      const end = src.indexOf("\n", st.i);
      st.i = end === -1 ? src.length : end;
    } else if (ch === "\\") {
      if (next === "\n") st.i += 2;
      else if (next === undefined) st.i += 1;
      else {
        word += next;
        inWord = true;
        wordQuoted = true;
        st.i += 2;
      }
    } else if (ch === "'") {
      st.i += 1;
      word += readSingle(st);
      inWord = true;
      wordQuoted = true;
    } else if (ch === '"') {
      st.i += 1;
      word += readDouble(st);
      inWord = true;
      wordQuoted = true;
    } else if (ch === "`") {
      st.i += 1;
      word += "`" + readBacktick(st) + "`";
      inWord = true;
    } else if (ch === "$" && next === "'") {
      st.i += 2;
      word += readAnsiC(st);
      inWord = true;
      wordQuoted = true;
    } else if (ch === "$" && next === '"') {
      st.i += 2;
      word += readDouble(st);
      inWord = true;
      wordQuoted = true;
    } else if (ch === "$" && next === "(") {
      st.i += 2;
      word += "$(" + readSubstitution(st) + ")";
      inWord = true;
    } else if ((ch === "<" || ch === ">") && next === "(") {
      // Process substitution: a word whose content runs as a command.
      pushWord();
      st.i += 2;
      const inner = readSubstitution(st);
      tokens.push({ kind: "word", text: `${ch}(${inner})`, quoted: false, substitutions: takeSubstitutions(st) });
    } else if (ch === "(" || ch === ")") {
      pushWord();
      st.i += 1;
      if (inSubst && ch === ")" && depth === 0) {
        if (pending.length > 0) readHeredocs(st, pending, tokens);
        return { tokens, closed: true };
      }
      if (inSubst) depth += ch === "(" ? 1 : -1;
      tokens.push(sep(ch));
    } else if (ch === ";") {
      pushWord();
      const op = next === ";" ? ";;" : ";";
      st.i += op.length;
      tokens.push(sep(op));
    } else if (ch === "&") {
      pushWord();
      if (next === "&") {
        st.i += 2;
        tokens.push(sep("&&"));
      } else if (next === ">") {
        const op = src[st.i + 2] === ">" ? "&>>" : "&>";
        st.i += op.length;
        tokens.push(redir(op));
      } else {
        st.i += 1;
        tokens.push(sep("&"));
      }
    } else if (ch === "|") {
      pushWord();
      const op = next === "|" ? "||" : next === "&" ? "|&" : "|";
      st.i += op.length;
      tokens.push(sep(op));
    } else if (ch === "<" || ch === ">") {
      let prefix = "";
      if (inWord && !wordQuoted && FD_PREFIX_RE.test(word)) {
        prefix = word;
        word = "";
        inWord = false;
      } else pushWord();
      const op = REDIRECT_OPS.find((candidate) => src.startsWith(candidate, st.i))!;
      st.i += op.length;
      tokens.push(redir(prefix + op));
      if (op === "<<" || op === "<<-") expectDelimiter = { stripTabs: op === "<<-" };
    } else {
      word += ch;
      inWord = true;
      st.i += 1;
    }
  }

  pushWord();
  if (pending.length > 0) readHeredocs(st, pending, tokens);
  if (inSubst) unterminated(st, "$(");
  return { tokens, closed: false };
}

/** Lex a command. Strict mode returns undefined for unbalanced input. */
export function lex(source: string, lenient = false): LexResult | undefined {
  const st: LexState = {
    src: source,
    i: 0,
    lenient,
    incomplete: false,
    substDepth: 0,
    substitutions: [],
    attached: 0,
  };
  try {
    const { tokens } = lexUntil(st, false);
    return { tokens, substitutions: st.substitutions, complete: !st.incomplete };
  } catch (error) {
    if (error instanceof LexError) return undefined;
    throw error;
  }
}

/** Final path component, so `/bin/rm` and `rm` name the same command. */
export function commandName(word: string | undefined): string {
  if (word === undefined) return "";
  const slash = word.lastIndexOf("/");
  return slash === -1 ? word : word.slice(slash + 1);
}

export function isEnvAssignment(word: string): boolean {
  return ENV_ASSIGNMENT_RE.test(word);
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);
const SHELL_VALUE_OPTS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const PREFIX_KEYWORDS = new Set([
  "!", "{", "}", "then", "do", "else", "elif", "if", "while", "until", "nohup", "time",
  "command", "builtin", "exec",
]);

interface WrapperSpec {
  readonly short: ReadonlySet<string>;
  readonly long: ReadonlySet<string>;
  /** Positional operands the wrapper consumes before the command (timeout's duration). */
  readonly operands: number;
}

const WRAPPERS: ReadonlyMap<string, WrapperSpec> = new Map([
  ["sudo", {
    short: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-T", "-U"]),
    long: new Set(["--user", "--group", "--close-from", "--chdir", "--host", "--prompt", "--role", "--type", "--command-timeout", "--other-user"]),
    operands: 0,
  }],
  ["doas", { short: new Set(["-u", "-C"]), long: new Set(), operands: 0 }],
  ["nice", { short: new Set(["-n"]), long: new Set(["--adjustment"]), operands: 0 }],
  ["timeout", { short: new Set(["-s", "-k"]), long: new Set(["--signal", "--kill-after"]), operands: 1 }],
  ["stdbuf", { short: new Set(["-i", "-o", "-e"]), long: new Set(["--input", "--output", "--error"]), operands: 0 }],
  ["exec", { short: new Set(["-a"]), long: new Set(), operands: 0 }],
]);

const CHDIR_FLAGS: ReadonlyMap<string, readonly [string, string]> = new Map([
  ["sudo", ["-D", "--chdir"]],
  ["env", ["-C", "--chdir"]],
]);

/** Directory a wrapper's option word changes to: `-C dir`, `-Cdir`, `--chdir dir` or `--chdir=dir`. */
function wrapperChdir(wrapper: string, word: string, next: string | undefined): string | undefined {
  const flags = CHDIR_FLAGS.get(wrapper);
  if (!flags) return undefined;
  const [short, long] = flags;
  if (word === short || word === long) return next;
  if (word.startsWith(`${long}=`)) return word.slice(long.length + 1);
  return word.startsWith(short) ? word.slice(short.length) : undefined;
}

const XARGS_SPEC: WrapperSpec = {
  short: new Set(["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s"]),
  long: new Set(["--arg-file", "--delimiter", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]),
  operands: 0,
};

/** Index of the first word after a wrapper's options. */
function skipOptions(words: readonly string[], start: number, spec: WrapperSpec): number {
  let j = start;
  while (j < words.length) {
    const word = words[j]!;
    if (word === "--") return j + 1;
    if (!word.startsWith("-") || word === "-") break;
    if (word.startsWith("--")) j += !word.includes("=") && spec.long.has(word) ? 2 : 1;
    else j += word.length === 2 && spec.short.has(word) ? 2 : 1;
  }
  return Math.min(j + spec.operands, words.length);
}

interface Resolved {
  readonly argv: string[];
  readonly env: Map<string, string>;
  readonly nested: NestedCommand[];
  /** A shell with no -c string and no script operand: it runs its stdin. */
  readonly shellReadsStdin: boolean;
  readonly chdir: readonly string[];
}

/** Strip env prefixes and known wrappers to reach the command that runs. */
export function resolveCommand(words: readonly string[]): Resolved {
  const env = new Map<string, string>();
  const nested: NestedCommand[] = [];
  const chdir: string[] = [];
  let i = 0;
  let shellReadsStdin = false;

  for (let guard = 0; guard <= words.length; guard += 1) {
    while (i < words.length) {
      const match = ENV_ASSIGNMENT_RE.exec(words[i]!);
      if (!match) break;
      env.set(match[1]!, match[2]!);
      i += 1;
    }
    if (i >= words.length) break;
    const name = commandName(words[i]);
    const wrapper = WRAPPERS.get(name);

    if (wrapper) {
      const end = skipOptions(words, i + 1, wrapper);
      for (let j = i + 1; j < end; j += 1) {
        const dir = wrapperChdir(name, words[j]!, words[j + 1]);
        if (dir !== undefined) chdir.push(dir);
      }
      i = end;
    } else if (PREFIX_KEYWORDS.has(name)) {
      i += 1;
      while (i < words.length && words[i]!.startsWith("-") && words[i] !== "-") {
        if (words[i] === "--") {
          i += 1;
          break;
        }
        i += 1;
      }
    } else if (name === "function") {
      // `function name {`: the body's first command follows the name.
      i += 2;
    } else if (name === "env") {
      i += 1;
      while (i < words.length) {
        const word = words[i]!;
        if (word === "--") {
          i += 1;
          break;
        }
        if (!word.startsWith("-") || word === "-") break;
        const split = word === "-S" || word === "--split-string"
          ? words[i + 1]
          : word.startsWith("--split-string=")
            ? word.slice("--split-string=".length)
            : word.startsWith("-S") && !word.startsWith("--")
              ? word.slice(2)
              : undefined;
        if (split !== undefined) {
          const rest = words.slice(word === "-S" || word === "--split-string" ? i + 2 : i + 1);
          nested.push({ kind: "source", text: [split, ...rest].join(" ") });
          return { argv: [], env, nested, shellReadsStdin, chdir };
        }
        const dir = wrapperChdir(name, word, words[i + 1]);
        if (dir !== undefined) chdir.push(dir);
        i += ["-u", "-C", "--unset", "--chdir"].includes(word) ? 2 : 1;
      }
    } else if (name === "xargs") {
      const target = words.slice(skipOptions(words, i + 1, XARGS_SPEC));
      if (target.length > 0) nested.push({ kind: "argv", argv: target });
      break;
    } else if (name === "eval") {
      nested.push({ kind: "source", text: words.slice(i + 1).join(" ") });
      break;
    } else if (name === "su") {
      // su [-] [user] -c command: the command flag can follow the user.
      for (let j = i + 1; j < words.length; j += 1) {
        const word = words[j]!;
        if (word.startsWith("--command=")) nested.push({ kind: "source", text: word.slice(10) });
        else if ((word === "-c" || word === "--command") && j + 1 < words.length) {
          nested.push({ kind: "source", text: words[j + 1]! });
        }
      }
      break;
    } else if (SHELLS.has(name)) {
      let j = i + 1;
      let command: string | undefined;
      let hasCommandFlag = false;
      while (j < words.length) {
        const word = words[j]!;
        if (word === "--" || word === "-") {
          j += 1;
          break;
        }
        if (word.startsWith("--command=")) {
          command = word.slice("--command=".length);
          hasCommandFlag = true;
          j += 1;
          break;
        }
        if (word === "--command") {
          hasCommandFlag = true;
          j += 1;
          break;
        }
        if (!word.startsWith("-") && !word.startsWith("+")) break;
        if (SHELL_VALUE_OPTS.has(word)) {
          j += 2;
          continue;
        }
        if (!word.startsWith("--") && word.slice(1).includes("c")) hasCommandFlag = true;
        j += 1;
      }
      if (hasCommandFlag) {
        command ??= words.slice(j).find((word) => !word.startsWith("-"));
        if (command !== undefined) nested.push({ kind: "source", text: command });
      } else if (j >= words.length) shellReadsStdin = true;
      break;
    } else break;
  }

  const argv = words.slice(i);
  if (commandName(argv[0]) === "find") nested.push(...findExecCommands(argv));
  return { argv, env, nested, shellReadsStdin, chdir };
}

const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

function findExecCommands(argv: readonly string[]): NestedCommand[] {
  const out: NestedCommand[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    if (!FIND_EXEC.has(argv[i]!)) continue;
    let end = i + 1;
    while (end < argv.length && argv[end] !== ";" && argv[end] !== "+") end += 1;
    out.push({ kind: "argv", argv: argv.slice(i + 1, end) });
    i = end;
  }
  return out;
}

const MAX_LITERAL_OUTPUT = 1024 * 1024;

function decodeEscapes(text: string): string {
  return text.replace(/\\([nt\\])/g, (_, ch: string) => (ch === "n" ? "\n" : ch === "t" ? "\t" : "\\"));
}

/** What `echo`, `printf` or `cat <<EOF` writes, as far as its literal words show. */
function literalOutput(segment: Segment): string | undefined {
  const name = commandName(segment.argv[0]);
  if (name === "cat") return segment.stdinBodies.length > 0 ? segment.stdinBodies.join("\n") : undefined;
  if (name === "echo") {
    let first = 1;
    while (/^-[neE]+$/.test(segment.argv[first] ?? "")) first += 1;
    return decodeEscapes(segment.argv.slice(first).join(" "));
  }
  if (name !== "printf") return undefined;
  const [format = "", ...args] = segment.argv.slice(segment.argv[1] === "--" ? 2 : 1);
  let out = "";
  let used = 0;
  let before: number;
  do {
    before = used;
    out += format.replace(/%%|%[-+ #0-9.]*[A-Za-z]/g, (spec) => (spec === "%%" ? "%" : args[used++] ?? ""));
  } while (used > before && used < args.length && out.length < MAX_LITERAL_OUTPUT);
  return decodeEscapes([out, ...args.slice(used)].join("\n"));
}

/** Build a segment from one separator-free token group; `pipedFrom` is the command piped into it. */
export function buildSegment(tokens: readonly Token[], pipedFrom?: Segment): Segment {
  const words: string[] = [];
  const plain: string[] = [];
  const stdinBodies: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind === "word") {
      words.push(token.text);
      plain.push(token.text);
    } else if (token.kind === "heredoc") {
      stdinBodies.push(token.text);
    } else if (token.kind === "redir") {
      const target = tokens[i + 1];
      if (target?.kind === "word") {
        words.push(target.text);
        i += 1;
        // A heredoc delimiter is not data; a here-string is the command's stdin.
        if (token.text.endsWith("<<<")) stdinBodies.push(target.text);
      }
    }
  }
  const { shellReadsStdin, ...resolved } = resolveCommand(plain);
  const nested = [...resolved.nested];
  if (shellReadsStdin) {
    for (const body of stdinBodies) nested.push({ kind: "source", text: body });
    const piped = pipedFrom && literalOutput(pipedFrom);
    if (piped) nested.push({ kind: "source", text: piped });
  }
  return { ...resolved, words, stdinBodies, nested, substitutions: tokens.flatMap((token) => token.substitutions) };
}

/** Segment for an argv that a wrapper runs directly (find -exec). */
export function segmentFromArgv(argv: readonly string[]): Segment {
  return buildSegment(argv.map((text) => ({ kind: "word", text, quoted: true, substitutions: [] })));
}

/** Lex a command, falling back to lenient lexing. */
export function lexCommand(source: string): LexResult {
  return lex(source) ?? lex(source, true)!;
}

export function isPipe(token: Token | undefined): boolean {
  return token?.kind === "sep" && (token.text === "|" || token.text === "|&");
}

/** Parse a command into segments split at every separator. */
export function parseCommand(source: string): ParsedCommand {
  const { tokens, substitutions, complete } = lexCommand(source);
  const segments: Segment[] = [];
  let start = 0;
  let piped = false;
  for (let i = 0; i <= tokens.length; i += 1) {
    const token = tokens[i];
    if (token && token.kind !== "sep") continue;
    if (i > start) {
      const pipedFrom = piped ? segments.findLast((segment) => segment.argv.length > 0) : undefined;
      segments.push(buildSegment(tokens.slice(start, i), pipedFrom));
      piped = false;
    }
    // A newline or `(` after `|` keeps the next command on the pipe.
    if (isPipe(token)) piped = true;
    else if (token?.text !== "\n" && token?.text !== "(") piped = false;
    start = i + 1;
  }
  return { segments, substitutions, complete };
}

export function mergeEnv(
  outer: ReadonlyMap<string, string>,
  inner: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  if (outer.size === 0) return inner;
  if (inner.size === 0) return outer;
  return new Map([...outer, ...inner]);
}

/** Quote a word so a POSIX shell reads it back unchanged. */
export function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * One plain command: no separators, substitutions, redirects, heredocs or
 * nested commands (`bash -c`, `eval`, `find -exec`, `xargs`). Approval prompts
 * show the command as typed, so only a lone command can be approved for what
 * it is.
 */
export function isLoneCommand(source: string): boolean {
  const lexed = lex(source.trim());
  if (!lexed || lexed.substitutions.length > 0) return false;
  if (lexed.tokens.some((token) => token.kind !== "word")) return false;
  const segment = buildSegment(lexed.tokens);
  return segment.argv.length > 0 && segment.nested.length === 0;
}
