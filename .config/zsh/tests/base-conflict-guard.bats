#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

_git_at_least_254() {
  local ver
  ver="$("$1" --version 2>/dev/null | awk '{print $3}')"
  case "$ver" in
  1.* | 2.[0-9] | 2.[0-9].* | 2.[0-4][0-9] | 2.[0-4][0-9].* | 2.5[0-3] | 2.5[0-3].*) return 1 ;;
  esac
  return 0
}

_discover_git254() {
  local dir
  for dir in "${_nix_profile_bins[@]}" /opt/homebrew/bin; do
    [ -x "$dir/git" ] || continue
    _git_at_least_254 "$dir/git" || continue
    printf '%s\n' "$dir/git"
    return 0
  done
  return 1
}

_discover_nix() {
  local dir
  if command -v nix >/dev/null 2>&1; then
    command -v nix
    return 0
  fi
  for dir in "${_nix_profile_bins[@]}"; do
    if [ -x "$dir/nix" ]; then
      printf '%s\n' "$dir/nix"
      return 0
    fi
  done
  return 1
}

setup_file() {
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_COMMON_DIR GIT_PREFIX
  export HOOK_SCRIPT="$BATS_FILE_TMPDIR/base-conflict-guard"
  export HOOK_META="$BATS_FILE_TMPDIR/hook-meta.txt"
  export NIX_SKIP_REASON=""

  local nix_bin
  nix_bin="$(_discover_nix || true)"
  if [ -z "$nix_bin" ]; then
    NIX_SKIP_REASON="nix required to render home-shared.nix"
    return 0
  fi

  local home_shared="$BATS_TEST_DIRNAME/../../nix/modules/home-shared.nix"
  export BCG_HOME_SHARED="$home_shared"

  # Stands in for pkgs.coreutils: the real timeout, with a deadline a test can cut.
  export BCG_COREUTILS="$BATS_FILE_TMPDIR/coreutils"
  mkdir -p "$BCG_COREUTILS/bin"
  cat >"$BCG_COREUTILS/bin/timeout" <<EOF
#!/bin/sh
[ "\$1 \$2 \$3" = "-k 1 15" ] || { echo "unexpected timeout arguments: \$*" >&2; exit 125; }
shift 3
exec "$(command -v timeout)" -k 1 "\${TEST_DEADLINE:-15}" "\$@"
EOF
  chmod +x "$BCG_COREUTILS/bin/timeout"

  "$nix_bin" eval --raw --impure --expr '
    (import (builtins.toPath (builtins.getEnv "BCG_HOME_SHARED")) {
      pkgs.coreutils = builtins.getEnv "BCG_COREUTILS";
      lib = {};
      config = { xdg.configHome = "/xdg"; };
    }).xdg.configFile."git/hooks/base-conflict-guard".text
  ' >"$HOOK_SCRIPT"
  chmod +x "$HOOK_SCRIPT"

  "$nix_bin" eval --raw --impure --expr '
    let
      m = import (builtins.toPath (builtins.getEnv "BCG_HOME_SHARED")) {
        pkgs = {};
        lib = {};
        config = { xdg.configHome = "/xdg"; };
      };
      s = m.programs.git.settings;
      f = m.xdg.configFile."git/hooks/base-conflict-guard";
    in
      "${s.hook.base-conflict-guard.command}\n${s.hook.base-conflict-guard.event}\n${if f.executable then "true" else "false"}\n"
  ' >"$HOOK_META"
}

setup() {
  [ -z "$NIX_SKIP_REASON" ] || skip "$NIX_SKIP_REASON"
  setup_test_home
  local git254
  git254="$(_discover_git254 || true)"
  [ -n "$git254" ] || skip "no git >= 2.54 available (config hooks unsupported)"
  ln -s "$git254" "$TEST_BIN/git"

  mkdir -p "$XDG_CONFIG_HOME/git"
  git config --global user.name "Bats"
  git config --global user.email "bats@example.com"
  git config --global init.defaultBranch main
  git config --global hook.base-conflict-guard.command "$HOOK_SCRIPT"
  git config --global hook.base-conflict-guard.event pre-push
}

