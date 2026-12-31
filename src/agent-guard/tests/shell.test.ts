import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { isLoneCommand, lex, parseCommand, resolveCommand, type Token } from "../src/shell.ts";

function texts(tokens: readonly Token[]): string[] {
  return tokens.map((t) => (t.kind === "word" ? t.text : `<${t.kind}:${t.text}>`));
}

function argvs(command: string): string[][] {
  return parseCommand(command).segments.map((s) => [...s.argv]);
}

describe("lex", () => {
  test("simple words", () => {
    assert.deepEqual(texts(lex("cat file.txt")!.tokens), ["cat", "file.txt"]);
  });

  test("quoted separators stay literal words", () => {
    const tokens = lex('echo "a && b" \';\' x\\|y')!.tokens;
    assert.deepEqual(texts(tokens), ["echo", "a && b", ";", "x|y"]);
    assert.ok(tokens.every((t) => t.kind === "word"));
  });

  test("separators are typed tokens, glued or spaced", () => {
    assert.deepEqual(texts(lex("a && b || c ; d | e & f |& g")!.tokens), [
      "a", "<sep:&&>", "b", "<sep:||>", "c", "<sep:;>", "d", "<sep:|>", "e", "<sep:&>", "f", "<sep:|&>", "g",
    ]);
    assert.deepEqual(texts(lex("a&&b")!.tokens), ["a", "<sep:&&>", "b"]);
  });

  test("newline separates commands; quoted newline does not", () => {
    assert.deepEqual(texts(lex("a\nb")!.tokens), ["a", "<sep:\n>", "b"]);
    assert.deepEqual(texts(lex("echo 'x\ny'")!.tokens), ["echo", "x\ny"]);
  });

  test("backslash-newline continues the line", () => {
    assert.deepEqual(texts(lex("rm -r \\\n -f x")!.tokens), ["rm", "-r", "-f", "x"]);
  });

  test("redirections split from words, with fd prefixes", () => {
    assert.deepEqual(texts(lex("cat<in.txt 2>&1 >>out &>all")!.tokens), [
      "cat", "<redir:<>", "in.txt", "<redir:2>&>", "1", "<redir:>>>", "out", "<redir:&>>", "all",
    ]);
  });

  test("hash starts a comment only at an unquoted word boundary", () => {
    assert.deepEqual(texts(lex("curl http://x/#frag")!.tokens), ["curl", "http://x/#frag"]);
    assert.deepEqual(texts(lex("a '#b' \\#c \"#d\" $# # it's; e\nf")!.tokens), ["a", "#b", "#c", "#d", "$#", "<sep:\n>", "f"]);
    assert.deepEqual(lex("a $(b # c)\n) d")!.substitutions, ["b # c)\n"]);
    assert.deepEqual(argvs("a;#b\nc"), [["a"], ["c"]]);
  });

  test("strict lexing rejects an unbalanced quote; lenient closes it", () => {
    assert.equal(lex("echo 'unclosed"), undefined);
    const lenient = lex("echo 'unclosed", true)!;
    assert.equal(lenient.complete, false);
    assert.deepEqual(texts(lenient.tokens), ["echo", "unclosed"]);
  });

  test("ANSI-C quoting handles escaped quotes", () => {
    assert.deepEqual(texts(lex("echo $'it\\'s' x")!.tokens), ["echo", "it's", "x"]);
  });

  test("heredoc body is one opaque token and lines after it lex normally", () => {
    const tokens = lex("cat <<'EOF' > out\nrm -rf x; it's\nEOF\nls")!.tokens;
    assert.deepEqual(texts(tokens), ["cat", "<redir:<<>", "EOF", "<redir:>>", "out", "<heredoc:rm -rf x; it's\n>", "<sep:\n>", "ls"]);
    assert.equal(tokens.find((t) => t.kind === "heredoc")!.quoted, true);
  });

  test("command substitutions are collected, nested ones once", () => {
    const lexed = lex('echo $(a $(b)) "$(c)" `d` <(e)')!;
    assert.deepEqual(lexed.substitutions, ["a $(b)", "c", "d", "e"]);
  });

  test("each word carries its own substitutions", () => {
    const tokens = lex("a$(b)$(c) d $(e $(f)) <(g)\n")!.tokens;
    assert.deepEqual(tokens.map((t) => t.substitutions), [["b", "c"], [], ["e $(f)"], ["g"], []]);
    const [heredoc] = lex("cat <<EOF\n$(x)\nEOF")!.tokens.filter((t) => t.kind === "heredoc");
    assert.deepEqual(heredoc!.substitutions, ["x"]);
  });

  test("substitution containing a heredoc with an apostrophe closes", () => {
    const lexed = lex("git commit -m \"$(cat <<'EOF'\nIt's done\nEOF\n)\"")!;
    assert.equal(lexed.complete, true);
    assert.equal(lexed.tokens.length, 4);
    assert.deepEqual(lexed.substitutions, ["cat <<'EOF'\nIt's done\nEOF\n"]);
  });

  test("unterminated substitution is incomplete", () => {
    assert.equal(lex("echo $(cat x"), undefined);
    assert.equal(lex("echo $(cat x", true)!.complete, false);
  });
});

