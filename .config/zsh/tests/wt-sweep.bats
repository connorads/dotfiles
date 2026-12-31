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
  export PR_MAP="$BATS_TEST_TMPDIR/prs.tsv"
  : >"$PR_MAP"
  # gh stub: answers `gh pr list --head <branch> ...` from PR_MAP (branch<TAB>state<TAB>headRefOid).
  write_stub gh <<'EOF'
#!/usr/bin/env bash
branch=""
while [ $# -gt 0 ]; do
  [ "$1" = "--head" ] && branch=$2
  shift
done
row=$(awk -F'\t' -v b="$branch" '$1 == b { print $2 "\t" $3 }' "$PR_MAP")
if [ -n "$row" ]; then
  IFS=$'\t' read -r state oid <<<"$row"
  printf '[{"state":"%s","headRefOid":"%s"}]\n' "$state" "$oid"
else
  echo '[]'
fi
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

@test "removes a clean worktree whose branch is merged into main and keeps its branch" {
  path=$(new_tree topic)
  merge_into_main topic

  sweep

  [ "$status" -eq 0 ]
  [ ! -d "$path" ]
  git -C "$REPO" show-ref --verify --quiet refs/heads/topic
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

@test "removes a clean, fully pushed worktree whose closed PR matches local HEAD and keeps its branch" {
  path=$(new_tree abandoned)
  git -C "$path" push -q -u origin abandoned
  oid=$(git -C "$path" rev-parse HEAD)
  printf 'abandoned\tCLOSED\t%s\n' "$oid" >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ ! -d "$path" ]
  git -C "$REPO" show-ref --verify --quiet refs/heads/abandoned
  git -C "$REPO" show-ref --verify --quiet refs/remotes/origin/abandoned
}

@test "removes a clean, pushed worktree whose merged PR matches local HEAD and keeps its branch" {
  path=$(new_tree squashed)
  git -C "$path" push -q -u origin squashed
  oid=$(git -C "$path" rev-parse HEAD)
  printf 'squashed\tMERGED\t%s\n' "$oid" >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ ! -d "$path" ]
  git -C "$REPO" show-ref --verify --quiet refs/heads/squashed
  [[ "$output" == *"removed"*"squashed"*"PR merged"* ]]
}

@test "keeps a closed-PR or merged-PR worktree when headRefOid does not match local HEAD" {
  path=$(new_tree reused)
  git -C "$path" push -q -u origin reused
  old_oid=$(git -C "$path" rev-parse HEAD)
  echo "new work after close" >>"$path/reused.txt"
  git -C "$path" commit -q -am "post-close commit"
  git -C "$path" push -q origin reused
  printf 'reused\tCLOSED\t%s\n' "$old_oid" >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
  git -C "$REPO" show-ref --verify --quiet refs/heads/reused
}

@test "keeps a closed-PR worktree with commits that exist on no remote" {
  path=$(new_tree abandoned)
  git -C "$path" push -q -u origin abandoned
  echo more >>"$path/abandoned.txt"
  git -C "$path" commit -q -am "local only"
  oid=$(git -C "$path" rev-parse HEAD)
  printf 'abandoned\tCLOSED\t%s\n' "$oid" >"$PR_MAP"

  sweep

  [ "$status" -eq 0 ]
  [ -d "$path" ]
}

@test "keeps a clean, pushed worktree whose PR is open" {
  path=$(new_tree live)
  git -C "$path" push -q -u origin live
  oid=$(git -C "$path" rev-parse HEAD)
  printf 'live\tOPEN\t%s\n' "$oid" >"$PR_MAP"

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

@test "keeps a merged local branch that has no worktree" {
  path=$(new_tree done)
  merge_into_main done
  git -C "$REPO" worktree remove "$path"

  sweep

  [ "$status" -eq 0 ]
  git -C "$REPO" show-ref --verify --quiet refs/heads/done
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

@test "skips an owner and removes nothing when wt returns malformed JSON" {
  path=$(new_tree topic)
  merge_into_main topic
  rm "$TEST_BIN/wt"
  write_stub wt <<'EOF'
#!/usr/bin/env bash
echo "not-json"
EOF

  sweep

  [ "$status" -eq 1 ]
  [ -d "$path" ]
  [[ "$output" == *"skipped"* ]]
}

@test "skips an owner and removes nothing when wt hangs" {
  path=$(new_tree topic)
  merge_into_main topic
  rm "$TEST_BIN/wt"
  write_stub wt <<'EOF'
#!/usr/bin/env bash
exec sleep 100
EOF
  export WT_SWEEP_TIMEOUT=1

  sweep

  [ "$status" -eq 1 ]
  [ -d "$path" ]
  [[ "$output" == *"skipped"* ]]
}

@test "does not print removed and exits non-zero when git worktree remove refuses" {
  path=$(new_tree dirty-refuse)
  git -C "$path" push -q -u origin dirty-refuse
  oid=$(git -C "$path" rev-parse HEAD)
  printf 'dirty-refuse\tMERGED\t%s\n' "$oid" >"$PR_MAP"
  # Inject an untracked file right inside the gh call to trigger git worktree remove refusal.
  export REFUSE_PATH="$path"
  write_stub gh <<'EOF'
#!/usr/bin/env bash
echo "race" >"$REFUSE_PATH/race.txt"
oid=$(git -C "$REFUSE_PATH" rev-parse HEAD)
printf '[{"state":"MERGED","headRefOid":"%s"}]\n' "$oid"
EOF

  sweep

  [ "$status" -eq 1 ]
  [ -d "$path" ]
  [[ "$output" != *"removed"*"dirty-refuse"* ]]
  [[ "$output" == *"skipped"*"dirty-refuse"* ]]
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
  mkdir -p "$WT_SWEEP_ROOT/second"
  git -C "$BATS_TEST_TMPDIR/second" worktree add -q -b side "$WT_SWEEP_ROOT/second/side" main
  echo "live" >"$WT_SWEEP_ROOT/second/side/live.txt"
  git -C "$WT_SWEEP_ROOT/second/side" -c user.name=Bats -c user.email=bats@example.com add .
  git -C "$WT_SWEEP_ROOT/second/side" -c user.name=Bats -c user.email=bats@example.com commit -q -m "live work"

  sweep

  [ "$status" -eq 0 ]
  [ -z "$output" ]
}