# Create a bare remote with an initial commit on $branch (default: main) and a
# clone ready to branch from it. Sets $REMOTE and $REPO.
setup_remote_and_clone() {
  local branch="${1:-main}"
  local extra_init="${2:-}"
  REMOTE="$BATS_TEST_TMPDIR/remote.git"
  REPO="$BATS_TEST_TMPDIR/repo"
  local seed="$BATS_TEST_TMPDIR/seed"

  if [ -n "$extra_init" ]; then
    git init "$extra_init" --bare -b "$branch" "$REMOTE" >/dev/null
    git init "$extra_init" -b "$branch" "$seed" >/dev/null
  else
    git init --bare -b "$branch" "$REMOTE" >/dev/null
    git init -b "$branch" "$seed" >/dev/null
  fi

  printf 'line 1\n' >"$seed/shared.txt"
  printf 'alpha\n' >"$seed/space file.txt"
  git -C "$seed" add shared.txt "space file.txt"
  git -C "$seed" commit -m "initial" >/dev/null
  git -C "$seed" remote add origin "$REMOTE"
  ALLOW_BASE_CONFLICT=1 git -C "$seed" push -u origin "$branch" >/dev/null 2>&1

  git clone --quiet "$REMOTE" "$REPO"
}

# Advance $branch on $remote_path via a throwaway clone without touching $REPO.
advance_remote() {
  local remote_path=$1
  local branch=$2
  local file=$3
  local content=$4
  local updater="$BATS_TEST_TMPDIR/updater-${RANDOM}"

  git clone --quiet --branch "$branch" "$remote_path" "$updater"
  printf '%s\n' "$content" >"$updater/$file"
  git -C "$updater" add "$file"
  git -C "$updater" commit -m "remote update $file" >/dev/null
  ALLOW_BASE_CONFLICT=1 git -C "$updater" push --quiet origin "$branch"
}

# Tip of $2 (default: main) on the bare repository $1.
tip() {
  git -C "$1" rev-parse "refs/heads/${2:-main}"
}

# Push from $REPO with git's own trace on, so a test can count the hook's fetches.
traced_push() {
  : >"$BATS_TEST_TMPDIR/trace"
  GIT_TRACE="$BATS_TEST_TMPDIR/trace" run git -C "$REPO" push "$@"
}

fetches() {
  grep -c 'built-in: git fetch' "$BATS_TEST_TMPDIR/trace" || true
}

commit_file() {
  local repo=$1
  local file=$2
  local content=$3
  local msg=$4

  printf '%s\n' "$content" >"$repo/$file"
  git -C "$repo" add "$file"
  git -C "$repo" commit -m "$msg" >/dev/null
}

@test "home-shared.nix wires base-conflict-guard as a pre-push config hook with valid POSIX sh" {
  local cmd event executable
  cmd="$(sed -n '1p' "$HOOK_META")"
  event="$(sed -n '2p' "$HOOK_META")"
  executable="$(sed -n '3p' "$HOOK_META")"

  [ "$cmd" = "/xdg/git/hooks/base-conflict-guard" ]
  [ "$event" = "pre-push" ]
  [ "$executable" = "true" ]

  run sh -n "$HOOK_SCRIPT"
  [ "$status" -eq 0 ]
}

@test "blocks pushing a brand-new branch that conflicts with remote default branch" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/conflict
  commit_file "$REPO" "shared.txt" "branch edit" "branch shared"
  commit_file "$REPO" "space file.txt" "branch space edit" "branch space"

  advance_remote "$REMOTE" main "shared.txt" "remote edit"
  advance_remote "$REMOTE" main "space file.txt" "remote space edit"

  run git -C "$REPO" push origin feat/conflict

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/conflict" conflicts with origin/main.'* ]]
  [[ "$output" == *"  shared.txt"* ]]
  [[ "$output" == *"  space file.txt"* ]]
  [[ "$output" == *"  git rebase $(tip "$REMOTE")"* ]]
  [[ "$output" == *"ALLOW_BASE_CONFLICT=1 git push"* ]]
  [[ "$output" == *"git config guard.allowBaseConflict true"* ]]
  ! git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/conflict
  [ -z "$(git -C "$REPO" status --porcelain)" ]
}

