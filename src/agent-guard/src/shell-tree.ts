// Control-flow tree over lexed shell tokens.
//
// parseCommand() in shell.ts splits a source at every separator, which is
// enough for rules that judge one command at a time. Rules that need to know
// what ran before a command (did `git pull` succeed, which directory is this)
// read this tree instead. It never fails: stray terminators are skipped, so
// unbalanced input still yields every command.

import { buildSegment, isPipe, lexCommand, type Segment, type Token } from "./shell.ts";

export type ShellNode =
  | { readonly kind: "simple"; readonly segment: Segment }
  | { readonly kind: "list"; readonly items: readonly ShellNode[] }
  | { readonly kind: "background" | "not" | "subshell"; readonly body: ShellNode }
  | { readonly kind: "and" | "or"; readonly left: ShellNode; readonly right: ShellNode }
  | { readonly kind: "pipeline"; readonly parts: readonly ShellNode[] }
  | { readonly kind: "if"; readonly condition: ShellNode; readonly body: ShellNode; readonly otherwise: ShellNode | undefined }
  /** `for`, `select`, `while` and `until`: `head` is the word list or the condition. */
  | { readonly kind: "loop"; readonly head: ShellNode; readonly body: ShellNode }
  | { readonly kind: "case"; readonly head: ShellNode; readonly arms: readonly ShellNode[] }
  | { readonly kind: "function"; readonly name: string; readonly body: ShellNode };

export interface ShellTree {
  readonly root: ShellNode;
  /** True when compound commands nest past MAX_DEPTH and were flattened. */
  readonly tooDeep: boolean;
}

const MAX_DEPTH = 100;
const TERMINATORS: ReadonlySet<string> = new Set(["then", "elif", "else", "fi", "do", "done", "esac", "}"]);

class TreeParser {
  private readonly tokens: readonly Token[];
  private i = 0;
  private depth = 0;
  private last: Segment | undefined;
  private pipedFrom: Segment | undefined;
  tooDeep = false;

  constructor(tokens: readonly Token[]) {
    this.tokens = tokens;
  }

  program(): ShellNode {
    const items: ShellNode[] = [];
    while (this.i < this.tokens.length) {
      items.push(this.list());
      // list() stops only at a terminator, which is stray at top level.
      this.i += 1;
    }
    return { kind: "list", items };
  }

  private isSep(...texts: readonly string[]): boolean {
    const token = this.tokens[this.i];
    return token?.kind === "sep" && texts.includes(token.text);
  }

  private skipSeps(...texts: readonly string[]): void {
    while (this.isSep(...texts)) this.i += 1;
  }

  /** The unquoted word at the cursor, which is where a keyword would be. */
  private word(): string {
    const token = this.tokens[this.i];
    return token?.kind === "word" && !token.quoted ? token.text : "";
  }

  private accept(keyword: string): boolean {
    if (this.word() !== keyword) return false;
    this.i += 1;
    return true;
  }

  private list(): ShellNode {
    const items: ShellNode[] = [];
    for (;;) {
      this.skipSeps(";", "\n", "&");
      if (this.i >= this.tokens.length || this.isSep(")", ";;") || TERMINATORS.has(this.word())) break;
      const item = this.andOr();
      items.push(this.isSep("&") ? { kind: "background", body: item } : item);
    }
    return { kind: "list", items };
  }

  private andOr(): ShellNode {
    let left = this.pipeline();
    while (this.isSep("&&", "||")) {
      const kind = this.isSep("&&") ? "and" : "or";
      this.i += 1;
      this.skipSeps("\n");
      left = { kind, left, right: this.pipeline() };
    }
    return left;
  }

  private pipeline(): ShellNode {
    let negated = false;
    while (this.accept("!")) negated = !negated;
    const parts = [this.command()];
    while (isPipe(this.tokens[this.i])) {
      this.i += 1;
      this.skipSeps("\n");
      this.pipedFrom = this.last;
      parts.push(this.command());
    }
    const body: ShellNode = parts.length === 1 ? parts[0]! : { kind: "pipeline", parts };
    return negated ? { kind: "not", body } : body;
  }

