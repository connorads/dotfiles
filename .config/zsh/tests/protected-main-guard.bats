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
  export HOOK_SCRIPT="$BATS_FILE_TMPDIR/protected-main-guard"
  export HOOK_META="$BATS_FILE_TMPDIR/hook-meta.txt"
  export NIX_SKIP_REASON=""

  local nix_bin
  nix_bin="$(_discover_nix || true)"
  if [ -z "$nix_bin" ]; then
    NIX_SKIP_REASON="nix required to render home-shared.nix"
    return 0
  fi

  export PMG_HOME_SHARED="$BATS_TEST_DIRNAME/../../nix/modules/home-shared.nix"

  "$nix_bin" eval --raw --impure --expr '
    (import (builtins.toPath (builtins.getEnv "PMG_HOME_SHARED")) {
      pkgs.coreutils = "/coreutils";
      lib = {};
      config = { xdg.configHome = "/xdg"; };
    }).xdg.configFile."git/hooks/protected-main-guard".text
  ' >"$HOOK_SCRIPT"
  chmod +x "$HOOK_SCRIPT"

  "$nix_bin" eval --raw --impure --expr '
    let
      m = import (builtins.toPath (builtins.getEnv "PMG_HOME_SHARED")) {
        pkgs = {};
        lib = {};
        config = { xdg.configHome = "/xdg"; };
      };
      s = m.programs.git.settings;
      f = m.xdg.configFile."git/hooks/protected-main-guard";
    in
      "${s.hook.protected-main-guard.command}\n${s.hook.protected-main-guard.event}\n${if f.executable then "true" else "false"}\n"
  ' >"$HOOK_META"
}