@test "runs even when a repo sets core.hooksPath and via -c config hook override" {
  setup_remote_and_clone
  mkdir -p "$REPO/.custom-hooks"
  printf '#!/bin/sh\ncat >"%s"\n' "$BATS_TEST_TMPDIR/hookdir-stdin" >"$REPO/.custom-hooks/pre-push"
  chmod +x "$REPO/.custom-hooks/pre-push"
  git -C "$REPO" config core.hooksPath .custom-hooks
  git -C "$REPO" checkout -q -b feat/hooks-path
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$REPO" push origin feat/hooks-path
  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/hooks-path"'* ]]
  ! git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/hooks-path

  # The directory hook still runs, with its own copy of the ref list.
  ALLOW_BASE_CONFLICT=1 git -C "$REPO" push --quiet --dry-run origin feat/hooks-path
  grep -q '^refs/heads/feat/hooks-path .* refs/heads/feat/hooks-path 0*$' "$BATS_TEST_TMPDIR/hookdir-stdin"

  # Also verify direct -c hook invocation with global config cleared.
  git config --global --unset hook.base-conflict-guard.command
  git config --global --unset hook.base-conflict-guard.event
  run git -C "$REPO" \
    -c "hook.base-conflict-guard.command=$HOOK_SCRIPT" \
    -c "hook.base-conflict-guard.event=pre-push" \
    push origin feat/hooks-path
  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/hooks-path" conflicts with origin/main.'* ]]
}

@test "allows pushing a brand-new branch when remote default branch advanced without conflicts" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/clean
  commit_file "$REPO" "feature.txt" "new feature" "add feature"

  advance_remote "$REMOTE" main "other.txt" "remote other"

  run git -C "$REPO" push origin feat/clean

  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/clean
}

@test "skips updates to an existing remote branch even when remote main later conflicts" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/existing
  commit_file "$REPO" "shared.txt" "branch v1" "branch v1"
  git -C "$REPO" push --quiet origin feat/existing

  advance_remote "$REMOTE" main "shared.txt" "remote conflicting change"
  commit_file "$REPO" "shared.txt" "branch v2" "branch v2"

  traced_push origin feat/existing

  [ "$status" -eq 0 ]
  [ "$(fetches)" -eq 0 ]
}

@test "skips remote branch deletions and tag pushes" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/delete-me
  commit_file "$REPO" "shared.txt" "branch change" "branch change"
  git -C "$REPO" push --quiet origin feat/delete-me

  advance_remote "$REMOTE" main "shared.txt" "remote conflict"

  git -C "$REPO" tag v1.0
  run git -C "$REPO" push origin v1.0
  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/tags/v1.0

  run git -C "$REPO" push origin :feat/delete-me
  [ "$status" -eq 0 ]
  ! git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/delete-me
}

@test "allows conflicting new branch push when ALLOW_BASE_CONFLICT=1" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/env-bypass
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  ALLOW_BASE_CONFLICT=1 run git -C "$REPO" push origin feat/env-bypass

  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/env-bypass
}

@test "allows conflicting new branch push when guard.allowBaseConflict is true" {
  setup_remote_and_clone
  git -C "$REPO" config guard.allowBaseConflict true
  git -C "$REPO" checkout -q -b feat/config-bypass
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$REPO" push origin feat/config-bypass

  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/config-bypass
}

@test "prefers upstream remote when pushing to origin or fork and upstream exists" {
  setup_remote_and_clone
  local upstream="$BATS_TEST_TMPDIR/upstream.git"
  git clone --quiet --bare "$REMOTE" "$upstream"
  git -C "$REPO" remote add upstream "$upstream"
  git -C "$REPO" fetch --quiet upstream
  git -C "$REPO" remote set-head upstream main >/dev/null
  git -C "$REPO" remote add fork "$REMOTE"

  git -C "$REPO" checkout -q -b feat/upstream-check
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"

  # Advance upstream only; origin/main stays at the base commit.
  advance_remote "$upstream" main "shared.txt" "upstream edit"

  run git -C "$REPO" push origin feat/upstream-check
  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/upstream-check" conflicts with upstream/main.'* ]]
  [[ "$output" == *"  git rebase $(tip "$upstream")"* ]]

  run git -C "$REPO" push fork feat/upstream-check
  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/upstream-check" conflicts with upstream/main.'* ]]
}