  private command(): ShellNode {
    if (this.accept("time")) this.accept("-p");
    if (this.depth >= MAX_DEPTH) {
      this.tooDeep = true;
      // Consume the opening token so flattening always advances.
      this.i += 1;
      return this.simpleCommand();
    }
    this.depth += 1;
    const compound = this.compound();
    this.depth -= 1;
    if (!compound) return this.simpleCommand();
    // Redirects on a compound command can still run substitutions.
    const start = this.i;
    while (this.i < this.tokens.length && this.tokens[this.i]!.kind !== "sep") this.i += 1;
    const trailing = this.tokens.slice(start, this.i);
    return trailing.some((token) => token.substitutions.length > 0)
      ? { kind: "and", left: compound, right: this.simple(trailing) }
      : compound;
  }

  private compound(): ShellNode | undefined {
    if (this.isSep("(")) {
      this.i += 1;
      const body = this.list();
      if (this.isSep(")")) this.i += 1;
      return { kind: "subshell", body };
    }
    if (this.accept("{")) {
      const body = this.list();
      this.accept("}");
      return body;
    }
    if (this.accept("if")) return this.ifTail();
    if (this.accept("while") || this.accept("until")) return this.loopTail(this.list());
    if (this.accept("for") || this.accept("select")) return this.loopTail(this.head("do", "{"));
    if (this.accept("case")) return this.caseTail();
    if (this.accept("function")) {
      const name = this.word();
      this.i += 1;
      return this.functionTail(name);
    }
    return undefined;
  }

  /** Skip to one of the keywords, keeping only the substitutions on the way. */
  private head(...until: readonly string[]): ShellNode {
    const start = this.i;
    while (this.i < this.tokens.length && !until.includes(this.word())) this.i += 1;
    const substitutions = this.tokens.slice(start, this.i).flatMap((token) => token.substitutions);
    return this.simple([{ kind: "heredoc", text: "", quoted: true, substitutions }]);
  }

  private ifTail(): ShellNode {
    const condition = this.list();
    this.accept("then");
    const body = this.list();
    if (this.accept("elif")) return { kind: "if", condition, body, otherwise: this.ifTail() };
    const otherwise = this.accept("else") ? this.list() : undefined;
    this.accept("fi");
    return { kind: "if", condition, body, otherwise };
  }

  private loopTail(head: ShellNode): ShellNode {
    if (!this.accept("do")) this.accept("{");
    const body = this.list();
    if (!this.accept("done")) this.accept("}");
    return { kind: "loop", head, body };
  }

  private caseTail(): ShellNode {
    const head = this.head("in");
    this.accept("in");
    const arms: ShellNode[] = [];
    for (;;) {
      this.skipSeps("\n", ";;", ";", "&", "(");
      if (this.i >= this.tokens.length || this.accept("esac")) return { kind: "case", head, arms };
      while (this.i < this.tokens.length && !this.isSep(")")) this.i += 1;
      this.i += 1;
      arms.push(this.list());
    }
  }

  private functionTail(name: string): ShellNode {
    this.skipSeps("(", ")", "\n");
    return { kind: "function", name, body: this.command() };
  }

  private simpleCommand(): ShellNode {
    const tokens: Token[] = [];
    for (let token = this.tokens[this.i]; token; token = this.tokens[this.i]) {
      if (token.kind !== "sep") {
        tokens.push(token);
        this.i += 1;
        continue;
      }
      if (token.text !== "(") break;
      const previous = tokens.at(-1);
      const next = this.tokens[this.i + 1];
      if (previous?.kind === "word" && /^\w+\+?=$/.test(previous.text)) tokens.push(this.arrayItems());
      else if (tokens.length === 1 && previous && next?.kind === "sep" && next.text === ")") {
        return this.functionTail(previous.text);
      } else break;
    }
    return this.simple(tokens);
  }

  /** `name=(a b)`: the items are data, so only their substitutions run. */
  private arrayItems(): Token {
    const start = this.i;
    while (this.i < this.tokens.length && !this.isSep(")")) this.i += 1;
    const substitutions = this.tokens.slice(start, this.i).flatMap((token) => token.substitutions);
    this.i += 1;
    return { kind: "heredoc", text: "", quoted: true, substitutions };
  }

  private simple(tokens: readonly Token[]): ShellNode {
    const segment = buildSegment(tokens, this.pipedFrom);
    this.pipedFrom = undefined;
    if (segment.argv.length > 0) this.last = segment;
    return { kind: "simple", segment };
  }
}

export function parseShellTree(source: string): ShellTree {
  const parser = new TreeParser(lexCommand(source).tokens);
  const root = parser.program();
  return { root, tooDeep: parser.tooDeep };
}
