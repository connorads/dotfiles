#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

SWEEP="$FUNCTIONS_DIR/git/wt-sweep"
# Resolved before setup_test_home swaps HOME, so the real worktrunk binary is
# found through mise rather than a shim that needs the real home's config.
REAL_WT="$(mise which wt 2>/dev/null || true)"

setup() {
  [ -n "$REAL_WT" ] || skip "worktrunk (wt) not installed"
  setup_test_home
  ln -s "$REAL_WT" "$TEST_BIN/wt"
  export WT_SWEEP_ROOT="$HOME/.trees"
  export WT_SWEEP_REPOS="$BATS_TEST_TMPDIR"
  export PR_MAP="$BATS_TEST_TMPDIR/prs.tsv"
  : >"$PR_MAP"
  # gh stub: answers `gh pr list --head <branch> ...` from PR_MAP (branch<TAB>state).
  write_stub gh <<'EOF'
#!/usr/bin/env bash
branch=""
while [ $# -gt 0 ]; do
  [ "$1" = "--head" ] && branch=$2
  shift
done
state=$(awk -F'\t' -v b="$branch" '$1 == b { print $2 }' "$PR_MAP")
if [ -n "$state" ]; then printf '[{"state":"%s"}]\n' "$state"; else echo '[]'; fi
EOF
  REMOTE="$BATS_TEST_TMPDIR/remote.git"
  REPO="$BATS_TEST_TMPDIR/repo"
  git init -q --bare -b main "$REMOTE"
  git init -q -b main "$REPO"
  git -C "$REPO" config user.name Bats
  git -C "$REPO" config user.email bats@example.com
  git -C "$REPO" commit -q --allow-empty -m initial
  git -C "$REPO" remote add origin "$REMOTE"
  git -C "$REPO" push -q -u origin main
}

# new_tree BRANCH [ROOT] - a worktree for BRANCH with one commit of its own.
new_tree() {
  local branch=$1 root=${2:-$WT_SWEEP_ROOT}
  local path="$root/repo/${branch//\//-}"
  mkdir -p "$root/repo"
  git -C "$REPO" worktree add -q -b "$branch" "$path" main
  echo "$branch" >"$path/$branch.txt"
  git -C "$path" add . && git -C "$path" commit -q -m "work on $branch"
  printf '%s\n' "$path"
}

# merge_into_main BRANCH - integrate the branch on main and the remote.
merge_into_main() {
  git -C "$REPO" merge -q --ff-only "$1"
  git -C "$REPO" push -q origin main
}

sweep() {
  run zsh --no-rcs "$SWEEP" --min-age 0s "$@"
}

@test "removes a clean worktree whose branch is merged into main" {
  path=$(new_tree topic)
  merge_into_main topic

  sweep

  [ "$status" -eq 0 ]
  [ ! -d "$path" ]
  ! git -C "$REPO" show-ref --verify --quiet refs/heads/topic
  [[ "$output" == *"removed"*"topic"* ]]
}

@test "keeps a merged worktree with uncommitted edits" {
  path=$(new_tree topic)
  merge_into_main topic
  echo edit >>"$path/topic.txt"

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
}

@test "removes a clean, fully pushed worktree whose PR is closed" {
  path=$(new_tree abandoned)
  git -C "$path" push -q -u origin abandoned
  printf 'abandoned\tCLOSED\n' >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ ! -d "$path" ]
  ! git -C "$REPO" show-ref --verify --quiet refs/heads/abandoned
  git -C "$REPO" show-ref --verify --quiet refs/remotes/origin/abandoned
}

@test "keeps a closed-PR worktree with commits that exist on no remote" {
  path=$(new_tree abandoned)
  git -C "$path" push -q -u origin abandoned
  echo more >>"$path/abandoned.txt"
  git -C "$path" commit -q -am "local only"
  printf 'abandoned\tCLOSED\n' >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
}

@test "keeps a clean, pushed worktree whose PR is open" {
  path=$(new_tree live)
  git -C "$path" push -q -u origin live
  printf 'live\tOPEN\n' >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
}

@test "keeps a merged worktree outside the sweep root" {
  path=$(new_tree outside "$BATS_TEST_TMPDIR/elsewhere")
  merge_into_main outside

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
}

@test "keeps a locked worktree even when merged" {
  path=$(new_tree pinned)
  merge_into_main pinned
  git -C "$REPO" worktree lock "$path"

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
}

@test "--dry-run reports what it would remove and removes nothing" {
  path=$(new_tree topic)
  merge_into_main topic

  sweep --dry-run

  [ "$status" -eq 0 ]
  [ -d "$path" ]
  git -C "$REPO" show-ref --verify --quiet refs/heads/topic
  [[ "$output" == *"would remove"*"topic"* ]]
}

@test "deletes a merged local branch that has no worktree" {
  path=$(new_tree done)
  merge_into_main done
  git -C "$REPO" worktree remove "$path"

  sweep

  [ "$status" -eq 0 ]
  ! git -C "$REPO" show-ref --verify --quiet refs/heads/done
}

@test "reports and keeps a worktree whose PR state gh cannot fetch" {
  path=$(new_tree unknown)
  git -C "$path" push -q -u origin unknown
  write_stub gh <<'EOF'
#!/usr/bin/env bash
echo "gh: not logged in" >&2
exit 1
EOF

  sweep

  [ "$status" -eq 1 ]
  [ -d "$path" ]
  [[ "$output" == *"skipped"*"unknown"* ]]
}

@test "gives up on a gh call that hangs" {
  path=$(new_tree stuck)
  git -C "$path" push -q -u origin stuck
  write_stub gh <<'EOF'
#!/usr/bin/env bash
exec sleep 100
EOF
  export WT_SWEEP_TIMEOUT=1

  sweep

  [ "$status" -eq 1 ]
  [ -d "$path" ]
  [[ "$output" == *"skipped"*"stuck"* ]]
}

@test "removes empty parents of a slash-named worktree and nothing inside live ones" {
  mkdir -p "$WT_SWEEP_ROOT/repo/feat"
  git -C "$REPO" worktree add -q -b feat/done "$WT_SWEEP_ROOT/repo/feat/done" main
  git -C "$REPO" commit -q --allow-empty -m "advance main"
  live=$(new_tree live)
  mkdir "$live/kept-empty"

  sweep

  [ "$status" -eq 0 ]
  [ ! -d "$WT_SWEEP_ROOT/repo/feat" ]
  [ -d "$live/kept-empty" ]
}

@test "prints nothing when there is nothing to sweep" {
  sweep

  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "stays silent across several repos with nothing to sweep" {
  git init -q -b main "$BATS_TEST_TMPDIR/second"
  git -C "$BATS_TEST_TMPDIR/second" -c user.name=Bats -c user.email=bats@example.com \
    commit -q --allow-empty -m initial
  git -C "$BATS_TEST_TMPDIR/second" worktree add -q -b side "$BATS_TEST_TMPDIR/second-side" main

  sweep

  [ "$status" -eq 0 ]
  [ -z "$output" ]
}