@test "falls back to worktrunk.default-branch when remote HEAD is absent" {
  setup_remote_and_clone trunk
  git -C "$REPO" symbolic-ref -d refs/remotes/origin/HEAD
  git -C "$REPO" config worktrunk.default-branch refs/heads/trunk

  git -C "$REPO" checkout -q -b feat/wt-fallback
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" trunk "shared.txt" "remote trunk edit"

  run git -C "$REPO" push origin feat/wt-fallback

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/wt-fallback" conflicts with origin/trunk.'* ]]
  [[ "$output" == *"  git rebase $(tip "$REMOTE" trunk)"* ]]
}

@test "falls back to existing remote main/master/dev ref when HEAD and worktrunk config are absent" {
  setup_remote_and_clone dev
  git -C "$REPO" symbolic-ref -d refs/remotes/origin/HEAD

  git -C "$REPO" checkout -q -b feat/dev-fallback
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" dev "shared.txt" "remote dev edit"

  run git -C "$REPO" push origin feat/dev-fallback

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/dev-fallback" conflicts with origin/dev.'* ]]
}

@test "skips pushing the default branch itself without fetching" {
  setup_remote_and_clone
  git init --bare -b main "$BATS_TEST_TMPDIR/fork.git" >/dev/null
  git -C "$REPO" remote add upstream "$REMOTE"
  git -C "$REPO" remote add fork "$BATS_TEST_TMPDIR/fork.git"
  git -C "$REPO" config worktrunk.default-branch main
  commit_file "$REPO" "shared.txt" "local edit" "local edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  # New on the fork, and in conflict with upstream: only its name exempts it.
  traced_push fork main

  [ "$status" -eq 0 ]
  [ "$(fetches)" -eq 0 ]
  git -C "$BATS_TEST_TMPDIR/fork.git" show-ref --verify --quiet refs/heads/main
}

@test "skips pushing a feature branch to an empty remote" {
  local remote="$BATS_TEST_TMPDIR/empty.git"
  local repo="$BATS_TEST_TMPDIR/repo"
  git init --bare -b main "$remote" >/dev/null
  git init -b feat/first "$repo" >/dev/null
  git -C "$repo" remote add origin "$remote"
  commit_file "$repo" "README.md" "hello" "init"

  # Case 1: no default branch resolves.
  run git -C "$repo" push origin feat/first
  [ "$status" -eq 0 ]

  # Case 2: worktrunk.default-branch is set locally, but main does not exist on remote yet.
  git -C "$repo" config worktrunk.default-branch main
  git -C "$repo" checkout -q -b feat/second
  commit_file "$repo" "second.txt" "two" "second"
  run git -C "$repo" push origin feat/second
  [ "$status" -eq 0 ]
}

@test "skips orphan branch with no common ancestor" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q --orphan gh-pages
  git -C "$REPO" rm -rfq .
  commit_file "$REPO" "shared.txt" "orphan content" "orphan init"

  run git -C "$REPO" push origin gh-pages

  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/gh-pages
}

@test "skips pushing to an unconfigured raw path URL" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/raw-url
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$REPO" push "$REMOTE" feat/raw-url

  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/raw-url
}

@test "works inside a linked git worktree without mutating either worktree" {
  setup_remote_and_clone
  local wt="$BATS_TEST_TMPDIR/worktree"
  git -C "$REPO" worktree add -q -b feat/wt "$wt"
  commit_file "$wt" "shared.txt" "worktree edit" "worktree edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$wt" push origin feat/wt

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/wt" conflicts with origin/main.'* ]]
  [ -z "$(git -C "$REPO" status --porcelain)" ]
  [ -z "$(git -C "$wt" status --porcelain)" ]
}

