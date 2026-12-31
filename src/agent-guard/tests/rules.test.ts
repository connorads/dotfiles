// Per-rule tests: reasons, hatches and checks in isolation from other rules.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { checkAws } from "../src/aws.ts";
import { checkDestructive } from "../src/destructive.ts";
import {
  checkGithub,
  checkPrDraft,
  graphqlDocMutates,
  graphqlMutationFields,
  graphqlQueryDoc,
  IMPLICIT_WRITE,
  isPrMerge,
  MERGE,
  PR_DRAFT_REQUIRED,
  PR_MERGE,
  PROTECTION,
  READY_PR_BYPASS_VAR,
  scanRawGithub,
  STACK_SUBMIT_OPEN,
  UNINSPECTED_GRAPHQL,
} from "../src/github.ts";
import { askAsDeny, decide, resolveAsk, strongest, type Ask, type Decision } from "../src/policy.ts";
import { parseCommand } from "../src/shell.ts";
import { checkPreferPnpm, checkSupplyChain } from "../src/supply-chain.ts";
import { fixtureOptions } from "./helpers.ts";

function gh(command: string): ReturnType<typeof checkGithub> {
  const decisions: Decision[] = [];
  for (const segment of parseCommand(command).segments) {
    const d = checkGithub(segment.argv, segment.env);
    if (d) decisions.push(d);
  }
  const result = strongest(decisions);
  return result.kind === "pass" ? undefined : result;
}

function argv(command: string): readonly string[] {
  return parseCommand(command).segments[0]!.argv;
}

