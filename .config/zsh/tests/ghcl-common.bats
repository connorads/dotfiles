#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

# shellcheck disable=SC1091
source "$BATS_TEST_DIRNAME/test_helper.bash"

# The shared helpers ghcl and ghcl-org source from `_ghcl-common`. Naming the
# lib file here is what makes the `bats-scoped` hk gate (a `grep -rlw` on the
# staged file's stem) run this suite for a commit touching only `_ghcl-common`.
GHCL_COMMON="$FUNCTIONS_DIR/git/_ghcl-common"

setup() {
  setup_test_home
  export REAL_GH=""
  REAL_GH="$(command -v gh || true)"
  export GH_LOG="$BATS_TEST_TMPDIR/gh.log"
  : >"$GH_LOG"

  write_stub gh <<'EOF'
#!/usr/bin/env bash
{
  printf 'gh'
  for arg in "$@"; do
    printf ' <%s>' "$arg"
  done
  printf '\n'
} >>"$GH_LOG"
if [ "${1:-}" = config ] && [ "${2:-}" = get ]; then
  if [ "${3:-}" = -h ] && [ "${4:-}" = github.com ] && [ "${5:-}" = git_protocol ]; then
    [ -n "${GH_HOST_PROTO:-}" ] && printf '%s\n' "$GH_HOST_PROTO"
    exit "${GH_HOST_RC:-0}"
  fi
  if [ "${3:-}" = git_protocol ]; then
    [ -n "${GH_GLOBAL_PROTO:-}" ] && printf '%s\n' "$GH_GLOBAL_PROTO"
    exit "${GH_GLOBAL_RC:-0}"
  fi
fi
exit 1
EOF
}

# Each case runs the helper in a fresh non-rc zsh, so nothing but the lib is in
# scope - the same way ghcl-org's plan phase calls it.
call() {
  run zsh --no-rcs -c "source '$GHCL_COMMON'; $*"
}

@test "shorthand defaults to SSH when gh git_protocol is unset" {
  call "_ghcl_clone_url owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]
}

@test "shorthand defaults to SSH when gh is absent" {
  rm -f "$TEST_BIN/gh"
  PATH="$(path_without gh)" call "_ghcl_clone_url owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]
}

@test "shorthand defaults to SSH when gh config get fails" {
  GH_HOST_RC=1 GH_GLOBAL_RC=1 call "_ghcl_clone_url owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]
}

@test "shorthand resolves to HTTPS when per-host git_protocol is https" {
  GH_HOST_PROTO=https GH_GLOBAL_PROTO=ssh call "_ghcl_clone_url owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]
}

@test "shorthand resolves to SSH when per-host ssh overrides global https" {
  GH_HOST_PROTO=ssh GH_GLOBAL_PROTO=https call "_ghcl_clone_url owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]
}

@test "shorthand falls back to global git_protocol when per-host lookup is empty" {
  GH_GLOBAL_PROTO=https call "_ghcl_clone_url owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]
}

@test "shorthand with a .git suffix is not doubled for SSH" {
  call "_ghcl_clone_url owner/name.git"

  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]
}

@test "shorthand with a .git suffix is not doubled for HTTPS" {
  GH_HOST_PROTO=https call "_ghcl_clone_url owner/name.git"

  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]
}

@test "explicit protocol argument skips invoking gh" {
  GH_HOST_PROTO=ssh call "_ghcl_clone_url owner/name https"

  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]
  [ ! -s "$GH_LOG" ]
}

@test "a full HTTPS url passes through untouched without invoking gh" {
  GH_HOST_PROTO=ssh call "_ghcl_clone_url https://github.com/owner/name.git"

  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]
  [ ! -s "$GH_LOG" ]
}

@test "a full SSH url passes through untouched without invoking gh" {
  GH_HOST_PROTO=https call "_ghcl_clone_url git@github.com:owner/name.git"

  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]
  [ ! -s "$GH_LOG" ]
}

@test "real gh config resolves global and per-host git_protocol" {
  [ -n "$REAL_GH" ] || skip "gh not installed"
  rm -f "$TEST_BIN/gh"
  export GH_CONFIG_DIR="$BATS_TEST_TMPDIR/gh-config"
  mkdir -p "$GH_CONFIG_DIR"

  printf 'git_protocol: https\n' >"$GH_CONFIG_DIR/config.yml"
  call "_ghcl_clone_url owner/name"
  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]

  printf 'github.com:\n  git_protocol: ssh\n' >"$GH_CONFIG_DIR/hosts.yml"
  call "_ghcl_clone_url owner/name"
  [ "$status" -eq 0 ]
  [ "$output" = "git@github.com:owner/name.git" ]

  printf 'git_protocol: ssh\n' >"$GH_CONFIG_DIR/config.yml"
  printf 'github.com:\n  git_protocol: https\n' >"$GH_CONFIG_DIR/hosts.yml"
  call "_ghcl_clone_url owner/name"
  [ "$status" -eq 0 ]
  [ "$output" = "https://github.com/owner/name.git" ]
}

@test "repo dir is the clone target git would create" {
  call "_ghcl_repo_dir git@github.com:owner/name.git"

  [ "$status" -eq 0 ]
  [ "$output" = "name" ]
}

@test "repo dir strips the path from an HTTPS url" {
  call "_ghcl_repo_dir https://github.com/owner/name.git"

  [ "$status" -eq 0 ]
  [ "$output" = "name" ]
}

@test "repo dir handles a url with no .git suffix" {
  call "_ghcl_repo_dir https://github.com/owner/name"

  [ "$status" -eq 0 ]
  [ "$output" = "name" ]
}
