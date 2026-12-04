// Per-rule tests: reasons, hatches and checks in isolation from other rules.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { checkDestructive } from "../src/destructive.ts";
import {
  checkGithub,
  graphqlDocMutates,
  graphqlQueryDoc,
  IMPLICIT_WRITE,
  isPrMerge,
  MERGE,
  PROTECTION,
  scanRawGithub,
} from "../src/github.ts";
import { decide, strongest, type Decision } from "../src/policy.ts";
import { parseCommand } from "../src/shell.ts";
import { checkPreferPnpm, checkSupplyChain } from "../src/supply-chain.ts";
import { fixtureOptions } from "./helpers.ts";

function gh(command: string, cover = false): ReturnType<typeof checkGithub> {
  const decisions: Decision[] = [];
  for (const segment of parseCommand(command).segments) {
    const d = checkGithub(segment.argv, segment.env, cover);
    if (d) decisions.push(d);
  }
  const result = strongest(decisions);
  return result.kind === "deny" ? result : undefined;
}

function argv(command: string): readonly string[] {
  return parseCommand(command).segments[0]!.argv;
}

describe("destructive", () => {
  test("force-push reason steers to lease or the user", () => {
    assert.match(checkDestructive(argv("git push -f"))!.reason, /force-with-lease/);
  });
  test("rm reason names trash", () => {
    assert.match(checkDestructive(argv("rm -rf x"))!.reason, /trash/);
  });
  test("sweep reason names explicit paths", () => {
    assert.match(checkDestructive(argv("git add -A"))!.reason, /explicit paths/);
  });
  test("destructive denials carry no bypass", () => {
    assert.equal(checkDestructive(argv("git push -f"))!.bypass, undefined);
  });

  const bypassBlocked = [
    "git commit --no-verify -m x",
    "git commit -n -m x",
    "git commit -anm x",
    "dotfiles commit --no-verify -m x",
    "git -C . push --no-verify",
    "git merge --no-verify feature",
    "git commit-tree HEAD^{tree} -m x",
    "git -c core.hooksPath=/dev/null commit -m x",
    "git -ccore.hooksPath=/dev/null commit -m x",
    "git --config-env=core.hooksPath=X commit -m x",
    "git config core.hooksPath /dev/null",
    "git config --local --unset core.hooksPath",
    "HK=0 git commit -m x",
    "HUSKY=0 git commit -m x",
    "HK_SKIP_STEPS=gitleaks git commit -m x",
    "HK_SKIP_HOOK=pre-commit dotfiles commit -m x",
    "env HK=0 git commit -m x",
    "HK_SKIP_STEPS=nix-eval dhk check",
  ];
  for (const command of bypassBlocked) {
    test(`blocks hook bypass: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny");
      assert.equal(d.policy, "git_hook_bypass");
      assert.equal(d.bypass, undefined);
    });
  }

  const bypassAllowed = [
    "grep -n pattern file.ts",
    "git log -n 5",
    "git diff -n",
    'git commit -m "never use --no-verify"',
    'git commit -m "-n"',
    'git commit -m"fix -n handling"',
    "git config core.hooksPath",
    "git config --get core.hooksPath",
    "git config --local core.hooksPath",
    "git config user.name Alice",
  ];
  for (const command of bypassAllowed) {
    test(`allows non-bypass: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass");
    });
  }

  const wipeAsked = [
    "git reset --hard",
    "git reset --hard HEAD~3",
    "git reset --merge",
    "dotfiles reset --hard",
    "git clean -fd",
    "git clean -fdx",
    "git clean --force",
    "git checkout -- .",
    "git checkout HEAD -- .",
    "git checkout .",
    "git checkout -f main",
    "git restore .",
    "git restore --staged --worktree .",
    "git restore -- .",
    "git stash drop",
    "git stash clear",
  ];
  for (const command of wipeAsked) {
    test(`asks on worktree wipe: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "ask");
      assert.equal(d.policy, "worktree_wipe");
      assert.match(d.reason, /WIPE_OK=1/);
    });
    test(`WIPE_OK=1 bypasses worktree wipe: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command: `WIPE_OK=1 ${command}` }, fixtureOptions()).kind, "pass");
    });
  }

  test("dotfiles clean -fdx is hard-denied with no WIPE_OK bypass", () => {
    for (const command of ["dotfiles clean -fdx", "WIPE_OK=1 dotfiles clean -fd"]) {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny");
      assert.equal(d.policy, "destructive");
      assert.equal(d.bypass, undefined);
    }
  });

  const wipeAllowed = [
    "git reset --soft HEAD~1",
    "git reset HEAD src/foo.ts",
    "git clean -n",
    "git clean -fdn",
    "git clean --dry-run -fdx",
    "dotfiles clean -n",
    "git checkout main",
    "git checkout -b feat/new",
    "git checkout -- src/foo.ts",
    "git restore src/foo.ts",
    "git restore --staged src/foo.ts",
    "git stash",
    "git stash pop",
    "git stash list",
  ];
  for (const command of wipeAllowed) {
    test(`allows non-wipe: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass");
    });
  }
});

describe("github", () => {
  test("explicit write names the hatch and verb", () => {
    const d = gh("gh api -X POST repos/foo/bar/issues/1/comments -f body=hi")!;
    assert.match(d.reason, /MUTATE_OK=1/);
    assert.match(d.reason, /POST/);
    assert.equal(d.bypass, "MUTATE_OK");
  });

  test("hatched implicit write is the implicit decision", () => {
    assert.equal(gh("MUTATE_OK=1 gh api repos/foo/bar/issues -f title=bug"), IMPLICIT_WRITE);
  });

  test("implicit guidance names both retries", () => {
    const d = gh("gh api repos/foo/bar/issues --field title=bug")!;
    assert.match(d.reason, /--method GET/);
    assert.match(d.reason, /--method POST/);
  });

  test("implicit guidance beats an earlier hatchable deny", () => {
    assert.equal(gh("gh api repos/foo/bar --method DELETE; gh api search/code -f q=foo"), IMPLICIT_WRITE);
  });

  test("unhatched reasons never offer the hatch", () => {
    for (const d of [MERGE, PROTECTION]) {
      assert.ok(!d.reason.includes("re-run"));
      assert.match(d.reason, /no `MUTATE_OK` bypass/);
      assert.equal(d.bypass, undefined);
    }
  });

  test("gh pr merge and gh stack merge only when covered", () => {
    assert.equal(gh("gh pr merge 1 --squash", true), MERGE);
    assert.equal(gh("gh pr merge 1 --squash", false), undefined);
    assert.equal(gh("gh stack merge", true), MERGE);
    assert.equal(gh("gh stack merge", false), undefined);
    assert.ok(isPrMerge(["gh", "-R", "o/r", "pr", "merge"]));
    assert.ok(isPrMerge(["gh", "-R", "o/r", "stack", "merge"]));
    assert.ok(!isPrMerge(["gh", "pr", "view"]));
    assert.ok(!isPrMerge(["gh", "stack", "view"]));
  });

  test("graphql classification", () => {
    assert.equal(graphqlDocMutates("{ viewer { login } }"), false);
    assert.equal(graphqlDocMutates("mutation { x }"), true);
    assert.equal(graphqlDocMutates('{ a(q: "mutation") }'), false);
    assert.equal(graphqlDocMutates('"""mutation"""\n{ a }'), false);
    assert.equal(graphqlDocMutates("@file.graphql"), undefined);
    assert.equal(graphqlDocMutates(undefined), undefined);
    assert.equal(graphqlQueryDoc(["graphql", "--raw-field=query={ a }"]), "{ a }");
    assert.equal(graphqlQueryDoc(["graphql", "-Fquery={ a }"]), "{ a }");
    assert.equal(graphqlQueryDoc(["graphql", "-f", "variables={}"]), undefined);
  });

  test("raw fallback mirrors the token path", () => {
    assert.equal(scanRawGithub("gh api repos/foo/bar -X POST 'x", false)?.bypass, "MUTATE_OK");
    assert.equal(scanRawGithub("MUTATE_OK=1 gh api repos/foo/bar -X POST 'x", false), undefined);
    assert.equal(scanRawGithub("MUTATE_OK=1 gh api -X PUT repos/a/b/pulls/1/merge 'x", false), MERGE);
    assert.equal(scanRawGithub("gh pr merge 1 'x", true), MERGE);
    assert.equal(scanRawGithub("gh stack merge 'x", true), MERGE);
    assert.equal(scanRawGithub("gh api repos/foo/bar --jq 'x", false), undefined);
  });
});

describe("prefer pnpm", () => {
  test("reason names the pnpm equivalent and the hatch", () => {
    const d = checkPreferPnpm(["npm", "ci"], new Map())!;
    assert.match(d.reason, /pnpm install --frozen-lockfile/);
    assert.match(d.reason, /NPM_OK=1/);
  });
  test("npx reason names pnpm dlx", () => {
    assert.match(checkPreferPnpm(["npx", "x"], new Map())!.reason, /pnpm dlx/);
  });
});

describe("supply chain bypass (isolated from prefer_pnpm)", () => {
  const flagged = [
    "npm install --ignore-scripts=false",
    "npm i --ignore-scripts false",
    "pnpm add foo --no-ignore-scripts",
    "npm install --min-release-age=0",
    "bun install --minimum-release-age 0",
    "deno install --minimum-dependency-age=0",
    "mise upgrade --bump --before 0d",
    "deno cache --allow-scripts",
    "bun pm trust --all",
    "NPM_CONFIG_IGNORE_SCRIPTS=false npm install",
    "NPM_CONFIG_MIN_RELEASE_AGE=0 npm i",
  ];
  for (const command of flagged) {
    test(`asks: ${command}`, () => {
      const segment = parseCommand(command).segments[0]!;
      const d = checkSupplyChain(segment.argv, segment.words);
      assert.equal(d?.kind, "ask");
      assert.match(d!.reason, /Confirm only if this bypass is intended/);
    });
  }
  const allowed = ["npm install", "npm ci", "npm install --ignore-scripts", "npm install --ignore-scripts=true", "mise upgrade --before 4d", "git log --before=0"];
  for (const command of allowed) {
    test(`passes: ${command}`, () => {
      const segment = parseCommand(command).segments[0]!;
      assert.equal(checkSupplyChain(segment.argv, segment.words), undefined);
    });
  }
});

describe("decide precedence and limits", () => {
  test("strongest: unhatched deny > hatchable deny > ask > pass", () => {
    const ask: Decision = { kind: "ask", policy: "supply_chain_bypass", reason: "a" };
    const soft: Decision = { kind: "deny", policy: "secret_path", reason: "s", bypass: "SECRETS_OK" };
    const hard: Decision = { kind: "deny", policy: "destructive", reason: "d" };
    assert.equal(strongest([ask, soft, hard]), hard);
    assert.equal(strongest([ask, soft]), soft);
    assert.equal(strongest([undefined, ask]), ask);
    assert.equal(strongest([]).kind, "pass");
  });

  test("nesting beyond the limit fails closed", () => {
    const depth = 12;
    const command = "echo " + "$(echo ".repeat(depth) + "x" + ")".repeat(depth);
    const d = decide({ kind: "shell", command }, fixtureOptions());
    assert.equal(d.kind, "deny");
    assert.ok(d.kind === "deny" && d.policy === "policy_input");
  });

  test("nesting within the limit is inspected", () => {
    const command = "echo " + "$(echo ".repeat(5) + "$(rm -rf /tmp/x)" + ")".repeat(5);
    const d = decide({ kind: "shell", command }, fixtureOptions());
    assert.ok(d.kind === "deny" && d.policy === "destructive");
  });

  test("large benign command stays fast and passes", () => {
    const command = Array.from({ length: 2000 }, (_, i) => `echo line-${i} | grep x`).join("\n");
    const start = performance.now();
    assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass");
    assert.ok(performance.now() - start < 2000);
  });
});