setup() {
  [ -z "$NIX_SKIP_REASON" ] || skip "$NIX_SKIP_REASON"
  setup_test_home
  local git254
  git254="$(_discover_git254 || true)"
  [ -n "$git254" ] || skip "no git >= 2.54 available (config hooks unsupported)"
  ln -s "$git254" "$TEST_BIN/git"

  mkdir -p "$XDG_CONFIG_HOME/git" "$BATS_TEST_TMPDIR/remotes"
  git config --global user.name "Bats"
  git config --global user.email "bats@example.com"
  git config --global init.defaultBranch main
  git config --global hook.protected-main-guard.command "$HOOK_SCRIPT"
  git config --global hook.protected-main-guard.event pre-push

  # Local SSH transport stub: maps git@github.com:<owner>/<repo>.git to a bare
  # repo under $BATS_TEST_TMPDIR/remotes/<owner>/<repo>.git so real `git push`
  # exercises the live pre-push hook offline with realistic GitHub URLs.
  write_stub fake-ssh <<EOF
#!/bin/sh
while [ \$# -gt 1 ]; do shift; done
cmd=\$1
sub=\${cmd%% *}
raw=\${cmd#* }
repo=\$(printf '%s' "\$raw" | tr -d "'\"")
repo=\${repo#/}
exec "\$sub" "$BATS_TEST_TMPDIR/remotes/\$repo"
EOF
  git config --global core.sshCommand "$TEST_BIN/fake-ssh"
  git config --global ssh.variant ssh
}

setup_ssh_remote_and_clone() {
  local owner=$1
  local name=$2
  local branch="${3:-main}"
  REMOTE="$BATS_TEST_TMPDIR/remotes/$owner/$name.git"
  REPO="$BATS_TEST_TMPDIR/clone-$owner-$name"
  local seed="$BATS_TEST_TMPDIR/seed-$owner-$name"
  local url="git@github.com:$owner/$name.git"

  mkdir -p "$(dirname "$REMOTE")"
  git init --bare -b "$branch" "$REMOTE" >/dev/null
  git init -b "$branch" "$seed" >/dev/null
  printf 'initial\n' >"$seed/README.md"
  git -C "$seed" add README.md
  git -C "$seed" commit -m "initial" >/dev/null
  git -C "$seed" remote add origin "$REMOTE"
  MAIN_PUSH_OK=1 git -C "$seed" push -u origin "$branch" >/dev/null 2>&1

  git clone --quiet "$url" "$REPO"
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

@test "home-shared.nix wires protected-main-guard as a pre-push config hook with valid POSIX sh" {
  local cmd event executable
  cmd="$(sed -n '1p' "$HOOK_META")"
  event="$(sed -n '2p' "$HOOK_META")"
  executable="$(sed -n '3p' "$HOOK_META")"

  [ "$cmd" = "/xdg/git/hooks/protected-main-guard" ]
  [ "$event" = "pre-push" ]
  [ "$executable" = "true" ]

  run sh -n "$HOOK_SCRIPT"
  [ "$status" -eq 0 ]
}

@test "allows direct push to main and master on personal connorads remotes" {
  setup_ssh_remote_and_clone connorads voice main
  commit_file "$REPO" "note.txt" "hello" "update"

  run git -C "$REPO" push origin main
  [ "$status" -eq 0 ]

  setup_ssh_remote_and_clone ConnorAds dotfiles master
  commit_file "$REPO" "cfg.txt" "hello" "update"

  run git -C "$REPO" push origin master
  [ "$status" -eq 0 ]
}

@test "blocks direct push to main and master on non-connorads remotes" {
  setup_ssh_remote_and_clone acme-corp site main
  commit_file "$REPO" "page.txt" "edit" "edit"
  local before
  before="$(git -C "$REMOTE" rev-parse refs/heads/main)"

  run git -C "$REPO" push origin main

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: direct push to "main" refused'* ]]
  [[ "$output" == *'remote owner "acme-corp" is not connorads'* ]]
  [[ "$output" == *'MAIN_PUSH_OK=1 git push'* ]]
  [[ "$output" == *'git config --local guard.allowDirectMainPush true'* ]]
  [ "$(git -C "$REMOTE" rev-parse refs/heads/main)" = "$before" ]
}

@test "does not treat owner prefix connorads-org as personal" {
  setup_ssh_remote_and_clone connorads-org shared main
  commit_file "$REPO" "a.txt" "edit" "edit"

  run git -C "$REPO" push origin main

  [ "$status" -ne 0 ]
  [[ "$output" == *'remote owner "connorads-org" is not connorads'* ]]
}

@test "allows feature branch and tag pushes on non-connorads remotes" {
  setup_ssh_remote_and_clone northwind-labs app main
  git -C "$REPO" checkout -q -b feat/safe-branch
  commit_file "$REPO" "feat.txt" "change" "add feat"

  run git -C "$REPO" push origin feat/safe-branch
  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/heads/feat/safe-branch

  git -C "$REPO" tag v1.0.0
  run git -C "$REPO" push origin v1.0.0
  [ "$status" -eq 0 ]
  git -C "$REMOTE" show-ref --verify --quiet refs/tags/v1.0.0
}

@test "allows non-connorads main push with MAIN_PUSH_OK=1 or local guard.allowDirectMainPush" {
  setup_ssh_remote_and_clone example-org shared-site main
  commit_file "$REPO" "one.txt" "1" "first"

  MAIN_PUSH_OK=1 run git -C "$REPO" push origin main
  [ "$status" -eq 0 ]

  commit_file "$REPO" "two.txt" "2" "second"
  run git -C "$REPO" push origin main
  [ "$status" -ne 0 ]

  git -C "$REPO" config --local guard.allowDirectMainPush true
  run git -C "$REPO" push origin main
  [ "$status" -eq 0 ]
}

@test "guard.blockDirectMainPush locks even a connorads repo unless MAIN_PUSH_OK=1" {
  setup_ssh_remote_and_clone connorads blog main
  git -C "$REPO" config --local guard.blockDirectMainPush true
  commit_file "$REPO" "post.md" "draft" "draft post"

  run git -C "$REPO" push origin main
  [ "$status" -ne 0 ]
  [[ "$output" == *'guard.blockDirectMainPush is enabled in this repository'* ]]
  [[ "$output" == *'git config --local --unset guard.blockDirectMainPush'* ]]

  # Feature branch on the locked repo still pushes cleanly.
  git -C "$REPO" checkout -q -b preview/draft
  run git -C "$REPO" push origin preview/draft
  [ "$status" -eq 0 ]

  # Explicit override unlocks main for one push.
  git -C "$REPO" checkout -q main
  MAIN_PUSH_OK=1 run git -C "$REPO" push origin main
  [ "$status" -eq 0 ]
}

@test "protects a custom remote default branch and runs alongside core.hooksPath" {
  setup_ssh_remote_and_clone client-org legacy trunk
  mkdir -p "$REPO/.custom-hooks"
  printf '#!/bin/sh\nexit 0\n' >"$REPO/.custom-hooks/pre-push"
  chmod +x "$REPO/.custom-hooks/pre-push"
  git -C "$REPO" config core.hooksPath .custom-hooks

  commit_file "$REPO" "x.txt" "edit" "edit"
  run git -C "$REPO" push origin trunk

  [ "$status" -ne 0 ]
  [[ "$output" == *'push blocked: direct push to "trunk" refused'* ]]
}

@test "allows local filesystem remotes unless guard.blockDirectMainPush is set" {
  local remote="$BATS_TEST_TMPDIR/local-remote.git"
  local repo="$BATS_TEST_TMPDIR/local-clone"
  git init --bare -b main "$remote" >/dev/null
  git init -b main "$repo" >/dev/null
  git -C "$repo" remote add origin "$remote"
  commit_file "$repo" "f.txt" "1" "init"

  run git -C "$repo" push origin main
  [ "$status" -eq 0 ]

  git -C "$repo" config --local guard.blockDirectMainPush true
  commit_file "$repo" "f.txt" "2" "second"
  run git -C "$repo" push origin main
  [ "$status" -ne 0 ]
}

@test "parses https, ssh:// and scp URLs consistently" {
  local repo="$BATS_TEST_TMPDIR/url-probe"
  git init -b main "$repo" >/dev/null
  local feed="refs/heads/main 1111111111111111111111111111111111111111 refs/heads/main 0000000000000000000000000000000000000000"

  for url in \
    "https://github.com/connorads/kb.git" \
    "https://token@github.com/ConnorAds/voice" \
    "ssh://git@github.com/connorads/dotfiles.git" \
    "ssh://git@github.com:22/connorads/dotfiles.git" \
    "git@github.com-alt:connorads/dotfiles.git"; do
    run bash -c "cd '$repo' && printf '%s\n' '$feed' | '$HOOK_SCRIPT' origin '$url'"
    [ "$status" -eq 0 ]
  done

  for url in \
    "https://github.com/northwind-labs/app.git" \
    "https://github.com/acme-corp/marketing-site.git" \
    "ssh://git@github.com/contoso-inc/web-app.git" \
    "git@github.com:example-org/shared-site.git" \
    "https://github.com/connorads-team/app.git"; do
    run bash -c "cd '$repo' && printf '%s\n' '$feed' | '$HOOK_SCRIPT' origin '$url'"
    [ "$status" -ne 0 ]
  done
}
