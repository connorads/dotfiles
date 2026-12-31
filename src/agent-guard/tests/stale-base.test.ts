import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import { run } from "../src/cli.ts";
import {
  decide,
  evaluateAntigravity,
  evaluateClaude,
  evaluateCodex,
  evaluateGrok,
  evaluateOpenCode,
  evaluatePi,
} from "../src/policy.ts";
import { parseGitInvocation, parseGitOperation } from "../src/git-ops.ts";
import {
  gitRepoReader,
  MAX_METADATA_BYTES,
  parseGitConfig,
  parseGitHead,
  type GitRepoInfo,
  type GitRepoReader,
  type GitRepoTarget,
} from "../src/git-repo.ts";
import { DEFAULT_BRANCH_NAMES, STALE_BASE_BYPASS_VAR, resolveDir, resolveGitTarget } from "../src/stale-base.ts";
import { FIXTURE_HOME, fixtureOptions, tempDir } from "./helpers.ts";

const readGitRepoFromFs = gitRepoReader(() => false);

/** Branch creation as `{subcommand, branch, startPoint}`, or undefined for any other operation. */
function parseBranchCreation(subcommand: string, args: readonly string[]) {
  const op = parseGitOperation(subcommand, args);
  return op?.kind === "create" ? { subcommand, branch: op.branch, startPoint: op.start } : undefined;
}

type RepoFacts = Pick<GitRepoInfo, "repoId" | "headBranch" | "remotes" | "worktrunkDefaultBranch" | "upstreams">;

function repoInfo(facts: Partial<RepoFacts> & Pick<GitRepoInfo, "repoId">, refs: readonly string[] = []): GitRepoInfo {
  return {
    worktreeId: facts.repoId,
    headBranch: "main",
    remotes: ["origin"],
    upstreams: new Map(),
    hasRef: (ref) => ["refs/heads/main", "refs/heads/feat/parent", ...refs].includes(ref),
    ...facts,
  };
}

function fakeReader(repos: Readonly<Record<string, GitRepoInfo>>): GitRepoReader {
  return (target: GitRepoTarget) => {
    if (target.gitDir !== undefined && target.gitDir in repos) return repos[target.gitDir];
    if (target.cwd !== undefined && target.cwd in repos) return repos[target.cwd];
    return undefined;
  };
}

function makeStandardRepo(
  dir: string,
  opts: { readonly head: string; readonly config: string },
): void {
  const gitDir = join(dir, ".git");
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, "HEAD"), opts.head);
  writeFileSync(join(gitDir, "config"), opts.config);
}