describe("destructive", () => {
  test("force-push reason hands the push to the user", () => {
    assert.match(checkDestructive(argv("git push -f"))!.reason, /Ask the user to run the push/);
  });
  test("force-with-lease denies; standalone force-if-includes passes", () => {
    for (const command of [
      "git push --force-with-lease",
      "git push --force-with-lease=main:abc",
      "git push --force-if-includes --force-with-lease",
    ]) {
      assert.equal(checkDestructive(argv(command))?.policy, "destructive", command);
    }
    assert.equal(checkDestructive(argv("git push --force-if-includes")), undefined);
  });
  test("bb interaction approvals deny with no bypass", () => {
    for (const command of ["bb thread interactions approve i1", "$BB_CLI thread interactions grant i1", "bb thread interactions respond i1 '{}'"]) {
      const d = checkDestructive(argv(command));
      assert.equal(d?.policy, "approval_bypass", command);
      assert.equal(d?.bypass, undefined);
    }
    assert.equal(checkDestructive(argv("bb thread interactions show i1")), undefined);
    assert.equal(checkDestructive(argv("bb thread interactions deny i1")), undefined);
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
    "git config set core.hooksPath /dev/null",
    "git config set --local core.hooksPath /dev/null",
    "git config unset core.hooksPath",
    "git config unset --all core.hooksPath",
    "git config remove-section core",
    "git config --remove-section core",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x",
    "env GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=CORE.HOOKSPATH GIT_CONFIG_VALUE_0=/dev/null dotfiles commit -m x",
    "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" git commit -m x",
    "HK=0 git commit -m x",
    "HUSKY=0 git commit -m x",
    "HUSKY_SKIP_HOOKS=1 git commit -m x",
    "HK_SKIP_STEPS=gitleaks git commit -m x",
    "HK_SKIP_HOOK=pre-commit dotfiles commit -m x",
    "HK_SKIP_FUTURE=1 git commit -m x",
    "LEFTHOOK=0 git commit -m x",
    "LEFTHOOK=false git push",
    "LEFTHOOK_EXCLUDE=lint git commit -m x",
    "LEFTHOOK_SKIP_CHECK=1 lefthook run pre-commit",
    "SKIP=flake8 git commit -m x",
    "SKIP=ruff pre-commit run --all-files",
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
    "git config get core.hooksPath",
    "git config list",
    "git config --local core.hooksPath",
    "git config user.name Alice",
    "git config set user.name Alice",
    "GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git commit -m x",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=user.name GIT_CONFIG_VALUE_0=Alice git commit -m x",
    "GIT_CONFIG_PARAMETERS=\"'user.name=Alice'\" git commit -m x",
    "SKIP=1 pytest",
    "LEFTHOOK=1 git commit -m x",
    "HK=1 git commit -m x",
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
      assert.ok(d.kind === "ask" && d.tier === 2);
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
    assert.ok(d.kind === "deny" && d.bypass === "MUTATE_OK");
  });

  test("hatched implicit write is the implicit decision", () => {
    assert.equal(gh("MUTATE_OK=1 gh api repos/foo/bar/issues -f title=bug"), IMPLICIT_WRITE);
  });

  test("implicit guidance names both retries", () => {
    const d = gh("gh api repos/foo/bar/issues --field title=bug")!;
    assert.match(d.reason, /--method GET/);
    assert.match(d.reason, /--method POST/);
    assert.match(d.reason, /MUTATE_OK=1/);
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

  test("gh pr merge and gh stack merge ask at tier 3", () => {
    assert.equal(gh("gh pr merge 1 --squash"), PR_MERGE);
    assert.equal(gh("MUTATE_OK=1 gh stack merge"), PR_MERGE);
    assert.equal(PR_MERGE.tier, 3);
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
    const hatchable = scanRawGithub("gh api repos/foo/bar -X POST 'x");
    assert.ok(hatchable?.kind === "deny" && hatchable.bypass === "MUTATE_OK");
    assert.equal(scanRawGithub("MUTATE_OK=1 gh api repos/foo/bar -X POST 'x"), undefined);
    assert.equal(scanRawGithub("MUTATE_OK=1 gh api -X PUT repos/a/b/pulls/1/merge 'x"), MERGE);
    assert.equal(scanRawGithub("MUTATE_OK=1 gh api graphql -X POST -f query='mutation{mergePullRequest(input:{})"), MERGE);
    assert.equal(scanRawGithub("gh pr merge 1 'x"), PR_MERGE);
    assert.equal(scanRawGithub("gh stack merge 'x"), PR_MERGE);
    assert.equal(scanRawGithub("gh pr merge 1; gh api -X PUT repos/a/b/pulls/1/merge 'x"), MERGE);
    assert.equal(scanRawGithub("gh api repos/foo/bar --jq 'x"), undefined);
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
  test("strongest: unhatched deny > hatchable deny > tier 3 ask > tier 2 ask > pass", () => {
    const ask: Decision = { kind: "ask", policy: "supply_chain_bypass", reason: "a", tier: 3 };
    const wipe: Decision = { kind: "ask", policy: "worktree_wipe", reason: "w", tier: 2 };
    const soft: Decision = { kind: "deny", policy: "github_mutation", reason: "s", bypass: "MUTATE_OK" };
    const hard: Decision = { kind: "deny", policy: "destructive", reason: "d" };
    assert.equal(strongest([ask, soft, hard]), hard);
    assert.equal(strongest([ask, soft]), soft);
    assert.equal(strongest([undefined, wipe, ask]), ask);
    assert.equal(strongest([wipe, { ...wipe, reason: "later" }]), wipe);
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

describe("resolveAsk", () => {
  const tier3: Ask = { kind: "ask", policy: "github_merge", reason: "merge.", tier: 3 };
  const tier2: Ask = { kind: "ask", policy: "worktree_wipe", reason: "wipe.", tier: 2 };
  const signals = ["human", "reviewer", "none"] as const;

  test("pass and deny are unchanged", () => {
    const deny: Decision = { kind: "deny", policy: "destructive", reason: "d" };
    for (const signal of signals) {
      assert.equal(resolveAsk(deny, signal, false), deny);
      assert.equal(resolveAsk({ kind: "pass" }, signal, false).kind, "pass");
    }
  });

  test("a command that does not run alone denies whoever would answer", () => {
    for (const signal of signals) {
      const d = resolveAsk(tier2, signal, false);
      assert.ok(d.kind === "deny" && d.policy === "worktree_wipe");
      assert.match(d.reason, /run alone/);
    }
  });

  test("tier 3 asks only a human", () => {
    assert.equal(resolveAsk(tier3, "human", true), tier3);
    for (const signal of ["reviewer", "none"] as const) {
      const d = resolveAsk(tier3, signal, true);
      assert.ok(d.kind === "deny" && d.policy === "github_merge");
      assert.match(d.reason, /explicit approval/);
    }
  });

  test("tier 2 asks a human or a reviewer", () => {
    assert.equal(resolveAsk(tier2, "human", true), tier2);
    assert.equal(resolveAsk(tier2, "reviewer", true), tier2);
    assert.deepEqual(resolveAsk(tier2, "none", true), askAsDeny(tier2));
  });
});

describe("github tier 1 routes", () => {
  test("GraphQL merge and protection mutations ignore method and hatch, including aliases and fragments", () => {
    assert.equal(gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation{mergePullRequest(input:{}){clientMutationId}}'"), MERGE);
    assert.equal(gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation{m:mergePullRequest(input:{}){clientMutationId}}'"), MERGE);
    assert.equal(
      gh("MUTATE_OK=1 gh api graphql -X POST -f query='fragment F on Mutation{mergePullRequest(input:{}){id}} mutation{...F}'"),
      MERGE,
    );
    assert.equal(
      gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation{... on Mutation{createBranchProtectionRule(input:{}){id}}}'"),
      PROTECTION,
    );
    assert.equal(gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation{createBranchProtectionRule(input:{}){clientMutationId}}'"), PROTECTION);
    assert.equal(gh("gh api graphql -X GET -f query='mutation{enablePullRequestAutoMerge(input:{}){clientMutationId}}'"), MERGE);
    assert.equal(
      gh("MUTATE_OK=1 gh api https://ghe.example.com/api/graphql -X POST -f query='mutation{mergePullRequest(input:{}){id}}'"),
      MERGE,
    );
  });

  test("GraphQL reads and non-protected mutations ignore operation names and field aliases", () => {
    assert.equal(gh("gh api graphql -f query='query mergePullRequest { viewer { login } }'"), undefined);
    assert.equal(gh("gh api graphql -f query='{ mergePullRequest: viewer { login } }'"), undefined);
    assert.equal(gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation mergePullRequest { addStar(input:{}){ id } }'"), undefined);
    assert.equal(gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation { mergePullRequest: addStar(input:{}){ id } }'"), undefined);
    assert.deepEqual(graphqlMutationFields("query mergePullRequest { viewer { login } }"), []);
    assert.deepEqual(graphqlMutationFields("mutation { alias: mergePullRequest(input:{}) { id } }"), ["mergePullRequest"]);
  });

  test("uninspectable GraphQL bodies stay outside the general mutation hatch", () => {
    for (const command of [
      "MUTATE_OK=1 gh api graphql -X POST --input body.json",
      "MUTATE_OK=1 gh api graphql -X POST --input -",
      "MUTATE_OK=1 gh api graphql -X POST --input=body.json",
      "MUTATE_OK=1 gh api graphql -X POST -F query=@body.graphql",
      "MUTATE_OK=1 gh api graphql -X POST -F query=@-",
      "MUTATE_OK=1 gh api graphql -X POST --field=query=@body.graphql",
      "MUTATE_OK=1 gh api graphql -X POST -f query=@body.graphql",
      "MUTATE_OK=1 gh api graphql -X POST -f variables='{}'",
    ]) {
      const d = gh(command);
      assert.equal(d, UNINSPECTED_GRAPHQL, command);
      assert.equal(d?.bypass, undefined, command);
    }
    assert.equal(gh("MUTATE_OK=1 gh api graphql -X POST -f query='mutation{addStar(input:{}){id}}'"), undefined);
  });

  test("gh api normalises query suffixes and Enterprise /api/v3 URLs", () => {
    assert.equal(gh("MUTATE_OK=1 gh api -X PUT 'repos/o/r/pulls/7/merge?foo=bar'"), MERGE);
    assert.equal(gh("MUTATE_OK=1 gh api -X PUT https://ghe.example.com/api/v3/repos/o/r/branches/main/protection"), PROTECTION);
    assert.equal(gh("MUTATE_OK=1 gh api -X PUT https://ghe.example.com/api/v3/repos/o/r/rulesets/1?x=1"), PROTECTION);
  });

  test("raw HTTP clients deny writes to merge, protection and GraphQL routes, pass reads and unrelated endpoints", () => {
    assert.equal(gh("curl -X PUT https://api.github.com/repos/o/r/pulls/1/merge"), MERGE);
    assert.equal(gh("curl -sd @body.json https://api.github.com/repos/o/r/rulesets"), PROTECTION);
    assert.equal(gh("curl --json '{}' https://api.github.com/repos/o/r/pulls/1/merge"), MERGE);
    assert.equal(gh("wget --post-data=x https://api.github.com/repos/o/r/pulls/1/merge"), MERGE);
    assert.equal(
      gh("curl -X POST https://api.github.com/graphql -d '{\"query\":\"mutation{mergePullRequest(input:{}){id}}\"}'"),
      MERGE,
    );
    assert.equal(
      gh("curl -X POST https://ghe.example.com/api/graphql -d '{\"query\":\"mutation{createRepositoryRuleset(input:{}){id}}\"}'"),
      PROTECTION,
    );
    assert.equal(gh("curl -X POST https://api.github.com/graphql -d @body.json"), UNINSPECTED_GRAPHQL);
    assert.equal(
      gh("xh POST api.github.com/graphql query='mutation{mergePullRequest(input:{}){clientMutationId}}'"),
      MERGE,
    );
    assert.equal(
      gh("wget --post-data='{\"query\":\"mutation{mergePullRequest(input:{}){id}}\"}' https://api.github.com/graphql"),
      MERGE,
    );
    assert.equal(gh("curl -o out.json https://api.github.com/repos/o/r/rulesets"), undefined);
    assert.equal(gh("curl -H 'X-Data: d' https://api.github.com/repos/o/r/rulesets?per_page=1"), undefined);
    assert.equal(gh("curl -G -d per_page=1 https://api.github.com/repos/o/r/rulesets"), undefined);
    assert.equal(gh("curl -sG --data-urlencode 'per_page=1' https://api.github.com/repos/o/r/rulesets"), undefined);
    assert.equal(gh("curl -X POST https://example.com/webhook -d 'repos/o/r/pulls/1/merge'"), undefined);
    assert.equal(gh("curl -X POST https://example.com/log -d 'https://api.github.com/repos/o/r/rulesets'"), undefined);
    assert.equal(gh("curl -X POST https://api.github.com/graphql -d '{\"query\":\"query mergePullRequest { viewer { login } }\"}'"), undefined);
    assert.equal(gh("xh api.github.com/repos/o/r/rulesets per_page==1"), undefined);
    assert.equal(gh("xh POST example.com/webhook target=https://api.github.com/repos/o/r/pulls/1/merge"), undefined);
  });

  test("alias and token routes deny with no bypass, and alias names alone do not trip the check", () => {
    for (const command of ["gh alias set mm 'pr merge'", "gh alias set -s m -", "gh alias import -", "gh auth token", "gh auth status -t"]) {
      const d = gh(command);
      assert.ok(d?.kind === "deny" && d.bypass === undefined, command);
    }
    assert.equal(gh("gh alias set co 'pr checkout'"), undefined);
    assert.equal(gh("gh alias set capital 'issue list'"), undefined);
  });
});

describe("aws bypass", () => {
  const blocked = [
    "granted",
    "granted ls",
    "/opt/homebrew/bin/granted credential-process --profile prod",
    "env AWS_PROFILE=prod granted sso-tokens list",
    "bash -c 'granted settings set'",
    "granted credential-process --profile --help",
    "assume",
    "assume prod",
    "assume --export prod",
    "assume prod --help",
    "assume help",
    "/opt/homebrew/bin/assume prod",
    "assumego prod",
    "/opt/homebrew/bin/assumego prod",
    ". assume",
    ". assume prod",
    ". /opt/homebrew/bin/assume prod",
    ". -- assume prod",
    "source assume prod",
    "source /opt/homebrew/bin/assume prod",
    "source -- assume prod",
    "builtin . assume prod",
    "builtin source assume prod",
    "sh /opt/homebrew/bin/assume prod",
    "sh -e /opt/homebrew/bin/assume prod",
    "bash -lc '. assume prod'",
    "eval 'source assume prod'",
    "aws sso login",
    "aws sso logout",
    "aws --profile prod sso login",
    "aws --profile=prod --region eu-west-2 --output json --no-paginate --debug sso login",
    "aws --endpoint-url https://sso.example --cli-connect-timeout 5 --cli-read-timeout 10 sso logout",
    "aws sso --profile prod login",
    "aws sso login --profile --help",
    "aws sso login --sso-session --help",
    "aws configure",
    "aws configure sso",
    "aws configure set region eu-west-2",
    "aws configure set aws_access_key_id --help",
    "aws configure set aws_access_key_id help",
    "aws configure list-profiles",
    "aws --profile prod configure",
    "aws --debug --no-verify-ssl configure get aws_secret_access_key",
    "bb plugin rpc aws setChoice",
    "bb plugin rpc aws signIn",
    "bb plugin rpc call aws setChoice",
    "bb plugin rpc call aws signIn",
    "bb plugin rpc call --input-file payload.json --json aws setChoice",
    "bb plugin rpc call --input-file=payload.json aws signIn",
    "bb --verbose plugin rpc aws setChoice",
    "bb --server http://127.0.0.1:4321 plugin rpc aws signIn",
    '"$BB_CLI" plugin rpc aws setChoice',
    '"${BB_CLI}" plugin rpc call aws signIn',
    "/opt/bb/bin/bb plugin rpc aws setChoice",
  ];

  for (const command of blocked) {
    test(`hard-denies: ${command}`, () => {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "aws_bypass", command);
      assert.equal(d.bypass, undefined, command);
      assert.match(d.reason, /Option\+W/, command);
      assert.match(d.reason, /their own terminal/, command);
    });
  }

  const allowed = [
    "granted --help",
    "granted -h",
    "granted help",
    "granted help sso",
    "granted sso --help",
    "granted sso -h",
    "granted --version",
    "granted -v",
    "assume --help",
    "assume -h",
    "assume --version",
    "assume -v",
    ". assume --help",
    "source assume --version",
    "sh /opt/homebrew/bin/assume --help",
    "source .venv/bin/activate",
    ". ~/.zshrc",
    "aws --help",
    "aws -h",
    "aws help",
    "aws --version",
    "aws sso --help",
    "aws sso help",
    "aws sso login --help",
    "aws sso login -h",
    "aws sso login help",
    "aws sso logout --help",
    "aws configure --help",
    "aws configure -h",
    "aws configure help",
    "aws configure sso --help",
    "aws configure sso help",
    "aws configure set --help",
    "aws sts get-caller-identity",
    "aws --profile prod sts get-caller-identity",
    "aws --profile configure sts get-caller-identity",
    "aws --profile sso s3 ls",
    "aws s3 ls s3://bucket/sso/login",
    "aws ec2 describe-instances --query configure",
    "bb plugin rpc aws state",
    "bb plugin rpc aws thread",
    "bb plugin rpc call aws state",
    "bb plugin rpc call aws thread",
    "bb plugin rpc inspect aws setChoice",
    "bb plugin rpc list aws",
    "bb thread tell thr_1 'plugin rpc aws setChoice'",
    'git commit -m "block granted and aws sso login"',
    'dotfiles commit -m "document assume and ~/.granted"',
  ];

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass", command);
    });
  }

  test("direct checkAws returns undefined for ordinary commands", () => {
    assert.equal(checkAws(["aws", "sts", "get-caller-identity"]), undefined);
    assert.equal(checkAws(["bb", "plugin", "rpc", "aws", "state"]), undefined);
  });
});

describe("github_pr_draft", () => {
  const prCreateDenied = [
    "gh pr create --title t --body b",
    "gh pr new --title t --body b",
    "gh -R example-org/example-repo pr create --title t",
    "gh --repo example-org/example-repo pr create --title t",
    "gh --repo=example-org/example-repo pr create --title t",
    "gh pr create --draft=false --title t",
    "gh pr create --draft=0 --title t",
    "gh pr create --draft=f --title t",
    "gh pr create --draft --draft=false",
    "gh pr create -tdraft",
    "gh pr create -b-d",
    "gh pr create -t -d",
    'gh pr create -ft "title"',
    "gh pr create -Rexample-org/drepo",
    "gh pr create --title --draft",
    'gh pr create --title="--draft"',
    "gh pr create -- --draft",
    "READY_PR_OK=0 gh pr create --title t",
    "READY_PR_OK=false gh pr create --title t",
    "gh pr create --web=false",
    "gh pr create --dry-run=false",
    "gh pr create -d=0",
    "gh pr create -fd=0",
    "gh pr create -w=false --fill",
    "gh pr create -h=f",
    "gh pr create -d -d=false",
    "gh pr create --fill # --draft",
    "gh pr create --fill # it's --draft",
    "# note\ngh pr create --fill",
  ];

  for (const command of prCreateDenied) {
    test(`denies non-draft pr create: ${command}`, () => {
      assert.equal(gh(command), PR_DRAFT_REQUIRED, command);
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "github_pr_draft", command);
      assert.equal(d.bypass, READY_PR_BYPASS_VAR, command);
    });
  }

  const stackOpenDenied = [
    "gh stack submit --open",
    "gh stack submit --auto --open",
    "gh stack submit --open=true",
    "gh stack submit --open=1",
    "gh -R example-org/example-repo stack submit --open",
    "READY_PR_OK=0 gh stack submit --open",
    "gh stack submit --open -h=false",
  ];

  for (const command of stackOpenDenied) {
    test(`denies stack submit --open: ${command}`, () => {
      assert.equal(gh(command), STACK_SUBMIT_OPEN, command);
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "github_pr_draft", command);
      assert.equal(d.bypass, READY_PR_BYPASS_VAR, command);
    });
  }

  const allowed = [
    "gh pr create --draft --title t",
    "gh pr create -d --title t",
    "gh pr create --draft=true --title t",
    "gh pr create --draft=1 --title t",
    "gh pr create --draft=t --title t",
    "gh pr create --draft=false --draft",
    "gh pr create -fd",
    "gh pr create -fd=1",
    "gh pr create -d=0 -d",
    "gh pr create -t=x -d",
    "gh pr create --draft --title '# x'",
    "gh pr create --title a#b --draft",
    "gh pr create --draft --body 'gh pr create --fill' | cat",
    "echo 'gh pr create --fill' | cat",
    "printf '%s' 'gh pr create --fill' | gh pr create --draft --body-file -",
    "gh pr create -df",
    'gh pr create -dt "title"',
    'gh pr create -fdt"title"',
    "READY_PR_OK=1 gh pr create --title t",
    "READY_PR_OK=1 gh pr create --draft=false",
    "gh pr create --web",
    "gh pr create -w",
    "gh pr create -fw",
    "gh pr create --web=true",
    "gh pr create --dry-run",
    "gh pr create --dry-run=true",
    "gh pr create --help",
    "gh pr create -h",
    "gh pr --help create",
    "gh pr ready",
    "gh pr ready 12",
    "gh pr ready 12 --undo",
    "gh stack submit",
    "gh stack submit --auto",
    "gh stack submit --open=false",
    "gh stack submit --open --help",
    "gh stack submit --remote --open",
    "gh stack submit -- --open",
    "READY_PR_OK=1 gh stack submit --open",
  ];

  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      assert.equal(gh(command), undefined, command);
      assert.equal(decide({ kind: "shell", command }, fixtureOptions()).kind, "pass", command);
    });
  }

  test("scripts piped into a shell and function bodies are checked", () => {
    for (const command of [
      "printf '%s\\n' 'gh pr create --fill' | bash",
      "echo 'gh pr create --fill' | sudo sh -s",
      "(echo gh pr create --fill) | bash",
      "function publish { gh pr create --fill; }; publish",
    ]) {
      const d = decide({ kind: "shell", command }, fixtureOptions());
      assert.equal(d.kind === "deny" && d.policy, "github_pr_draft", command);
    }
  });

  test("aliases that open PRs or stop at the noun deny", () => {
    const verdict = (command: string) => decide({ kind: "shell", command }, fixtureOptions());
    for (const command of [
      "gh alias set publish 'pr create --fill' && gh publish",
      "gh alias set publish 'pr create --draft'",
      "gh alias set publish 'pr -R example-org/example-repo new'",
      "gh alias set --shell publish '!gh pr create --fill'",
      "gh alias set publish '!git push && gh pr create --fill'",
      "gh alias set send 'stack submit --open'",
    ]) {
      const d = verdict(command);
      assert.equal(d.kind === "deny" && d.policy, "github_pr_draft", command);
      assert.equal(d.kind === "deny" && d.bypass, READY_PR_BYPASS_VAR, command);
    }
    assert.equal(verdict("READY_PR_OK=1 gh alias set publish 'pr create'").kind, "pass");
    const noun = verdict("READY_PR_OK=1 gh alias set p pr");
    assert.equal(noun.kind === "deny" && noun.policy, "github_merge");
    for (const command of ["gh alias set pv 'pr view'", "gh alias set co 'pr checkout'", "gh alias list"]) {
      assert.equal(verdict(command).kind, "pass", command);
    }
  });

  test("raw scan stays linear on repeated options", () => {
    for (const unit of ["-a ", "-a b ", "--x y ", "gh pr create ", "gh "]) {
      const command = `gh ${unit.repeat(50_000)}'unclosed`;
      const started = performance.now();
      scanRawGithub(command);
      assert.ok(performance.now() - started < 1000, unit);
    }
  });

  test("precedence: unhatched denials win over github_pr_draft; github_pr_draft beats asks", () => {
    const attr = decide({ kind: "shell", command: 'gh pr create --body "Generated with Claude Code"' }, fixtureOptions());
    assert.equal(attr.kind, "deny");
    assert.equal(attr.policy, "self_attribution");

    const merge = decide(
      { kind: "shell", command: "gh pr create --title t && gh api -X PUT repos/example-org/example-repo/pulls/1/merge" },
      fixtureOptions(),
    );
    assert.equal(merge.kind, "deny");
    assert.equal(merge.policy, "github_merge");

    const implicit = decide(
      { kind: "shell", command: "gh pr create --title t && gh api repos/example-org/example-repo/issues -f title=x" },
      fixtureOptions(),
    );
    assert.equal(implicit.kind, "deny");
    assert.equal(implicit.policy, "github_mutation");

    const vsPrMerge = decide(
      { kind: "shell", command: "gh pr create --title t && gh pr merge 1" },
      fixtureOptions(),
    );
    assert.equal(vsPrMerge.kind, "deny");
    assert.equal(vsPrMerge.policy, "github_pr_draft");
  });

  test("direct checkPrDraft and scanRawGithub handle incomplete commands", () => {
    assert.equal(checkPrDraft(["gh", "pr", "create", "--title", "t"], new Map()), PR_DRAFT_REQUIRED);
    assert.equal(checkPrDraft(["gh", "pr", "create", "--draft"], new Map()), undefined);
    assert.equal(checkPrDraft(["gh", "stack", "submit", "--open"], new Map()), STACK_SUBMIT_OPEN);
    assert.equal(checkPrDraft(["gh", "stack", "submit"], new Map()), undefined);

    assert.equal(scanRawGithub("gh pr create --title 'unclosed"), PR_DRAFT_REQUIRED);
    assert.equal(scanRawGithub("gh pr create --draft --title 'unclosed"), undefined);
    assert.equal(scanRawGithub("READY_PR_OK=1 gh pr create --title 'unclosed"), undefined);
    assert.equal(scanRawGithub("gh stack submit --open 'unclosed"), STACK_SUBMIT_OPEN);
    assert.equal(scanRawGithub("gh stack submit --auto 'unclosed"), undefined);
    assert.equal(
      scanRawGithub("gh pr create --title 'unclosed; gh api -X PUT repos/example-org/example-repo/pulls/1/merge 'x"),
      MERGE,
    );

    const incompleteDeny = decide({ kind: "shell", command: "gh pr create --title 'unclosed" }, fixtureOptions());
    assert.equal(incompleteDeny.kind, "deny");
    assert.equal(incompleteDeny.policy, "github_pr_draft");

    const incompleteDraftPass = decide(
      { kind: "shell", command: "gh pr create --draft --title 'unclosed" },
      fixtureOptions(),
    );
    assert.equal(incompleteDraftPass.kind, "pass");
  });
});