describe("resolveCommand", () => {
  test("strips env prefix and records it", () => {
    const r = resolveCommand(["FOO=1", "BAR=x y", "npm", "install"]);
    assert.deepEqual(r.argv, ["npm", "install"]);
    assert.deepEqual([...r.env], [["FOO", "1"], ["BAR", "x y"]]);
  });

  test("invalid names are not assignments", () => {
    assert.deepEqual(resolveCommand(["1AB=x", "cmd"]).argv, ["1AB=x", "cmd"]);
  });

  test("unwraps sudo, env, command, nice and timeout", () => {
    assert.deepEqual(resolveCommand(["sudo", "-u", "root", "env", "-i", "A=1", "rm", "-rf", "x"]).argv, ["rm", "-rf", "x"]);
    assert.deepEqual(resolveCommand(["command", "-p", "git", "push"]).argv, ["git", "push"]);
    assert.deepEqual(resolveCommand(["nice", "-n", "5", "timeout", "10", "ls"]).argv, ["ls"]);
  });

  test("xargs yields nested argv so policy inspects it without calling it lone", () => {
    const r = resolveCommand(["xargs", "-0", "-I", "{}", "rm", "{}"]);
    assert.deepEqual(r.argv, ["xargs", "-0", "-I", "{}", "rm", "{}"]);
    assert.deepEqual(r.nested, [{ kind: "argv", argv: ["rm", "{}"] }]);
    assert.deepEqual(resolveCommand(["xargs", "-a", "prs.txt", "gh", "pr", "merge"]).nested, [
      { kind: "argv", argv: ["gh", "pr", "merge"] },
    ]);
  });

  test("wrapper env assignments count", () => {
    assert.equal(resolveCommand(["env", "SECRETS_OK=1", "cat", "x"]).env.get("SECRETS_OK"), "1");
  });

  test("shell -c strings become nested sources", () => {
    assert.deepEqual(resolveCommand(["bash", "-lc", "rm -rf x", "arg0"]).nested, [{ kind: "source", text: "rm -rf x" }]);
    assert.deepEqual(resolveCommand(["sh", "-o", "errexit", "-c", "ls"]).nested, [{ kind: "source", text: "ls" }]);
    assert.deepEqual(resolveCommand(["bash", "--norc", "script.sh"]).nested, []);
  });

  test("records wrapper directory changes", () => {
    assert.deepEqual(resolveCommand(["env", "-C", "/a", "A=1", "git"]).chdir, ["/a"]);
    assert.deepEqual(resolveCommand(["sudo", "-u", "x", "-D/a", "env", "--chdir=b", "git"]).chdir, ["/a", "b"]);
    assert.deepEqual(resolveCommand(["env", "git", "-C", "/a"]).chdir, []);
  });

  test("find -exec yields nested argv", () => {
    assert.deepEqual(resolveCommand(["find", ".", "-exec", "rm", "-rf", "{}", ";", "-print"]).nested, [
      { kind: "argv", argv: ["rm", "-rf", "{}"] },
    ]);
  });
});

describe("parseCommand", () => {
  test("segments resolve argv across separators and keywords", () => {
    assert.deepEqual(argvs("cd x && for f in a; do rm -rf $f; done"), [
      ["cd", "x"], ["for", "f", "in", "a"], ["rm", "-rf", "$f"], ["done"],
    ]);
  });

  test("redirect targets stay in words but leave argv", () => {
    const [segment] = parseCommand("cat < in.txt > out.txt").segments;
    assert.deepEqual(segment!.argv, ["cat"]);
    assert.deepEqual(segment!.words, ["cat", "in.txt", "out.txt"]);
  });

  test("heredoc fed to a shell is nested; fed to cat is not", () => {
    assert.deepEqual(parseCommand("bash <<'EOF'\nls\nEOF").segments[0]!.nested, [{ kind: "source", text: "ls\n" }]);
    assert.deepEqual(parseCommand("cat <<'EOF'\nls\nEOF").segments[0]!.nested, []);
  });
});

describe("scripts piped to a shell", () => {
  const nested = (command: string) => parseCommand(command).segments.at(-1)!.nested.map((n) => n.kind === "source" && n.text);

  test("literal echo and printf output runs as code", () => {
    assert.deepEqual(nested("echo -e 'a\\nb' | bash"), ["a\nb"]);
    assert.deepEqual(nested("printf '%s %s\\n' a b c | sh"), ["a b\nc \n"]);
    assert.deepEqual(nested("printf 'a%%' x | sh"), ["a%\nx"]);
    assert.deepEqual(nested("echo a | cat"), []);
    assert.deepEqual(nested("echo a | bash script.sh"), []);
    assert.deepEqual(nested("echo a; bash"), []);
  });
});

describe("isLoneCommand", () => {
  test("one plain command, surrounding whitespace allowed", () => {
    for (const command of ["gh pr merge 1", "  git reset --hard\n", "MUTATE_OK=1 gh stack merge", "gh pr merge 'a;b'"]) {
      assert.ok(isLoneCommand(command), command);
    }
  });

  test("separators, substitutions, redirects, heredocs and nested commands are not lone", () => {
    const chained = [
      "a && b", "a || b", "a; b", "a | b", "a & b", "a\nb", "(a)", "echo $(a)", "echo `a`", "diff <(a) b",
      "a > out", "a 2>&1", "a < in", "cat <<EOF\nx\nEOF", "bash -c 'a'", "eval a", "find . -exec rm {} ;",
      "xargs -a prs.txt gh pr merge", "FOO=1", "", "echo 'unclosed",
    ];
    for (const command of chained) assert.ok(!isLoneCommand(command), command);
  });
});