describe("stale-base pure parsers", () => {
  test("DEFAULT_BRANCH_NAMES and STALE_BASE_BYPASS_VAR match contract", () => {
    assert.deepEqual(DEFAULT_BRANCH_NAMES, ["main", "master", "dev"]);
    assert.equal(STALE_BASE_BYPASS_VAR, "STALE_BASE_OK");
  });

  test("parseGitInvocation handles global options and ignores non-git commands", () => {
    assert.equal(parseGitInvocation(["dotfiles", "checkout", "-b", "feat/a"]), undefined);
    assert.equal(parseGitInvocation(["git", "--help", "switch", "-c", "feat/a"]), undefined);
    assert.equal(parseGitInvocation(["git", "-v"]), undefined);
    assert.equal(parseGitInvocation(["git", "--version"]), undefined);

    assert.deepEqual(parseGitInvocation(["git", "switch", "-c", "feat/a"]), {
      chdirPaths: [],
      gitDirFlag: undefined,
      globals: [],
      subcommand: "switch",
      args: ["-c", "feat/a"],
    });

    assert.deepEqual(parseGitInvocation(["git", "-C", "/repo", "-C", "sub", "--no-pager", "checkout", "-b", "feat/a"]), {
      chdirPaths: ["/repo", "sub"],
      gitDirFlag: undefined,
      globals: ["--no-pager"],
      subcommand: "checkout",
      args: ["-b", "feat/a"],
    });

    assert.deepEqual(
      parseGitInvocation([
        "git",
        "-c",
        "user.name=Alice",
        "-cuser.email=alice@example.test",
        "--git-dir=/repo/.git",
        "--work-tree",
        "/repo",
        "branch",
        "feat/a",
      ]),
      {
        chdirPaths: [],
        gitDirFlag: "/repo/.git",
        globals: ["-c", "user.name=Alice", "-cuser.email=alice@example.test", "--work-tree", "/repo"],
        subcommand: "branch",
        args: ["feat/a"],
      },
    );

    assert.deepEqual(parseGitInvocation(["git", "--git-dir", "/alt/.git", "fetch"]), {
      chdirPaths: [],
      gitDirFlag: "/alt/.git",
      globals: [],
      subcommand: "fetch",
      args: [],
    });
  });

  test("resolveGitTarget chains -C, expands tilde, and prefers --git-dir over GIT_DIR", () => {
    const inv = parseGitInvocation(["git", "-C", "~/work", "-C", "repo", "switch", "-c", "feat/a"])!;
    assert.deepEqual(resolveGitTarget(inv, new Map(), undefined, FIXTURE_HOME), {
      cwd: `${FIXTURE_HOME}/work/repo`,
      gitDir: undefined,
    });

    const relInv = parseGitInvocation(["git", "-C", "sub", "switch", "-c", "feat/a"])!;
    assert.deepEqual(resolveGitTarget(relInv, new Map(), undefined, FIXTURE_HOME), {
      cwd: undefined,
      gitDir: undefined,
    });
    assert.deepEqual(resolveGitTarget(relInv, new Map(), "/base", FIXTURE_HOME), {
      cwd: "/base/sub",
      gitDir: undefined,
    });

    const gitDirInv = parseGitInvocation(["git", "--git-dir", "/override/.git", "switch", "-c", "feat/a"])!;
    assert.deepEqual(
      resolveGitTarget(gitDirInv, new Map([["GIT_DIR", "/env/.git"]]), "/base", FIXTURE_HOME),
      { cwd: "/base", gitDir: "/override/.git" },
    );

    const envGitDirInv = parseGitInvocation(["git", "switch", "-c", "feat/a"])!;
    assert.deepEqual(
      resolveGitTarget(envGitDirInv, new Map([["GIT_DIR", ".git"]]), "/base", FIXTURE_HOME),
      { cwd: "/base", gitDir: "/base/.git" },
    );
  });

  test("parseBranchCreation handles checkout, switch, branch, and worktree", () => {
    // checkout
    assert.deepEqual(parseBranchCreation("checkout", ["-b", "feat/a"]), {
      subcommand: "checkout",
      branch: "feat/a",
      startPoint: undefined,
    });
    assert.deepEqual(parseBranchCreation("checkout", ["-B", "feat/a", "main"]), {
      subcommand: "checkout",
      branch: "feat/a",
      startPoint: "main",
    });
    assert.deepEqual(parseBranchCreation("checkout", ["-tbfeat/a", "origin/main"]), {
      subcommand: "checkout",
      branch: "feat/a",
      startPoint: "origin/main",
    });
    assert.deepEqual(parseBranchCreation("checkout", ["-b", "feat/a", "--", "main"]), {
      subcommand: "checkout",
      branch: "feat/a",
      startPoint: undefined,
    });
    assert.equal(parseBranchCreation("checkout", ["main"]), undefined);
    assert.equal(parseBranchCreation("checkout", ["--orphan", "gh-pages"]), undefined);
    assert.equal(parseBranchCreation("checkout", ["-d", "-b", "feat/a"]), undefined);
    assert.equal(parseBranchCreation("checkout", ["-b", "feat/a", "--help"]), undefined);

    // switch
    assert.deepEqual(parseBranchCreation("switch", ["-c", "feat/a"]), {
      subcommand: "switch",
      branch: "feat/a",
      startPoint: undefined,
    });
    assert.deepEqual(parseBranchCreation("switch", ["-C", "feat/a", "HEAD"]), {
      subcommand: "switch",
      branch: "feat/a",
      startPoint: "HEAD",
    });
    assert.deepEqual(parseBranchCreation("switch", ["--create=feat/a", "origin/main"]), {
      subcommand: "switch",
      branch: "feat/a",
      startPoint: "origin/main",
    });
    assert.deepEqual(parseBranchCreation("switch", ["--force-create", "feat/a", "main"]), {
      subcommand: "switch",
      branch: "feat/a",
      startPoint: "main",
    });
    assert.equal(parseBranchCreation("switch", ["main"]), undefined);
    assert.equal(parseBranchCreation("switch", ["--orphan", "docs"]), undefined);
    assert.equal(parseBranchCreation("switch", ["--detach", "main"]), undefined);
    assert.equal(parseBranchCreation("switch", ["-c", "feat/a", "-h"]), undefined);

    // branch
    assert.deepEqual(parseBranchCreation("branch", ["feat/a"]), {
      subcommand: "branch",
      branch: "feat/a",
      startPoint: undefined,
    });
    assert.deepEqual(parseBranchCreation("branch", ["-f", "--track", "feat/a", "main"]), {
      subcommand: "branch",
      branch: "feat/a",
      startPoint: "main",
    });
    assert.equal(parseBranchCreation("branch", []), undefined);
    assert.equal(parseBranchCreation("branch", ["-a"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-vv"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-d", "feat/a"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-D", "feat/a"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-m", "a", "b"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-M", "b"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-c", "a", "b"]), undefined);
    assert.equal(parseBranchCreation("branch", ["--show-current"]), undefined);
    assert.equal(parseBranchCreation("branch", ["-u", "origin/main"]), undefined);
    assert.equal(parseBranchCreation("branch", ["--list", "feat*"]), undefined);
    assert.equal(parseBranchCreation("branch", ["--merged", "main"]), undefined);
    assert.equal(parseBranchCreation("branch", ["a", "b", "c"]), undefined);

    // worktree
    assert.deepEqual(parseBranchCreation("worktree", ["add", "-b", "feat/a", "../wt"]), {
      subcommand: "worktree",
      branch: "feat/a",
      startPoint: undefined,
    });
    assert.deepEqual(parseBranchCreation("worktree", ["add", "-B", "feat/a", "../wt", "main"]), {
      subcommand: "worktree",
      branch: "feat/a",
      startPoint: "main",
    });
    assert.deepEqual(parseBranchCreation("worktree", ["add", "-fb", "feat/a", "../wt", "origin/main"]), {
      subcommand: "worktree",
      branch: "feat/a",
      startPoint: "origin/main",
    });
    assert.deepEqual(parseBranchCreation("worktree", ["add", "-bfeat/a", "--reason", "review", "../wt"]), {
      subcommand: "worktree",
      branch: "feat/a",
      startPoint: undefined,
    });
    assert.deepEqual(parseBranchCreation("worktree", ["add", "../wt"]), {
      subcommand: "worktree",
      branch: "wt",
      startPoint: undefined,
    });
    assert.equal(parseBranchCreation("worktree", ["add", "../wt", "feat/a"]), undefined);
    assert.equal(parseBranchCreation("worktree", ["add", "-d", "../wt"]), undefined);
    assert.equal(parseBranchCreation("worktree", ["add", "--orphan", "-b", "docs", "../wt"]), undefined);
    assert.equal(parseBranchCreation("worktree", ["list"]), undefined);
  });

  test("parseGitOperation separates local updates from plain fetches, dry runs and help", () => {
    const upstream = { kind: "sync", from: undefined };
    assert.deepEqual(parseGitOperation("pull", ["--ff-only"]), upstream);
    assert.deepEqual(parseGitOperation("pull", ["-n"]), upstream);
    assert.deepEqual(parseGitOperation("pull", ["origin", "main"]), { kind: "sync", from: "origin/main" });
    assert.deepEqual(parseGitOperation("reset", ["--hard", "origin/main"]), { kind: "sync", from: "origin/main" });
    assert.deepEqual(parseGitOperation("fetch", []), { kind: "fetch", branches: [] });
    assert.deepEqual(parseGitOperation("fetch", ["-n", "origin", "main"]), { kind: "fetch", branches: [] });
    assert.deepEqual(parseGitOperation("fetch", ["origin", "+main:main"]), { kind: "fetch", branches: ["main"] });
    assert.deepEqual(parseGitOperation("fetch", ["origin", "topic:main"]), { kind: "fetch", branches: [] });

    for (const [sub, ...args] of [
      ["fetch", "--dry-run"], ["fetch", "--dry-r", "origin", "main:main"], ["fetch", "-h"], ["pull", "--dry-run"],
      ["pull", "--help"], ["pull", ".", "main"], ["merge", "--abort"], ["reset", "origin/main", "--", "file"],
      ["remote", "update"], ["status"],
    ] as const) {
      assert.equal(parseGitOperation(sub, args), undefined, [sub, ...args].join(" "));
    }
  });

  test("parseGitHead parses branch refs and ignores detached SHAs", () => {
    assert.equal(parseGitHead("ref: refs/heads/main\n"), "main");
    assert.equal(parseGitHead("ref: refs/heads/feat/widget\n"), "feat/widget");
    assert.equal(parseGitHead("0123456789abcdef0123456789abcdef01234567\n"), undefined);
    assert.equal(parseGitHead("ref: refs/tags/v1.0.0\n"), undefined);
    assert.equal(parseGitHead(""), undefined);
  });

  test("parseGitConfig extracts remotes and worktrunk.default-branch", () => {
    const config = [
      "[core]",
      "\trepositoryformatversion = 0",
      "# [remote \"commented\"]",
      '; [remote "semicolon"]',
      '[remote "origin"]',
      "\turl = https://github.com/example-org/example-repo.git",
      '[remote "upstream"]',
      "\turl = https://github.com/example-upstream/example-repo.git",
      '[remote "inline"] url = https://github.com/example-org/inline.git',
      "[branch \"main\"]",
      "\tdefault-branch = ignored",
      "\tremote = upstream",
      "\tmerge = refs/heads/trunk",
      "[Worktrunk]",
      '\tDefault-Branch = "trunk" # inline comment',
    ].join("\n");

    assert.deepEqual(parseGitConfig(config), {
      remotes: ["origin", "upstream", "inline"],
      worktrunkDefaultBranch: "trunk",
      upstreams: new Map([["main", { remote: "upstream", branch: "trunk" }]]),
      worktreeConfig: false,
    });

    assert.deepEqual(parseGitConfig("[worktrunk]\n  default-branch = develop\n"), {
      remotes: [],
      worktrunkDefaultBranch: "develop",
      upstreams: new Map(),
      worktreeConfig: false,
    });

    assert.deepEqual(parseGitConfig("[core]\n\tbare = false\n"), {
      remotes: [],
      upstreams: new Map(),
      worktreeConfig: false,
    });
  });
});