@test "advises the checked commit when a narrow refspec leaves origin/main stale" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/single-refspec
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"

  # Narrow remote.origin.fetch so refs/remotes/origin/main stays stale on fetch.
  git -C "$REPO" config remote.origin.fetch "+refs/heads/feat/single-refspec:refs/remotes/origin/feat/single-refspec"
  local stale_main
  stale_main="$(git -C "$REPO" rev-parse refs/remotes/origin/main)"

  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$REPO" push origin feat/single-refspec

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/single-refspec" conflicts with origin/main.'* ]]
  [ "$(git -C "$REPO" rev-parse refs/remotes/origin/main)" = "$stale_main" ]
  [[ "$output" == *"  git rebase $(tip "$REMOTE")"* ]]
  git -C "$REPO" cat-file -e "$(tip "$REMOTE")"
}

@test "does not prune unrelated remote-tracking refs when fetch.prune is true" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b gone
  commit_file "$REPO" "gone.txt" "temp" "temp"
  git -C "$REPO" push --quiet origin gone
  git -C "$REPO" checkout -q main
  git -C "$REPO" branch -D gone >/dev/null
  git -C "$REPO" fetch --quiet origin
  git -C "$REPO" show-ref --verify --quiet refs/remotes/origin/gone

  git -C "$REMOTE" branch -D gone >/dev/null
  git -C "$REPO" config fetch.prune true
  git -C "$REPO" checkout -q -b feat/no-prune
  commit_file "$REPO" "feature.txt" "clean" "clean"

  run git -C "$REPO" push origin feat/no-prune

  [ "$status" -eq 0 ]
  git -C "$REPO" show-ref --verify --quiet refs/remotes/origin/gone
}

@test "handles SHA-256 repositories cleanly" {
  setup_remote_and_clone main --object-format=sha256
  git -C "$REPO" checkout -q -b feat/sha256-conflict
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$REPO" push origin feat/sha256-conflict
  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: new branch "feat/sha256-conflict" conflicts with origin/main.'* ]]

  git -C "$REPO" checkout -q -b feat/sha256-clean origin/main
  commit_file "$REPO" "clean.txt" "clean" "clean"
  run git -C "$REPO" push origin feat/sha256-clean
  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/sha256-clean
}

@test "advice carries no shell syntax from remote or branch names" {
  setup_remote_and_clone "release;echo"
  git -C "$REPO" checkout -q -b "it's;\$(id)"
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" "release;echo" "shared.txt" "remote edit"

  run git -C "$REPO" push origin "it's;\$(id)"

  [ "$status" -ne 0 ]
  [[ "$output" == *"conflicts with origin/release;echo."* ]]
  [ "$(grep '^  git ' <<<"$output")" = "  git rebase $(tip "$REMOTE" "release;echo")" ]
}

@test "suggests a rebase command only when the pushed source is the current checkout" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/source
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  commit_file "$REPO" "more.txt" "more" "more"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"
  local base advice
  base="$(tip "$REMOTE")"
  advice="  git rebase $base"

  # The current branch, under another name on the remote.
  run git -C "$REPO" push origin feat/source:renamed
  [ "$status" -ne 0 ]
  [[ "$output" == *'new branch "renamed" conflicts'* ]]
  [[ "$output" == *"$advice"* ]]

  # Another branch, even at the same commit as the checkout.
  git -C "$REPO" checkout -q -b unrelated
  run git -C "$REPO" push origin feat/source
  [ "$status" -ne 0 ]
  [[ "$output" == *'source "refs/heads/feat/source" is not the current checkout'* ]]
  [[ "$output" == *"rebase it onto $base"* ]]
  [[ "$output" != *"$advice"* ]]

  # An ancestor of the checkout.
  run git -C "$REPO" push origin HEAD~:refs/heads/ancestor
  [ "$status" -ne 0 ]
  [[ "$output" == *'source "HEAD~" is not the current checkout'* ]]

  git -C "$REPO" checkout -q --detach feat/source
  run git -C "$REPO" push origin HEAD:refs/heads/detached
  [ "$status" -ne 0 ]
  [[ "$output" == *"$advice"* ]]
  run git -C "$REPO" push origin feat/source
  [ "$status" -ne 0 ]
  [[ "$output" != *"$advice"* ]]
}

@test "checks a source expression that contains spaces" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b feat/reflog
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  run git -C "$REPO" push origin 'HEAD@{0 seconds ago}:refs/heads/spaced'

  [ "$status" -ne 0 ]
  [[ "$output" == *'new branch "spaced" conflicts with origin/main.'* ]]
  [[ "$output" == *'source "HEAD@{0 seconds ago}" is not'* ]]
}