describe("git_stale_base policy decisions (fake GitRepoReader)", () => {
  const mainRepo = repoInfo({ repoId: "/repo/main/.git" });
  const masterRepo = repoInfo({ repoId: "/repo/master/.git", headBranch: "master" });
  const devRepo = repoInfo({ repoId: "/repo/dev/.git", headBranch: "dev" });
  const trunkRepo = repoInfo({ repoId: "/repo/trunk/.git", headBranch: "trunk", worktrunkDefaultBranch: "trunk" });
  const featRepo = repoInfo({ repoId: "/repo/feat/.git", headBranch: "feat/parent" });
  const localOnlyRepo = repoInfo({ repoId: "/repo/local/.git", remotes: [] });
  const detachedRepo = repoInfo({ repoId: "/repo/detached/.git", headBranch: undefined });
  const wt1Repo = { ...repoInfo({ repoId: "/repo/shared/.git" }), worktreeId: "/repo/shared/.git/worktrees/1" };
  const wt2Repo = { ...repoInfo({ repoId: "/repo/shared/.git" }), worktreeId: "/repo/shared/.git/worktrees/2" };
  const repoB = repoInfo({ repoId: "/repo/other/.git" });
  const forkRepo = repoInfo({
    repoId: "/repo/fork/.git",
    remotes: ["origin", "upstream"],
    upstreams: new Map([["main", { remote: "upstream", branch: "trunk" }]]),
  });
  const twoRemotes = repoInfo({ repoId: "/repo/two/.git", remotes: ["origin", "upstream"] });
  const tagged = repoInfo({ repoId: "/repo/tagged/.git" }, ["refs/tags/v1", "refs/remotes/origin/topic", "refs/heads/existing"]);

  const gitRepo = fakeReader({
    "/virtual/main": mainRepo,
    "/virtual/master": masterRepo,
    "/virtual/dev": devRepo,
    "/virtual/trunk": trunkRepo,
    "/virtual/feat": featRepo,
    "/virtual/local": localOnlyRepo,
    "/virtual/detached": detachedRepo,
    "/virtual/wt1": wt1Repo,
    "/virtual/wt2": wt2Repo,
    "/virtual/repoB": repoB,
    "/virtual/fork": forkRepo,
    "/virtual/two": twoRemotes,
    "/virtual/tagged": tagged,
  });

  const evalAt = (command: string, cwd: string | null = "/virtual/main") =>
    decide({ kind: "shell", command }, fixtureOptions("eval", { ...(cwd === null ? {} : { cwd }), gitRepo }));

  test("denies branch creation from implicit or explicit local default branches with exact guidance", () => {
    const d1 = evalAt("git checkout -b feat/widget");
    assert.equal(d1.kind, "deny");
    assert.equal(d1.policy, "git_stale_base");
    assert.equal(d1.bypass, STALE_BASE_BYPASS_VAR);
    assert.ok(d1.reason.includes("git fetch origin main && git checkout -b feat/widget origin/main"));
    assert.ok(d1.reason.includes("STALE_BASE_OK=1"));

    const dMaster = evalAt("git checkout -B feat/widget", "/virtual/master");
    assert.equal(dMaster.kind, "deny");
    assert.equal(dMaster.policy, "git_stale_base");
    assert.ok(dMaster.reason.includes("git fetch origin master && git checkout -B feat/widget origin/master"));

    const dDev = evalAt("git switch -c feat/widget", "/virtual/dev");
    assert.equal(dDev.kind, "deny");
    assert.equal(dDev.policy, "git_stale_base");
    assert.ok(dDev.reason.includes("git fetch origin dev && git switch -c feat/widget origin/dev"));

    const dTrunk = evalAt("git switch -c feat/widget", "/virtual/trunk");
    assert.equal(dTrunk.kind, "deny");
    assert.equal(dTrunk.policy, "git_stale_base");
    assert.ok(dTrunk.reason.includes("git fetch origin trunk && git switch -c feat/widget origin/trunk"));

    const deniedCases: ReadonlyArray<readonly [string, string | null]> = [
      ["git switch -C feat/widget", "/virtual/main"],
      ["git switch --create=feat/widget", "/virtual/main"],
      ["git switch --force-create feat/widget", "/virtual/main"],
      ["git branch feat/widget", "/virtual/main"],
      ["git branch feat/widget main", "/virtual/feat"],
      ["git switch -c feat/widget refs/heads/main", "/virtual/feat"],
      ["git switch -c feat/widget HEAD", "/virtual/main"],
      ["git switch -c feat/widget @", "/virtual/main"],
      ["git worktree add -b feat/widget ../wt", "/virtual/main"],
      ["git worktree add -B feat/widget ../wt main", "/virtual/feat"],
      ["git -C /virtual/main switch -c feat/widget", null],
      ["git -C /virtual -C main checkout -b feat/widget", null],
      ["cd /virtual/main && git switch -c feat/widget", null],
      ["git -C /virtual/wt1 pull && git -C /virtual/repoB switch -c feat/widget", null],
      ["git worktree add ../fresh", "/virtual/main"],
      ["git switch -c feat/widget && git fetch", "/virtual/main"],
      ["git fetch --dry-run && git switch -c feat/widget", "/virtual/main"],
      ["STALE_BASE_OK=0 git switch -c feat/widget", "/virtual/main"],
      ["STALE_BASE_OK=false git switch -c feat/widget", "/virtual/main"],
    ];

    for (const [command, cwd] of deniedCases) {
      const d = evalAt(command, cwd);
      assert.equal(d.kind, "deny", command);
      assert.equal(d.policy, "git_stale_base", command);
      assert.equal(d.bypass, STALE_BASE_BYPASS_VAR, command);
    }
  });

  test("allows stacked branches, zero remotes, detached/orphan, remote/explicit start-points, prior fetches, and bypass", () => {
    const allowedCases: ReadonlyArray<readonly [string, string | null]> = [
      ["git switch -c feat/child", "/virtual/feat"],
      ["git switch -c feat/child feat/parent", "/virtual/main"],
      ["git switch -c feat/widget", "/virtual/local"],
      ["git switch -c feat/widget", "/virtual/detached"],
      ["git checkout --orphan gh-pages", "/virtual/main"],
      ["git switch --orphan docs", "/virtual/main"],
      ["git worktree add --orphan -b docs ../wt", "/virtual/main"],
      ["git switch -c feat/widget origin/main", "/virtual/main"],
      ["git switch -c feat/widget upstream/main", "/virtual/main"],
      ["git switch -c feat/widget FETCH_HEAD", "/virtual/main"],
      ["git switch -c feat/widget refs/remotes/origin/main", "/virtual/main"],
      ["git checkout -b fix/parser 1a2b3c4", "/virtual/main"],
      ["git switch -c fix/parser HEAD~2", "/virtual/main"],
      ["git branch bp v1.0.0", "/virtual/main"],
      ["git fetch && git switch -c feat/widget origin/main", "/virtual/main"],
      ["git fetch origin main && git checkout -b feat/widget FETCH_HEAD", "/virtual/main"],
      ["git pull --ff-only && git switch -c feat/widget", "/virtual/main"],
      ["git -C /virtual/wt1 pull && git -C /virtual/wt2 switch -c feat/widget", null],
      ["STALE_BASE_OK=1 git switch -c feat/widget", "/virtual/main"],
      ["git branch", "/virtual/main"],
      ["git branch -a", "/virtual/main"],
      ["git branch -vv", "/virtual/main"],
      ["git branch -d feat/old", "/virtual/main"],
      ["git branch -D feat/old", "/virtual/main"],
      ["git branch -m a b", "/virtual/main"],
      ["git branch -M b", "/virtual/main"],
      ["git branch -c a b", "/virtual/main"],
      ["git branch --show-current", "/virtual/main"],
      ["git branch -u origin/main", "/virtual/main"],
      ["git branch --list 'feat*'", "/virtual/main"],
      ["git checkout main", "/virtual/main"],
      ["git switch main", "/virtual/main"],
      ["git worktree add ../existing", "/virtual/tagged"],
      ["git worktree add ../wt existing", "/virtual/tagged"],
      ["git worktree add -d ../wt", "/virtual/main"],
      ["git switch -c feat/widget", null],
      ["git switch -c feat/widget", "/home/fixture/nonexistent"],
    ];

    for (const [command, cwd] of allowedCases) {
      assert.equal(evalAt(command, cwd).kind, "pass", command);
    }
  });

  test("unhatched denials beat git_stale_base; git_stale_base beats asks", () => {
    const hookBypass = evalAt("git -c core.hooksPath=/dev/null switch -c feat/widget");
    assert.equal(hookBypass.kind, "deny");
    assert.equal(hookBypass.policy, "git_hook_bypass");

    const destructive = evalAt("git switch -c feat/widget && git push -f");
    assert.equal(destructive.kind, "deny");
    assert.equal(destructive.policy, "destructive");

    const vsWipe = evalAt("git switch -c feat/widget && git reset --hard");
    assert.equal(vsWipe.kind, "deny");
    assert.equal(vsWipe.policy, "git_stale_base");
  });

  const check = (kind: "deny" | "pass", cases: ReadonlyArray<readonly [string, string | null]>) => {
    for (const [command, cwd] of cases) {
      const d = evalAt(command, cwd);
      assert.equal(d.kind, kind, command);
      if (d.kind === "deny") assert.equal(d.policy, "git_stale_base", command);
    }
  };
  const main = "/virtual/main";
  const feat = "/virtual/feat";

  test("a plain fetch leaves the local branch stale; a successful local update refreshes it", () => {
    check("deny", [
      ["git fetch && git switch -c child", main],
      ["git fetch origin main && git branch child", main],
      ["git fetch origin topic:topic && git branch child", main],
      ["git remote update && git branch child", main],
      ["git pull origin topic && git branch child", main],
      ["git pull && git branch child main", feat],
      ["git merge origin/topic && git branch child", main],
    ]);
    check("pass", [
      ["git pull && git branch child", main],
      ["git pull --rebase origin main && git branch child", main],
      ["git fetch && git merge --ff-only origin/main && git branch child", main],
      ["git fetch && git reset --soft @{u} && git branch child", main],
      ["git fetch origin main:main && git switch -c child main", feat],
      ["git branch -f main origin/main && git switch -c child main", feat],
      ["(git pull) && git branch child", main],
      ["git pull && git checkout --detach && git switch -c child", main],
    ]);
  });

  test("an update counts only on the path where it succeeded", () => {
    check("deny", [
      ["git pull || git branch child", main],
      ["git pull; git branch child", main],
      ["git pull\ngit branch child", main],
      ["git pull & git branch child", main],
      ["git pull | cat && git branch child", main],
      ["true || git pull; git branch child", main],
      ["git pull || true && git branch child", main],
      ["git pull || return 1; git branch child", main],
      ["if test -f x; then git pull; fi; git branch child", main],
      ["for r in a b; do git pull; done; git branch child", main],
      ["case x in y) git pull ;; esac; git branch child", main],
      ["! git pull && git branch child", main],
      ["find . -name x -exec git pull \\; && git branch child", main],
      ["refresh() { git pull; }; git branch child", main],
    ]);
    check("pass", [
      ["git pull || exit 1; git branch child", main],
      ["git pull || { echo failed; exit 1; }\ngit branch child", main],
      ["die() { exit 1; }; git pull || die; git branch child", main],
      ["(git pull || exit 1) && git branch child", main],
      ["sync() { git pull || return 1; }; sync && git branch child", main],
      ["if git pull; then git branch child; fi", main],
      ["if ! git pull; then exit 1; fi; git branch child", main],
      ["git status && git pull && git branch child", main],
      ["out=$(git pull) && git branch child", main],
      ["bash -c 'git pull' && git branch child", main],
      ["refresh() { git pull; }; refresh && git branch child", main],
    ]);
  });

  test("directory changes stay in their shell and substitutions run where they stand", () => {
    check("deny", [
      ["(cd /virtual/local) && git branch child", main],
      ["(cd /virtual/local; git status); git branch child", main],
      ["cd /virtual/local | cat; git branch child", main],
      ["cd /virtual/local & git branch child", main],
      ["bash -c 'cd /virtual/local'; git branch child", main],
      ["echo $(git branch child); git pull", main],
      ["echo $(git branch child); cd /virtual/local", main],
      ["x=$(git branch child) && cd /virtual/local", main],
      ["echo \"$(cd /virtual/local)\" && git branch child", main],
      ["cd /virtual/local || git branch child", main],
      ["cd /virtual/local || { git branch child; }", main],
      ["if cd /virtual/local; then :; else git branch child; fi", main],
      ["{ cd /virtual/main; }; git branch child", feat],
      ["eval 'cd /virtual/main'; git branch child", feat],
      ["cat <<EOF\n$(git branch child)\nEOF", main],
      ["{ echo a; } > \"$(git branch child)\"", main],
      ["files=($(git branch child))", main],
      ["child() { git branch child; }; child", main],
      ["function child { git branch child; }\nchild", main],
    ]);
    check("pass", [
      ["cd /virtual/feat && git branch child", main],
      ["cd /virtual/feat\ngit branch child", main],
      ["cd /virtual/feat && git status; git branch child", main],
      ["cd /virtual/feat || exit 1; git branch child", main],
      ["(cd /virtual/feat && git branch child)", main],
    ]);
  });

  test("HEAD moves carry across chained commands, per worktree", () => {
    check("deny", [
      ["git switch main && git branch child", feat],
      ["git checkout main && git switch -c child", feat],
      ["git checkout --detach main && git branch child", feat],
      ["(git switch main) && git branch child", feat],
      ["git switch main; git branch child", feat],
      ["git switch missing; git branch child", main],
      ["git switch feat/parent && git switch - && git branch child", main],
      ["git switch - && git branch child", feat],
      ["git checkout README.md && git branch child", main],
      ["git checkout -- main && git branch child", main],
      ["for b in a b; do git branch $b; git switch main; done", feat],
      ["git -C /virtual/wt1 switch feat/parent && git -C /virtual/wt2 branch child", null],
    ]);
    check("pass", [
      ["git switch -c parent origin/main && git switch -c child", main],
      ["git switch feat/parent && git branch child", main],
      ["git checkout topic && git branch child", "/virtual/tagged"],
      ["git checkout v1 && git branch child", "/virtual/tagged"],
      ["git checkout 1a2b3c4 && git branch child", main],
      ["git checkout --track origin/topic && git branch child", main],
      ["STALE_BASE_OK=1 git switch -c parent && git switch -c child", main],
      ["git checkout --orphan docs && git switch -c child", main],
      ["git -C /virtual/wt1 switch feat/parent && git -C /virtual/wt1 branch child", null],
    ]);
  });

  test("abbreviated options and identity revisions are recognised", () => {
    check("deny", [
      ["git switch --creat child", main],
      ["git switch --force-c child", main],
      ["git pull --dry-r && git branch child", main],
      ...["heads/main", "main~0", "main^0", "main^{commit}", "main@{0}", "refs/heads/main^{}"].map(
        (start) => [`git branch child '${start}'`, feat] as const),
      ...["HEAD~0", "@~0", "HEAD^0", "HEAD@{0}", "HEAD~0^0"].map((start) => [`git branch child '${start}'`, main] as const),
    ]);
    check("pass", [
      ["git switch --det main", feat],
      ["git branch --show-c", main],
      ["git branch child HEAD~2", main],
      ["git branch child main^", main],
      ["git branch child 'main@{u}'", main],
    ]);
  });

  test("known directory expansions and wrapper directories resolve", () => {
    check("deny", [
      ['git -C "$PWD" switch -c child', main],
      ["git -C ${PWD}/../main branch child", main],
      ["cd $(pwd) && git branch child", main],
      ['cd "$(git rev-parse --show-toplevel)" && git branch child', main],
      ["env -C /virtual/main git branch child", feat],
      ["env --chdir=../main git branch child", feat],
      ["sudo -D /virtual/main git branch child", feat],
      ["env -C /virtual/local true; git branch child", main],
      ["env -C /virtual/main bash -c 'git branch child'", feat],
    ]);
    check("pass", [
      ["env -C /virtual/feat git branch child", main],
      ["cd $UNKNOWN && git branch child", main],
    ]);
    assert.equal(resolveDir("$PWDX/a", "/base", FIXTURE_HOME), undefined);
    assert.equal(resolveDir("${HOME}/a", "/base", FIXTURE_HOME), `${FIXTURE_HOME}/a`);
    assert.equal(resolveDir("$(echo /x)", "/base", FIXTURE_HOME), undefined);
  });

  test("literal scripts piped into a shell are inspected; comments are not", () => {
    check("deny", [
      ["printf '%s\\n' 'git branch child' | bash", main],
      ["echo git branch child | sh", main],
      ["echo git branch child |\n  sh -s", main],
      ["git branch child # example", main],
      ["# note\ngit branch child", main],
    ]);
    check("pass", [
      ["echo git branch child | cat", main],
      ["# git branch child", main],
      ["git status # it's fine; git branch child", main],
    ]);
  });

  test("guidance quotes arguments and keeps the repository, operation and path", () => {
    const reason = (command: string, cwd: string | null = main) => {
      const d = evalAt(command, cwd);
      assert.equal(d.kind, "deny", command);
      return d.kind === "deny" ? d.reason : "";
    };
    const expected: ReadonlyArray<readonly [string, string | null, string]> = [
      ["git switch -c 'topic;demo'", main, "`git fetch origin main && git switch -c 'topic;demo' origin/main`"],
      ["git worktree add -b x '../a b' main", main, "`git fetch origin main && git worktree add -b x '../a b' origin/main`"],
      ["git worktree add ../fresh", main, "`git fetch origin main && git worktree add -b fresh ../fresh origin/main`"],
      ["git branch -f x", main, "`git fetch origin main && git branch -f x origin/main`"],
      [
        "cd /virtual/repoB && git --work-tree /w switch -c x", main,
        "`git -C /virtual/repoB --work-tree /w fetch origin main && git -C /virtual/repoB --work-tree /w switch -c x origin/main`",
      ],
      ["git switch -c x", "/virtual/fork", "`git fetch upstream trunk && git switch -c x upstream/trunk`"],
    ];
    for (const [command, cwd, text] of expected) assert.ok(reason(command, cwd).includes(text), reason(command, cwd));
    assert.ok(!reason("git switch -c x", "/virtual/two").includes("git fetch"));
    assert.ok(!reason('git switch -c "$NAME"').includes("git fetch"));
  });

  test("each target is read once, and unbounded control flow denies quickly", () => {
    let reads = 0;
    const counting: GitRepoReader = (target) => {
      reads += 1;
      return gitRepo(target);
    };
    const command = Array.from({ length: 250 }, (_, i) => `git fetch; git branch b${i} origin/main`).join("; ");
    assert.equal(decide({ kind: "shell", command }, fixtureOptions("eval", { cwd: main, gitRepo: counting })).kind, "pass");
    assert.equal(reads, 1);

    const started = performance.now();
    const loops = `${"for a in b; do ".repeat(30)}git branch x origin/main; git switch y${"; done".repeat(30)}`;
    const parens = `${"(".repeat(5000)}git branch x origin/main${")".repeat(5000)}`;
    for (const hostile of [loops, parens]) {
      const d = evalAt(hostile);
      assert.equal(d.kind, "deny");
      assert.equal(d.kind === "deny" && d.policy, "policy_input");
    }
    assert.ok(performance.now() - started < 2000);
  });

  test("cd inside a nested shell does not leak to outer commands", () => {
    assert.equal(evalAt("bash -c 'cd /virtual/main && git status' && git switch -c feat/widget", null).kind, "pass");
    assert.equal(
      evalAt("bash -c 'cd /virtual/main && git status' && git switch -c feat/widget", "/virtual/feat").kind,
      "pass",
    );
  });
});

describe("readGitRepoFromFs contract tests", () => {
  test("reads standard repo from root and nested subdirectory", () => {
    const root = tempDir("std-repo");
    const sub = join(root, "packages", "core");
    mkdirSync(sub, { recursive: true });
    makeStandardRepo(root, {
      head: "ref: refs/heads/main\n",
      config: '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n',
    });

    const fromRoot = readGitRepoFromFs({ cwd: root, gitDir: undefined });
    const fromSub = readGitRepoFromFs({ cwd: sub, gitDir: undefined });
    assert.ok(fromRoot);
    assert.deepEqual({ ...fromSub, hasRef: undefined }, { ...fromRoot, hasRef: undefined });
    assert.equal(fromRoot.headBranch, "main");
    assert.deepEqual(fromRoot.remotes, ["origin"]);
    assert.equal(fromRoot.worktrunkDefaultBranch, undefined);
  });

  test("reads linked worktrees with absolute and relative gitdir, commondir, and config.worktree override", () => {
    const base = tempDir("wt-repo");
    const mainDir = join(base, "main");
    const wtAbs = join(base, "wt-abs");
    const wtRel = join(base, "wt-rel");
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(wtAbs, { recursive: true });
    mkdirSync(wtRel, { recursive: true });

    const commonGitDir = join(mainDir, ".git");
    makeStandardRepo(mainDir, {
      head: "ref: refs/heads/main\n",
      config: '[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n[worktrunk]\n\tdefault-branch = main\n[extensions]\n\tworktreeConfig = true\n',
    });

    const wtAbsGitDir = join(commonGitDir, "worktrees", "wt-abs");
    mkdirSync(wtAbsGitDir, { recursive: true });
    writeFileSync(join(wtAbsGitDir, "HEAD"), "ref: refs/heads/feat/abs\n");
    writeFileSync(join(wtAbsGitDir, "commondir"), "../..\n");
    writeFileSync(join(wtAbs, ".git"), `gitdir: ${wtAbsGitDir}\n`);

    const wtRelGitDir = join(commonGitDir, "worktrees", "wt-rel");
    mkdirSync(wtRelGitDir, { recursive: true });
    writeFileSync(join(wtRelGitDir, "HEAD"), "ref: refs/heads/trunk\n");
    writeFileSync(join(wtRelGitDir, "commondir"), "../..\n");
    writeFileSync(join(wtRelGitDir, "config.worktree"), '[worktrunk]\n\tdefault-branch = trunk\n[remote "local"]\n\turl = x\n');
    writeFileSync(join(wtRel, ".git"), "gitdir: ../main/.git/worktrees/wt-rel\n");

    const mainInfo = readGitRepoFromFs({ cwd: mainDir, gitDir: undefined });
    const absInfo = readGitRepoFromFs({ cwd: wtAbs, gitDir: undefined });
    const relInfo = readGitRepoFromFs({ cwd: wtRel, gitDir: undefined });

    assert.ok(mainInfo && absInfo && relInfo);
    assert.equal(absInfo.repoId, mainInfo.repoId);
    assert.equal(relInfo.repoId, mainInfo.repoId);
    assert.equal(absInfo.headBranch, "feat/abs");
    assert.deepEqual(absInfo.remotes, ["origin"]);
    assert.equal(absInfo.worktrunkDefaultBranch, "main");
    assert.equal(relInfo.headBranch, "trunk");
    assert.equal(relInfo.worktrunkDefaultBranch, "trunk");
    assert.deepEqual(relInfo.remotes, ["origin", "local"]);
    assert.deepEqual(mainInfo.remotes, ["origin"]);

    // Explicit gitfiles follow the same pointer as discovery.
    for (const wt of [wtAbs, wtRel]) {
      assert.deepEqual(
        { ...readGitRepoFromFs({ cwd: wt, gitDir: join(wt, ".git") }), hasRef: undefined },
        { ...readGitRepoFromFs({ cwd: wt, gitDir: undefined }), hasRef: undefined },
      );
    }
    for (const command of ["git --git-dir=.git branch fresh", "GIT_DIR=.git git branch fresh"]) {
      assert.equal(decide({ kind: "shell", command }, fixtureOptions("eval", { cwd: wtRel })).kind, "deny", command);
    }

    // End-to-end cross-worktree pull of a shared branch unlocks branch creation in the sibling worktree
    const crossFetch = decide(
      { kind: "shell", command: `git -C ${mainDir} pull && git -C ${wtAbs} switch -c feat/widget main` },
      fixtureOptions(),
    );
    assert.equal(crossFetch.kind, "pass");

    const blockedMain = decide(
      { kind: "shell", command: `cd ${mainDir} && git switch -c feat/widget` },
      fixtureOptions(),
    );
    assert.equal(blockedMain.kind, "deny");
    assert.equal(blockedMain.policy, "git_stale_base");
  });

  test("handles worktrunk.default-branch, local-only repos, detached HEAD, bare repos, and nonexistent dirs", () => {
    const trunkDir = tempDir("trunk");
    makeStandardRepo(trunkDir, {
      head: "ref: refs/heads/trunk\n",
      config: '[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n[worktrunk]\n\tdefault-branch = trunk\n',
    });
    const trunkInfo = readGitRepoFromFs({ cwd: trunkDir, gitDir: undefined });
    assert.equal(trunkInfo?.worktrunkDefaultBranch, "trunk");

    const localDir = tempDir("local-only");
    makeStandardRepo(localDir, { head: "ref: refs/heads/main\n", config: "[core]\n\tbare = false\n" });
    assert.deepEqual(readGitRepoFromFs({ cwd: localDir, gitDir: undefined })?.remotes, []);

    const detachedDir = tempDir("detached");
    makeStandardRepo(detachedDir, {
      head: "abcdef0123456789abcdef0123456789abcdef01\n",
      config: '[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n',
    });
    assert.equal(readGitRepoFromFs({ cwd: detachedDir, gitDir: undefined })?.headBranch, undefined);

    const bareDir = tempDir("bare");
    writeFileSync(join(bareDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(bareDir, "config"), '[core]\n\tbare = true\n[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n');
    const bareInfo = readGitRepoFromFs({ cwd: bareDir, gitDir: undefined });
    assert.equal(bareInfo?.headBranch, "main");
    assert.deepEqual(bareInfo?.remotes, ["origin"]);

    // Nonexistent synthetic path fails open immediately without walking up
    assert.equal(readGitRepoFromFs({ cwd: "/home/fixture/does-not-exist", gitDir: undefined }), undefined);
    assert.equal(readGitRepoFromFs({ cwd: undefined, gitDir: undefined }), undefined);
  });
});

describe("git metadata reads", () => {
  const origin = '[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n';

  test("worktree config applies to the main worktree only when the extension is on", () => {
    for (const enabled of [true, false]) {
      const dir = tempDir("worktree-config");
      makeStandardRepo(dir, {
        head: "ref: refs/heads/trunk\n",
        config: `[extensions]\n\tworktreeConfig = ${enabled}\n`,
      });
      writeFileSync(join(dir, ".git", "config.worktree"), `[worktrunk]\n\tdefault-branch = trunk\n${origin}`);
      const info = readGitRepoFromFs({ cwd: dir, gitDir: undefined })!;
      assert.deepEqual(info.remotes, enabled ? ["origin"] : []);
      assert.equal(info.worktrunkDefaultBranch, enabled ? "trunk" : undefined);
    }
  });

  test("hasRef finds loose and packed refs", () => {
    const dir = tempDir("refs");
    makeStandardRepo(dir, { head: "ref: refs/heads/main\n", config: origin });
    mkdirSync(join(dir, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(dir, ".git", "refs", "heads", "loose"), "x");
    const info = () => readGitRepoFromFs({ cwd: dir, gitDir: undefined })!;
    assert.equal(info().hasRef("refs/heads/loose"), true);
    assert.equal(info().hasRef("refs/heads/packed"), false);
    writeFileSync(join(dir, ".git", "packed-refs"), "# pack-refs with: peeled\nabc refs/heads/packed\n");
    assert.equal(info().hasRef("refs/heads/packed"), true);
    assert.equal(info().hasRef("refs/heads/pack"), false);
  });

  test("never opens a denied path, through a pointer or a symlink", () => {
    const home = tempDir("denied-home");
    const secret = join(home, ".ssh");
    mkdirSync(secret);
    writeFileSync(join(secret, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(secret, "config"), origin);
    const pointer = tempDir("denied-pointer");
    writeFileSync(join(pointer, ".git"), `gitdir: ${secret}\n`);
    const linked = tempDir("denied-link");
    mkdirSync(join(linked, ".git"));
    symlinkSync(join(secret, "HEAD"), join(linked, ".git", "HEAD"));
    symlinkSync(join(secret, "config"), join(linked, ".git", "config"));

    for (const cwd of [pointer, linked, secret]) {
      assert.deepEqual(readGitRepoFromFs({ cwd, gitDir: undefined })?.remotes, ["origin"], "control: readable without a deny list");
      const guarded = gitRepoReader((path) => path.startsWith(realpathSync(secret)));
      const info = guarded({ cwd, gitDir: undefined });
      assert.deepEqual([info?.headBranch, info?.remotes], [undefined, []], cwd);
    }
    for (const cwd of [pointer, linked]) {
      assert.equal(decide({ kind: "shell", command: "git branch x" }, fixtureOptions("eval", { cwd, home })).kind, "pass");
    }
  });

  test("skips oversized and special files without blocking", () => {
    const big = tempDir("oversized");
    makeStandardRepo(big, { head: "ref: refs/heads/main\n", config: origin + "#".repeat(MAX_METADATA_BYTES) });
    assert.deepEqual(readGitRepoFromFs({ cwd: big, gitDir: undefined })?.remotes, []);

    const fifo = tempDir("fifo");
    mkdirSync(join(fifo, ".git"));
    execFileSync("mkfifo", [join(fifo, ".git", "HEAD"), join(fifo, ".git", "config")]);
    const info = readGitRepoFromFs({ cwd: fifo, gitDir: undefined });
    assert.deepEqual([info?.headBranch, info?.remotes], [undefined, []]);
  });
});

describe("git_stale_base across adapters and CLI", () => {
  const repoDir = tempDir("adapters-repo");
  makeStandardRepo(repoDir, {
    head: "ref: refs/heads/main\n",
    config: '[remote "origin"]\n\turl = https://github.com/example-org/example-repo.git\n',
  });

  const cmd = "git switch -c feat/widget";
  const baseOpts = { home: FIXTURE_HOME, secretPaths: fixtureOptions().secretPaths!, emails: [] };

  test("claude, codex, antigravity, grok, opencode, and pi deny uniformly", () => {
    const claude = evaluateClaude({ tool_name: "Bash", tool_input: { command: cmd }, cwd: repoDir }, baseOpts);
    assert.equal(claude.exitCode, 2);
    assert.match(claude.stderr, /STALE_BASE_OK=1/);

    const codex = evaluateCodex({ tool_name: "Bash", tool_input: { command: cmd }, cwd: repoDir }, baseOpts);
    assert.equal(codex.exitCode, 2);
    assert.match(codex.stderr, /STALE_BASE_OK=1/);

    const agyFromArgs = evaluateAntigravity(
      { toolCall: { name: "run_command", args: { CommandLine: cmd, Cwd: repoDir } } },
      baseOpts,
    );
    assert.equal(agyFromArgs.exitCode, 0);
    assert.equal((JSON.parse(agyFromArgs.stdout) as { decision: string }).decision, "deny");

    const agyFromOpts = evaluateAntigravity(
      { toolCall: { name: "run_command", args: { CommandLine: cmd } } },
      { ...baseOpts, cwd: repoDir },
    );
    assert.equal((JSON.parse(agyFromOpts.stdout) as { decision: string }).decision, "deny");

    const grok = evaluateGrok({ toolName: "run_terminal_command", toolInput: { command: cmd, cwd: repoDir } }, baseOpts);
    assert.equal(grok.exitCode, 2);
    assert.match(grok.stderr, /STALE_BASE_OK=1/);

    const oc = evaluateOpenCode({ action: "bash", resources: [cmd] }, { ...baseOpts, cwd: repoDir });
    assert.equal(oc.kind, "deny");
    assert.equal(oc.policy, "git_stale_base");

    const pi = evaluatePi("bash", { command: cmd }, { ...baseOpts, cwd: repoDir });
    assert.equal(pi?.block, true);
    assert.match(pi?.reason ?? "", /STALE_BASE_OK=1/);
  });

  test("cli eval accepts optional cwd", () => {
    const out = run(
      "eval",
      { ok: true, text: JSON.stringify({ kind: "shell", command: cmd, cwd: repoDir }) },
      baseOpts,
    );
    assert.equal(out.exitCode, 0);
    const parsed = JSON.parse(out.stdout) as { decision: string; policy: string };
    assert.equal(parsed.decision, "deny");
    assert.equal(parsed.policy, "git_stale_base");

    const withoutCwd = run("eval", { ok: true, text: JSON.stringify({ kind: "shell", command: cmd }) }, baseOpts);
    assert.equal((JSON.parse(withoutCwd.stdout) as { decision: string }).decision, "pass");
  });
});