@test "blocks only the conflicting refs of a mixed push, after one fetch" {
  setup_remote_and_clone
  git -C "$REPO" branch clean
  git -C "$REPO" checkout -q -b conflict-a
  commit_file "$REPO" "shared.txt" "a edit" "a edit"
  git -C "$REPO" checkout -q -b conflict-b
  commit_file "$REPO" "more.txt" "b edit" "b edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  traced_push origin clean conflict-a conflict-b

  [ "$status" -ne 0 ]
  [ "$(fetches)" -eq 1 ]
  [[ "$output" == *'new branch "conflict-a"'* ]]
  [[ "$output" == *'new branch "conflict-b"'* ]]
  [[ "$output" != *'new branch "clean"'* ]]
  [ "$(grep -c 'Escape hatches' <<<"$output")" -eq 1 ]
}

@test "neither reads nor writes FETCH_HEAD and leaves no private ref" {
  setup_remote_and_clone
  git -C "$REPO" fetch --quiet origin main
  cp "$REPO/.git/FETCH_HEAD" "$BATS_TEST_TMPDIR/fetch-head"
  git -C "$REPO" checkout -q -b feat/fetch-head
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "remote edit"

  # FETCH_HEAD names the old base, as after an intervening fetch. That base is clean.
  run git -C "$REPO" push origin feat/fetch-head

  [ "$status" -ne 0 ]
  cmp "$REPO/.git/FETCH_HEAD" "$BATS_TEST_TMPDIR/fetch-head"
  [ -z "$(git -C "$REPO" for-each-ref refs/base-conflict-guard)" ]
}

@test "a stalled upstream cannot prompt or hold up a healthy push" {
  setup_remote_and_clone
  local ssh_log="$BATS_TEST_TMPDIR/ssh.log"
  write_stub stalled-ssh <<EOF
#!/bin/sh
printf '%s %s\\n' "\$\$" "\$*" >>"$ssh_log"
exec sleep 300
EOF
  git -C "$REPO" config core.sshCommand "$TEST_BIN/stalled-ssh"
  git -C "$REPO" config ssh.variant ssh
  git -C "$REPO" config worktrunk.default-branch main
  git -C "$REPO" remote add upstream ssh://stalled.invalid/repo.git
  git -C "$REPO" checkout -q -b feat/stalled
  commit_file "$REPO" "feature.txt" "clean" "clean"

  TEST_DEADLINE=1 run git -C "$REPO" push origin feat/stalled

  [ "$status" -eq 0 ]
  [[ "$output" == *"could not fetch upstream/main; conflict check skipped."* ]]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/stalled
  grep -q -- '-o BatchMode=yes .*stalled.invalid' "$ssh_log"
  export SSH_PID
  SSH_PID="$(cut -d' ' -f1 "$ssh_log")"
  wait_until '! kill -0 "$SSH_PID" 2>/dev/null'
}

@test "checks a shallow clone, and skips when its history stops before the common ancestor" {
  setup_remote_and_clone
  git -C "$REPO" checkout -q -b old
  commit_file "$REPO" "shared.txt" "old edit" "old edit"
  git -C "$REPO" push --quiet origin old
  advance_remote "$REMOTE" main "shared.txt" "main edit"
  REPO="$BATS_TEST_TMPDIR/shallow"
  git clone --quiet --depth 1 --no-single-branch "file://$REMOTE" "$REPO"

  # Conflicts with main, but the shared ancestor is outside the shallow history.
  run git -C "$REPO" push origin origin/old:refs/heads/no-ancestor
  [ "$status" -eq 0 ]

  git -C "$REPO" checkout -q -b feat/shallow
  commit_file "$REPO" "shared.txt" "branch edit" "branch edit"
  advance_remote "$REMOTE" main "shared.txt" "later main edit"
  run git -C "$REPO" push origin feat/shallow
  [ "$status" -ne 0 ]
  [[ "$output" == *'new branch "feat/shallow" conflicts with origin/main.'* ]]
}
