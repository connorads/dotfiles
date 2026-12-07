#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

UP="$FUNCTIONS_DIR/nix/up"

stub_bb_deployment() {
  mkdir -p "$TEST_HOME/.config/bb/deployment/current"
  printf '[tools]\n' >"$TEST_HOME/.config/bb/deployment/current/mise.toml"
  write_stub bb-deploy <<'EOF'
#!/usr/bin/env bash
echo "bb-deploy $*" >>"$TEST_LOG"
exit "${BB_PREPARE_EXIT:-0}"
EOF
}

@test "up prepares a deployed BB candidate after tool installation without activation" {
  stub_bb_deployment
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qFx 'bb-deploy prepare' "$TEST_LOG"
  ! grep -qFx 'bb-deploy activate' "$TEST_LOG"
  local install_line prepare_line
  install_line=$(grep -nFx 'mise install --locked' "$TEST_LOG" | cut -d: -f1)
  prepare_line=$(grep -nFx 'bb-deploy prepare' "$TEST_LOG" | cut -d: -f1)
  [ "$install_line" -lt "$prepare_line" ]
}

@test "up blocks rebuild when BB candidate verification fails" {
  stub_bb_deployment
  export BB_PREPARE_EXIT=1
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -ne 0 ]
  ! grep -qFx drs "$TEST_LOG"
}

@test "up leaves interactive BB installations alone without deployment pins" {
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  ! grep -q '^bb-deploy ' "$TEST_LOG"
}

@test "up checks managed server candidates instead of patching the stock desktop client" {
  stub_bb_deployment
  export BB_DEPLOY_SERVICE=user
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qFx 'bb-deploy prepare' "$TEST_LOG"
  ! grep -q '^bb-patch inspect ' "$TEST_LOG"
}

@test "up skips desktop patch inspection when system server pins a prepared package" {
  stub_bb_deployment
  export BB_DEPLOY_PACKAGE="/Users/example/.local/share/bb-deploy/releases/example/package"
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qFx 'bb-deploy prepare' "$TEST_LOG"
  ! grep -q '^bb-patch inspect ' "$TEST_LOG"
}

setup() {
  # Darwin-gate for determinism: the dispatch we assert is the macOS branch
  # (mise + brew + flake + drs). Linux paths (apt/nrs/hms) differ.
  [[ "$OSTYPE" == darwin* ]] || skip "macOS only (asserts the darwin up branch)"
  local jq_dir
  jq_dir="$(dirname "$(command -v jq)")" # capture before PATH is isolated
  setup_test_home
  export PATH="$PATH:$jq_dir"
  # The real tokens must never reach a test, nor the real fnox be asked for them.
  unset MISE_GITHUB_TOKEN HOMEBREW_GITHUB_API_TOKEN
  write_stub fnox <<'EOF'
#!/usr/bin/env bash
echo "fnox $*" >>"$TEST_LOG"
exit 1
EOF

  write_stub bb-patch <<'EOF'
#!/usr/bin/env bash
echo "bb-patch $*" >>"$TEST_LOG"
printf '%s\n' '{"classification":"stock","missingPatches":["session-options","activity"],"activationStatus":"unknown","runtimeVerificationStatus":"unknown"}'
exit "${BB_INSPECT_EXIT:-0}"
EOF

  mkdir -p "$TEST_HOME/.config/mise" "$TEST_HOME/.config/nix"
  : >"$TEST_HOME/.config/mise/mise.lock" # committed lock exists, empty
  : >"$TEST_HOME/.config/nix/flake.lock" # committed lock exists, empty

  write_stub df <<'EOF'
#!/usr/bin/env bash
echo "df $*" >>"$TEST_LOG"
[ -n "${DF_FAIL:-}" ] && exit 1
[ -n "${DF_FAIL_AFTER_CASK:-}" ] && [ -f "$HOME/first-done" ] && exit 1
available=${UP_TEST_SPACE:-20971520}
[ -f "$HOME/space-low" ] && available=1048576
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/test 40000000 1000000 %s 10%% /\n' "$available"
EOF

  write_stub scutil <<'EOF'
#!/usr/bin/env bash
echo "${UP_TEST_HOST:-Connors-Mac-mini}"
EOF

  write_stub nix <<'EOF'
#!/usr/bin/env bash
echo "nix $*" >>"$TEST_LOG"
[ -n "${NIX_PLAN_FAIL:-}" ] && { echo 'cache query failed' >&2; exit 1; }
if [ -n "${NIX_PLAN_BUILD:-}" ]; then
  echo 'this derivation will be built:' >&2
  echo '  /nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-compiler-heavy-tool.drv' >&2
fi
EOF

  # lockfile-audit runs for real (via the shebang) against stubbed
  # osv-scanner/dotfiles, so `up` tests exercise the actual audit wiring.
  ln -s "$FUNCTIONS_DIR/nix/lockfile-audit" "$TEST_BIN/lockfile-audit"
  mkdir -p "$TEST_HOME/project"
  : >"$TEST_HOME/project/pnpm-lock.yaml"

  # osv-scanner: log; OSV_STUB_MODE picks the scenario (clean|mal|cve|offline).
  write_stub osv-scanner <<'EOF'
#!/usr/bin/env bash
echo "osv-scanner $*" >>"$TEST_LOG"
case "${OSV_STUB_MODE:-clean}" in
  clean) echo '{"results":[]}'; exit 0 ;;
  mal)
    echo '{"results":[{"source":{"path":"/x/pnpm-lock.yaml"},"packages":[{"package":{"name":"evil","version":"1.0.0","ecosystem":"npm"},"vulnerabilities":[{"id":"MAL-2026-0001","summary":"malware"}]}]}]}'
    exit 1 ;;
  cve)
    echo '{"results":[{"source":{"path":"/x/pnpm-lock.yaml"},"packages":[{"package":{"name":"esbuild","version":"0.17.0","ecosystem":"npm"},"vulnerabilities":[{"id":"GHSA-xxxx-yyyy-zzzz","aliases":["CVE-2024-0001"],"summary":"vuln"}]}]}]}'
    exit 1 ;;
  offline) echo "connection failed" >&2; exit 127 ;;
esac
EOF

  # drs: log; DRS_FAIL exits non-zero, the shape of a rebuild that can't build
  # the freshly bumped flake.lock.
  write_stub drs <<'EOF'
#!/usr/bin/env bash
echo "drs $*" >>"$TEST_LOG"
[ -n "${DRS_FAIL:-}" ] && exit 1
exit 0
EOF

  write_stub sudo <<'EOF'
#!/usr/bin/env bash
echo "sudo $*" >>"$TEST_LOG"
if [ -n "${UP_SUDO_KEEPALIVE:-}" ]; then
  echo "sudo-parent=$PPID" >>"$TEST_LOG"
fi
[ -n "${SUDO_FAIL:-}" ] && exit 1
exit 0
EOF

  for cmd in brew macup-check tmux-upstream pin-audit \
    claude-telegram-clear-patch; do
    write_stub "$cmd" <<EOF
#!/usr/bin/env bash
echo "$cmd \$*" >>"$TEST_LOG"
if [ "$cmd" = "brew" ] && [ "\${1:-}" = "outdated" ] && [ -n "\${BREW_PARTIAL:-}" ]; then
  if [ -f "$HOME/.brew-upgrade-ran" ]; then
    echo '{"formulae":[{"name":"podman"}],"casks":[]}'
  else
    echo '{"formulae":[{"name":"podman"}],"casks":[{"name":"chatgpt"}]}'
  fi
  exit 0
fi
if [ "$cmd" = "brew" ] && [ "\${1:-}" = "upgrade" ] && [ -n "\${BREW_PARTIAL:-}" ]; then
  : >"$HOME/.brew-upgrade-ran"
  exit 1
fi
[ "$cmd" = "brew" ] && [ -n "\${BREW_FAIL:-}" ] && exit 1
if [ "$cmd" = "brew" ] && [ "\${1:-}" = "outdated" ]; then
  echo '{"formulae":[{"name":"example-tool"}],"casks":[]}'
fi
[ "$cmd" = "tmux-upstream" ] && [ -n "\${TMUX_UPSTREAM_FAIL:-}" ] && exit 1
exit 0
EOF
  done

  # mise: resolve a bump separately from installation. A failed resolution can
  # leave a partial lock; a successful installer can still corrupt its format.
  write_stub mise <<'EOF'
#!/usr/bin/env bash
echo "mise $*" >>"$TEST_LOG"
if [ "$*" = "current agy" ]; then
  printf '%s\n' "${AGY_PIN:-}"
  exit 0
fi
if [[ "$*" == 'config get --file '*env.BB_DEPLOY_SERVICE ]]; then
  echo "${BB_DEPLOY_SERVICE:-system}"
  exit 0
fi
if [[ "$*" == 'config get --file '*env.BB_DEPLOY_PACKAGE ]]; then
  [ -n "${BB_DEPLOY_PACKAGE:-}" ] || exit 1
  printf '%s\n' "$BB_DEPLOY_PACKAGE"
  exit 0
fi
echo "mise-cwd=$PWD" >>"$TEST_LOG"
echo "mise-token=${MISE_GITHUB_TOKEN-unset}" >>"$TEST_LOG"
[ -n "${MISE_DELAY:-}" ] && sleep "$MISE_DELAY"
if [ "$*" = "lock --global --bump" ]; then
  [ -n "${MISE_SIMULATE_BUMP:-}" ] && echo "bumped" >>"$HOME/.config/mise/mise.lock"
  [ -n "${MISE_FAIL_LOCK:-}" ] && exit 1
fi
if [ "$*" = "lock --global --dry-run --json" ]; then
  if [ -n "${MISE_FAIL_VALIDATION:-}" ] || grep -qF 'uv = ' "$HOME/.config/mise/mise.lock"; then
    echo 'Python dependency graphs require lockfile revision 2' >&2
    exit 1
  fi
fi
if [ "$1" = "install" ] && [ -n "${MISE_CORRUPT_LOCK:-}" ]; then
  echo 'uv = { path = "locks/pipx-ty/0.0.84", digest = "sha256:bad" }' >>"$HOME/.config/mise/mise.lock"
fi
[ "$1" = "install" ] && [ -n "${MISE_FAIL_INSTALL:-}" ] && exit 1
exit 0
EOF

  # nfu: log; write flake.lock so the flake commit branch is exercised.
  write_stub nfu <<'EOF'
#!/usr/bin/env bash
echo "nfu $*" >>"$TEST_LOG"
echo "updated" >>"$HOME/.config/nix/flake.lock"
[ -n "${NFU_FAIL:-}" ] && exit 1
exit 0
EOF

  # dotfiles: log; `ls-files` feeds lockfile-audit one tracked lockfile;
  # `diff --cached --quiet -- PATH` reports changes (exit 1)
  # only when PATH is a non-empty file, mirroring git so the commit branch
  # fires exactly when that lockfile actually changed.
  write_stub dotfiles <<'EOF'
#!/usr/bin/env bash
echo "dotfiles $*" >>"$TEST_LOG"
if [ "$1" = "ls-files" ]; then
  echo "project/pnpm-lock.yaml"
  exit 0
fi
if [[ "$*" == *"diff --cached --quiet"* ]]; then
  for a in "$@"; do f="$a"; done # last arg = path
  [ -s "$f" ] && exit 1 || exit 0
fi
[ "$1" = "commit" ] && [ -n "${DOTFILES_FAIL_COMMIT:-}" ] && exit 1
exit 0
EOF
}

stub_agy_runtime() {
  export AGY_PIN=1.5.9
  export AGY_CLI_DISABLE_AUTO_UPDATE=true
  printf 'export AGY_CLI_DISABLE_AUTO_UPDATE=true\n' >"$HOME/.zshenv"
  write_stub agy <<'EOF'
#!/bin/sh
echo "agy ${AGY_RUNTIME:-zsh} $*" >>"$TEST_LOG"
printf '%s\n' "${AGY_VERSION:-$AGY_PIN}"
EOF
  write_stub bb <<'EOF'
#!/bin/sh
case "$1 $2" in
  'machine list')
    printf '%s\n' '[{"id":"host_air","type":"persistent","machineProviderId":null},{"id":"host_remote","type":"persistent","machineProviderId":"manual"}]'
    ;;
  'terminal run')
    [ "$4" = host_air ] || exit 1
    while [ "$1" != "--" ]; do shift; done
    shift
    exec env AGY_RUNTIME=bb AGY_VERSION="${BB_AGY_VERSION:-$AGY_PIN}" \
      AGY_CLI_DISABLE_AUTO_UPDATE="${BB_AGY_UPDATER:-true}" "$@"
    ;;
esac
EOF
}

@test "up verifies protected pinned Antigravity from a fresh shell and BB terminal" {
  stub_agy_runtime
  run zsh --no-rcs "$UP" --frozen
  [ "$status" -eq 0 ]
  [[ "$output" == *"zsh: agy 1.5.9 with updater disabled"* &&
    "$output" == *"BB: agy 1.5.9 with updater disabled"* ]] || return 1
  grep -qFx 'agy zsh --version' "$TEST_LOG"
  grep -qFx 'agy bb --version' "$TEST_LOG"
}

@test "up reports missing Antigravity updater protection without starting the binary" {
  stub_agy_runtime
  : >"$HOME/.zshenv"
  export BB_AGY_UPDATER=false
  run zsh --no-rcs "$UP" --frozen
  [ "$status" -eq 0 ]
  [[ "$output" == *"zsh: AGY_CLI_DISABLE_AUTO_UPDATE must be true"* &&
    "$output" == *"BB: AGY_CLI_DISABLE_AUTO_UPDATE must be true"* &&
    "$output" == *"Antigravity runtime"*"exit 1"* ]] || return 1
  ! grep -q '^agy ' "$TEST_LOG"
}

@test "up reports Antigravity version drift separately for the shell and BB" {
  stub_agy_runtime
  export AGY_VERSION=1.5.13 BB_AGY_VERSION=1.5.14
  run zsh --no-rcs "$UP" --frozen
  [ "$status" -eq 0 ]
  [[ "$output" == *"zsh: agy reports 1.5.13, expected 1.5.9"* &&
    "$output" == *"BB: agy reports 1.5.14, expected 1.5.9"* &&
    "$output" == *"Antigravity runtime"*"exit 1"* ]]
}

@test "up Air refuses an unapproved Nix build before sudo and leaves its lock uncommitted" {
  export UP_TEST_HOST=Connors-MacBook-Air NIX_PLAN_BUILD=1
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  [[ "$output" == *"compiler-heavy-tool.drv"* ]]
  ! grep -qE '^sudo |^drs |dotfiles commit -m chore\(nix\)' "$TEST_LOG"
  [ -s "$HOME/.config/nix/flake.lock" ]
  [[ "$output" == *"build review"*"FAILED"* || "$output" == *"Failed"*"build review"* ]]
}

@test "up Air approved plan precedes authentication rebuild and lock commit" {
  export UP_TEST_HOST=Connors-MacBook-Air NIX_PLAN_BUILD=1
  run_on_pty y zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qF 'nix build --dry-run --no-link --no-write-lock-file --option allow-import-from-derivation false' "$TEST_LOG"
  grep -qF '#darwinConfigurations.Connors-MacBook-Air.system' "$TEST_LOG"
  grep -qF 'drs' "$TEST_LOG"
  grep -qF 'dotfiles commit -m chore(nix): update flake lock' "$TEST_LOG"
  local plan_line sudo_line
  plan_line=$(grep -n '^nix build' "$TEST_LOG" | cut -d: -f1)
  sudo_line=$(grep -n '^sudo ' "$TEST_LOG" | cut -d: -f1)
  [ "$plan_line" -lt "$sudo_line" ]
}

@test "up Air rejected frozen plan never rebuilds or bumps inputs" {
  export UP_TEST_HOST=Connors-MacBook-Air NIX_PLAN_BUILD=1
  run_on_pty n zsh --no-rcs "$UP" --frozen
  [ "$status" -eq 1 ]
  ! grep -qE '^drs |^nfu |mise lock --global --bump' "$TEST_LOG"
}

@test "up Air planning failure blocks rebuild and configuration already present needs no approval" {
  export UP_TEST_HOST=Connors-MacBook-Air
  NIX_PLAN_FAIL=1 run_zsh_function "$UP" --frozen
  [ "$status" -eq 1 ]
  ! grep -qF 'drs' "$TEST_LOG"
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  grep -qF 'drs' "$TEST_LOG"
}

@test "up cleanup summary separates policy from successful phase outcomes" {
  local cmd
  for cmd in nix-store nix-collect-garbage launchctl systemctl du; do
    write_stub "$cmd" <<'EOF'
#!/usr/bin/env bash
echo "${0##*/} $*" >>"$TEST_LOG"
exit 99
EOF
  done
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  [[ "$output" == *"Cleanup"*"Nix GC: scheduled separately; not run by up (see Nix configuration)"* ]] || false
  [[ "$output" == *"Homebrew automatic cleanup: managed by Homebrew; upgrade completed"* ]] || false
  [[ "$output" == *"Homebrew declared packages: rebuild completed; policy uninstalls undeclared packages; their app data stays on disk"* ]] || false
  [[ "$output" == *"mise: unused versions and caches are not explicitly pruned by up"* ]] || false
  [[ "$output" != *"APT autoremove:"* ]] || false
  ! grep -E 'brew cleanup|mise (prune|cache)|nix-store|nix-collect-garbage|launchctl|systemctl|^du ' "$TEST_LOG"
}

@test "up frozen cleanup summary retains rebuild policy" {
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  [[ "$output" == *"Homebrew automatic cleanup: managed by Homebrew; upgrade not attempted (frozen mode)"* ]] || false
  [[ "$output" == *"Homebrew declared packages: rebuild completed; policy uninstalls undeclared packages"* ]] || false
  ! grep -qF 'brew upgrade' "$TEST_LOG"
}

@test "up cleanup summary does not claim success after partial Homebrew failure" {
  BREW_PARTIAL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  [[ "$output" == *"Homebrew automatic cleanup: managed by Homebrew; upgrade failed; cleanup completion unknown"* ]] || false
  [[ "$output" == *"Homebrew declared packages: rebuild not attempted; policy"* ]] || false
}

@test "up cleanup summary distinguishes failed rebuild from early blocking" {
  DRS_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  [[ "$output" == *"Homebrew declared packages: rebuild failed; cleanup completion unknown; policy"* ]] || false

  : >"$TEST_HOME/.config/nix/flake.lock"
  OSV_STUB_MODE=mal run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  [[ "$output" == *"Homebrew automatic cleanup: managed by Homebrew; upgrade not attempted"* ]] || false
  [[ "$output" == *"Homebrew declared packages: rebuild not attempted; policy"* ]] || false
}

run_linux_up() {
  # zsh initialises OSTYPE itself; assign it inside the isolated shell.
  OSTYPE=linux-gnu
  local up_script=$1
  shift
  source "$up_script" "$@"
}

@test "up Linux cleanup summary reports APT success failure and frozen skip" {
  write_stub apt-get <<'EOF'
#!/usr/bin/env bash
echo "apt-get $*" >>"$TEST_LOG"
[ "${APT_FAIL:-}" = "${1:-}" ] && exit 1
exit 0
EOF
  write_stub sudo <<'EOF'
#!/usr/bin/env bash
echo "sudo $*" >>"$TEST_LOG"
[ "${1:-}" = "-v" ] && exit 0
[ "${1:-}" = "-n" ] && exit 0
exec "$@"
EOF
  write_stub hms <<'EOF'
#!/usr/bin/env bash
echo hms >>"$TEST_LOG"
EOF
  # Export the helper as source text rather than relying on inherited OSTYPE.
  local driver="$TEST_HOME/linux-up.zsh"
  declare -f run_linux_up >"$driver"
  printf '\nrun_linux_up "$@"\n' >>"$driver"

  run zsh --no-rcs "$driver" "$UP"
  [ "$status" -eq 0 ]
  [[ "$output" == *"APT autoremove: completed"* ]] || false
  [[ "$output" != *"Homebrew automatic cleanup:"* ]] || false
  [[ "$output" == *"Nix GC: scheduled separately; not run by up"* ]] || false
  grep -qF 'apt-get autoremove -y' "$TEST_LOG"

  : >"$TEST_HOME/.config/nix/flake.lock"
  ! grep -qE "^brew (vulns|doctor)" "$TEST_LOG"
  : >"$TEST_LOG"
  APT_FAIL=upgrade run zsh --no-rcs "$driver" "$UP"
  [ "$status" -ne 0 ]
  [[ "$output" == *"APT autoremove: APT phase failed; cleanup completion unknown"* ]] || false
  ! grep -qF 'apt-get autoremove' "$TEST_LOG"

  run zsh --no-rcs "$driver" "$UP" --frozen
  [ "$status" -eq 0 ]
  [[ "$output" == *"APT autoremove: not attempted (frozen mode)"* ]] || false
  ! grep -qE "^brew (vulns|doctor)" "$TEST_LOG"
}

@test "up resolves then installs and validates before committing each lock" {
  MISE_SIMULATE_BUMP=1 run_zsh_function "$UP"
  [ "$status" -eq 0 ]
  ! grep -qF 'mise upgrade' "$TEST_LOG"
  local bump_line install_line validation_line commit_line
  bump_line=$(grep -nFx 'mise lock --global --bump' "$TEST_LOG" | cut -d: -f1)
  install_line=$(grep -nFx 'mise install --locked' "$TEST_LOG" | cut -d: -f1)
  validation_line=$(grep -nFx 'mise lock --global --dry-run --json' "$TEST_LOG" | tail -1 | cut -d: -f1)
  commit_line=$(grep -nF 'dotfiles commit -m chore(mise)' "$TEST_LOG" | cut -d: -f1)
  [ "$bump_line" -lt "$install_line" ]
  [ "$install_line" -lt "$validation_line" ]
  [ "$validation_line" -lt "$commit_line" ]
  grep -qF 'dotfiles commit -m chore(mise): update tool lock' "$TEST_LOG"
  grep -qF 'dotfiles commit -m chore(nix): update flake lock' "$TEST_LOG"
  grep -qF "dotfiles commit -m chore(mise): update tool lock -- $TEST_HOME/.config/mise/mise.lock" "$TEST_LOG"
  grep -qF "dotfiles commit -m chore(nix): update flake lock -- $TEST_HOME/.config/nix/flake.lock" "$TEST_LOG"
  grep -qF 'brew update' "$TEST_LOG"
  grep -qF 'brew upgrade --formula --no-ask' "$TEST_LOG"
  grep -qF 'nfu' "$TEST_LOG"
  grep -qF 'claude-telegram-clear-patch --reapply' "$TEST_LOG"
  [[ "$output" == *"=> UPDATE COMPLETE (update)"* ]]
}

@test "up puts the gh wrapper ahead of a stale mise shim for Homebrew" {
  mkdir -p "$HOME/.local/bin" "$HOME/.local/share/mise/shims"
  write_executable "$HOME/.local/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "wrapper gh"
EOF
  write_executable "$HOME/.local/share/mise/shims/gh" <<'EOF'
#!/usr/bin/env bash
echo "stale mise gh"
EOF
  export PATH="$HOME/.local/share/mise/shims:$PATH"
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
command -v gh >>"$TEST_LOG"
[ "$1" = outdated ] && echo '{"formulae":[],"casks":[]}'
exit 0
EOF

  run_zsh_function "$UP" --no-audit

  [ "$status" -eq 0 ]
  grep -qFx "$HOME/.local/bin/gh" "$TEST_LOG"
  ! grep -qFx "$HOME/.local/share/mise/shims/gh" "$TEST_LOG"
}

stub_token_consumers() {
  write_stub fnox <<'EOF'
#!/usr/bin/env bash
echo "fnox $*" >>"$TEST_LOG"
[ "$1" = get ] && echo "fnox-$2"
exit 0
EOF
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew-token=${HOMEBREW_GITHUB_API_TOKEN-unset}" >>"$TEST_LOG"
[ "$1" = outdated ] && echo '{"formulae":[],"casks":[]}'
exit 0
EOF
}

@test "up loads unset GitHub API tokens from fnox for mise and Homebrew" {
  stub_token_consumers

  run_zsh_function "$UP" --no-audit

  [ "$status" -eq 0 ]
  grep -qFx 'mise-token=fnox-MISE_GITHUB_TOKEN' "$TEST_LOG"
  grep -qFx 'brew-token=fnox-HOMEBREW_GITHUB_API_TOKEN' "$TEST_LOG"
}

@test "up keeps GitHub API tokens already in the environment" {
  stub_token_consumers
  export MISE_GITHUB_TOKEN=env-mise HOMEBREW_GITHUB_API_TOKEN=env-brew

  run_zsh_function "$UP" --no-audit

  [ "$status" -eq 0 ]
  grep -qFx 'mise-token=env-mise' "$TEST_LOG"
  grep -qFx 'brew-token=env-brew' "$TEST_LOG"
  ! grep -qF 'fnox get' "$TEST_LOG"
}

@test "up as a function leaves fnox tokens out of the calling shell" {
  stub_token_consumers
  run zsh --no-rcs -c 'fpath=("$1" $fpath); autoload -Uz up; up --no-audit >/dev/null 2>&1; print -r -- "caller-token=${MISE_GITHUB_TOKEN-unset}"' \
    _ "$FUNCTIONS_DIR/nix"
  [ "$status" -eq 0 ]
  [ "$output" = "caller-token=unset" ]
  grep -qFx 'mise-token=fnox-MISE_GITHUB_TOKEN' "$TEST_LOG"
}

@test "up gives consumers no token rather than an empty one when fnox resolves none" {
  run_zsh_function "$UP" --no-audit

  [ "$status" -eq 0 ]
  grep -qFx 'mise-token=unset' "$TEST_LOG"
}

@test "up uses home tool configuration without changing the caller directory" {
  cd "$TEST_HOME/project"
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qFx "mise-cwd=$TEST_HOME" "$TEST_LOG"
  ! grep -qFx "mise-cwd=$TEST_HOME/project" "$TEST_LOG"
  [ "$PWD" = "$TEST_HOME/project" ]
}

@test "up lock commits leave unrelated staged files alone" {
  local git_dir="$TEST_HOME/git/dotfiles"
  mkdir -p "$git_dir" "$TEST_HOME/.config/mise" "$TEST_HOME/.config/nix"
  git init --bare -q "$git_dir"
  git --git-dir="$git_dir" --work-tree="$TEST_HOME" config user.name "up test"
  git --git-dir="$git_dir" --work-tree="$TEST_HOME" config user.email "up-test@users.noreply.github.com"
  git --git-dir="$git_dir" --work-tree="$TEST_HOME" config commit.gpgsign false

  echo "mise-initial" >"$TEST_HOME/.config/mise/mise.lock"
  echo "flake-initial" >"$TEST_HOME/.config/nix/flake.lock"
  echo "keep me staged" >"$TEST_HOME/unrelated.txt"
  git --git-dir="$git_dir" --work-tree="$TEST_HOME" add \
    "$TEST_HOME/.config/mise/mise.lock" \
    "$TEST_HOME/.config/nix/flake.lock" \
    "$TEST_HOME/unrelated.txt"
  git --git-dir="$git_dir" --work-tree="$TEST_HOME" commit -qm initial
  echo "unrelated change" >>"$TEST_HOME/unrelated.txt"
  git --git-dir="$git_dir" --work-tree="$TEST_HOME" add "$TEST_HOME/unrelated.txt"

  write_stub dotfiles <<'EOF'
#!/usr/bin/env bash
echo "dotfiles $*" >>"$TEST_LOG"
git --git-dir="$HOME/git/dotfiles" --work-tree="$HOME" "$@"
EOF

  MISE_SIMULATE_BUMP=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  [ "$(git --git-dir="$git_dir" --work-tree="$TEST_HOME" log -2 --name-only --format= | grep -c '^unrelated.txt$')" -eq 0 ]
  [ "$(git --git-dir="$git_dir" --work-tree="$TEST_HOME" diff --cached --name-only)" = "unrelated.txt" ]
}

@test "up refuses dirty locks before mutation" {
  echo "local edit" >>"$TEST_HOME/.config/mise/mise.lock"

  run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  [[ "$output" == *"refusing to update a missing or dirty lock: .config/mise/mise.lock"* ]] || false
  [[ "$output" == *"Failed"*"preflight"* ]] || false
  ! grep -qF 'mise lock --global --bump' "$TEST_LOG"
  ! grep -qF 'mise install' "$TEST_LOG"
  ! grep -qF 'brew' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
}

@test "up --frozen rejects dirty mise.lock but permits dirty flake.lock" {
  echo "local edit" >>"$TEST_HOME/.config/mise/mise.lock"
  run_zsh_function "$UP" --frozen
  [ "$status" -ne 0 ]
  ! grep -qF 'mise install' "$TEST_LOG"

  : >"$TEST_LOG"
  : >"$TEST_HOME/.config/mise/mise.lock"
  echo "failed bump" >"$TEST_HOME/.config/nix/flake.lock"
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  grep -qF 'mise install' "$TEST_LOG"
  grep -qF 'drs' "$TEST_LOG"
}

@test "up skips the mise commit when resolution changed nothing" {
  run_zsh_function "$UP" # no MISE_SIMULATE_BUMP -> lock unchanged
  [ "$status" -eq 0 ]
  grep -qFx 'mise lock --global --bump' "$TEST_LOG"
  grep -qFx 'mise install --locked' "$TEST_LOG"
  ! grep -qF 'update tool lock' "$TEST_LOG"
  # the flake half still runs independently of the mise no-op
  grep -qF 'dotfiles commit -m chore(nix): update flake lock' "$TEST_LOG"
  grep -qF 'brew update' "$TEST_LOG"
  grep -qF 'brew upgrade --formula --no-ask' "$TEST_LOG"
}

@test "up does not install or commit the lock when resolution failed" {
  MISE_SIMULATE_BUMP=1 MISE_FAIL_LOCK=1 run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  ! grep -qF 'update tool lock' "$TEST_LOG" # the commit that must not happen
  ! grep -qF 'mise install' "$TEST_LOG"
  [[ "$output" == *"NOT committing mise.lock"* ]] || false
  [[ "$output" != *"command not found"* ]] || false
  grep -qF "dotfiles diff --quiet -- $TEST_HOME/.config/mise/mise.lock" "$TEST_LOG"
  [[ "$output" == *"Failed"*"mise"* ]] || false
  [[ "$output" != *"up -s"* ]] || false
  ! grep -qF 'brew update' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
  grep -qF 'pin-audit' "$TEST_LOG"
}

@test "up rejects an unreadable committed lock before any mutation" {
  local mode
  for mode in --no-audit --frozen; do
    MISE_FAIL_VALIDATION=1 run_zsh_function "$UP" "$mode"
    [ "$status" -eq 1 ]
    [[ "$output" == *"Failed"*"preflight"* ]] || false
    [[ "$output" == *"Python dependency graphs require lockfile revision 2"* ]] || false
    ! grep -qF 'mise lock --global --bump' "$TEST_LOG"
    ! grep -qF 'mise install' "$TEST_LOG"
    ! grep -qF 'dotfiles add' "$TEST_LOG"
    ! grep -qF 'brew' "$TEST_LOG"
    ! grep -qF 'nfu' "$TEST_LOG"
    ! grep -qF 'drs' "$TEST_LOG"
  done
}

@test "up does not commit a resolved lock when locked installation failed" {
  MISE_SIMULATE_BUMP=1 MISE_FAIL_INSTALL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx 'mise lock --global --bump' "$TEST_LOG"
  grep -qFx 'mise install --locked' "$TEST_LOG"
  ! grep -qF 'update tool lock' "$TEST_LOG"
  ! grep -qF 'brew update' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
  [[ "$output" == *"NOT committing mise.lock"* ]] || false
}

@test "up rejects a lock corrupted by an installer that exits zero" {
  MISE_SIMULATE_BUMP=1 MISE_CORRUPT_LOCK=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx 'mise install --locked' "$TEST_LOG"
  [ "$(grep -cFx 'mise lock --global --dry-run --json' "$TEST_LOG")" -eq 2 ]
  ! grep -qF 'update tool lock' "$TEST_LOG"
  ! grep -qF 'brew update' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
  grep -qF 'uv = ' "$TEST_HOME/.config/mise/mise.lock"
  [[ "$output" == *"NOT committing mise.lock"* ]] || false
  [[ "$output" == *"Python dependency graphs require lockfile revision 2"* ]] || false
}

@test "up frozen mode stops rebuilding when installation corrupts the lock" {
  MISE_CORRUPT_LOCK=1 run_zsh_function "$UP" --frozen
  [ "$status" -eq 1 ]
  grep -qFx 'mise install --locked' "$TEST_LOG"
  [ "$(grep -cFx 'mise lock --global --dry-run --json' "$TEST_LOG")" -eq 2 ]
  ! grep -qF 'mise lock --global --bump' "$TEST_LOG"
  ! grep -qF 'dotfiles commit' "$TEST_LOG"
  ! grep -qF 'drs' "$TEST_LOG"
  [[ "$output" == *"Failed"*"mise"* ]] || false
  [[ "$output" == *"Next"*"reconcile mise.lock"* ]] || false
}

@test "up stops later mutations when Homebrew fails" {
  BREW_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  grep -qF 'brew update' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
  ! grep -qF 'drs' "$TEST_LOG"
  grep -qF 'macup-check' "$TEST_LOG"
  grep -qF 'pin-audit' "$TEST_LOG"
}

@test "up reports Homebrew partial success from before and after state" {
  BREW_PARTIAL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  [[ "$output" == *"brew"*"1 no longer outdated; remaining after upgrade: formula/podman"* ]] || false
  [[ "$output" == *"Not attempted"*"flake update"*"blocked by brew"* ]] || false
  [[ "$output" == *"rerun up"* ]] || false
}

@test "up diagnoses an inactive mise gh shim from the captured Homebrew failure" {
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
if [ "${1:-}" = update ]; then
  echo 'mise ERROR No version is set for shim: gh' >&2
  exit 1
fi
echo '{"formulae":[],"casks":[]}'
EOF
  run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  [[ "$output" == *"inactive mise gh shim selected"* ]] || false
  [[ "$output" == *"recent output:"*"No version is set for shim: gh"* ]] || false
  [[ "$output" == *"full log:"* ]]
}

@test "up surfaces buried disk exhaustion and preserves Homebrew partial success" {
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
case "${1:-}" in
  outdated)
    if [ -f "$HOME/.brew-upgrade-ran" ]; then
      echo '{"formulae":[{"name":"podman"}],"casks":[]}'
    else
      echo '{"formulae":[{"name":"podman"}],"casks":[{"name":"chatgpt"}]}'
    fi
    ;;
  doctor) echo "doctor context"; exit 1 ;;
  upgrade)
    : >"$HOME/.brew-upgrade-ran"
    echo 'ditto: LM Studio.app: No space left on device' >&2
    for ((i = 0; i < 25; i++)); do
      echo 'trailing cleanup output' >&2
    done
    exit 1
    ;;
esac
EOF
  run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  [[ "$output" == *"disk space exhausted"*"recent output:"* ]] || false
  [[ "$output" == *"Failed"*"1 no longer outdated; remaining after upgrade: formula/podman; disk space exhausted"* ]] || false
  [[ "$output" == *"Next"*"Free disk space before retrying"*"rerun up"* ]] || false
  [[ "$output" == *"doctor context"*"Failed"*"disk space exhausted"* ]] || false
  [[ "$output" == *"full log:"* ]] || false
  ! grep -qF 'nfu' "$TEST_LOG"
  ! grep -qF 'drs' "$TEST_LOG"

  run_zsh_function "$UP" --no-audit --verbose
  [ "$status" -ne 0 ]
  [[ "$output" == *"Failed"*"0 no longer outdated; remaining after upgrade: formula/podman; disk space exhausted"* ]] || false
  [[ "$output" == *"Next"*"Free disk space before retrying"*"rerun up"* ]] || false
}

@test "up does not diagnose disk exhaustion from an earlier successful phase" {
  write_stub claude-channels-patch <<'EOF'
#!/usr/bin/env bash
echo 'No space left on device' >&2
exit 0
EOF
  BREW_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -ne 0 ]
  [[ "$output" != *"disk space exhausted"* ]] || false
  [[ "$output" != *"Free disk space before retrying"* ]] || false
}

@test "up logs successful command output instead of streaming it by default" {
  write_stub mise <<'EOF'
#!/usr/bin/env bash
echo "mise $*" >>"$TEST_LOG"
echo 'mise noisy output'
exit 0
EOF
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  [[ "$output" != *"mise noisy output"* ]]
  local log_file
  log_file=$(find "$XDG_CACHE_HOME/up" -type f -name '*.log' | head -1)
  [ -n "$log_file" ]
  grep -qF 'mise noisy output' "$log_file"
  [ "$(stat -f '%Lp' "$log_file")" = 600 ]
  [[ "$output" == *"Log"*"$log_file"* ]]
}

@test "up --verbose streams command output and retains the log" {
  write_stub mise <<'EOF'
#!/usr/bin/env bash
echo "mise $*" >>"$TEST_LOG"
echo 'mise verbose output'
exit 0
EOF
  run_zsh_function "$UP" --frozen --verbose
  [ "$status" -eq 0 ]
  [[ "$output" == *"mise verbose output"* ]]
  grep -qF 'mise verbose output' "$XDG_CACHE_HOME"/up/*.log
}

@test "up does not commit flake.lock when the rebuild failed" {
  MISE_SIMULATE_BUMP=1 DRS_FAIL=1 run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  grep -qF 'nfu' "$TEST_LOG"
  ! grep -qF 'update flake lock' "$TEST_LOG" # the commit that must not happen
  [[ "$output" == *"NOT committing flake.lock"* ]] || false
  [[ "$output" == *"Failed"*"rebuild"* ]] || false
  [[ "$output" == *"up -s"* ]] || false
  # the mise half is unaffected: its own lock still commits
  grep -qF 'dotfiles commit -m chore(mise): update tool lock' "$TEST_LOG"
}

@test "up --frozen installs and validates with no bumps, brew, flake, or commit" {
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  grep -qFx 'mise install --locked' "$TEST_LOG"
  [ "$(grep -cFx 'mise lock --global --dry-run --json' "$TEST_LOG")" -eq 2 ]
  grep -qF 'claude-telegram-clear-patch --reapply' "$TEST_LOG"
  ! grep -qF 'mise upgrade' "$TEST_LOG"
  ! grep -qF 'mise lock --global --bump' "$TEST_LOG"
  ! grep -qF 'brew' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
  ! grep -qF 'dotfiles commit' "$TEST_LOG"
  # rebuild still proceeds
  grep -qF 'drs' "$TEST_LOG"
}

@test "up -s is an alias for --frozen" {
  run_zsh_function "$UP" -s
  [ "$status" -eq 0 ]
  grep -qF 'mise install' "$TEST_LOG"
  ! grep -qF 'mise upgrade' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
}

@test "up --skip-flake is an alias for --frozen" {
  run_zsh_function "$UP" --skip-flake
  [ "$status" -eq 0 ]
  grep -qF 'mise install' "$TEST_LOG"
  ! grep -qF 'mise upgrade' "$TEST_LOG"
  ! grep -qF 'nfu' "$TEST_LOG"
}

@test "up rejects unknown arguments before running anything" {
  run_zsh_function "$UP" --dry-run
  [ "$status" -eq 2 ]
  [[ "$output" == *"unknown argument: --dry-run"* ]] || false
  [[ "$output" == *"usage: up"* ]] || false
  [ ! -s "$TEST_LOG" ]

  run_zsh_function "$UP" --frozn
  [ "$status" -eq 2 ]
  [ ! -s "$TEST_LOG" ]
}

@test "up --help reports usage without running anything" {
  run_zsh_function "$UP" --help
  [ "$status" -eq 0 ]
  [[ "$output" == *"usage: up"* ]] || false
  [ ! -s "$TEST_LOG" ]
}

@test "up fails at the privileged phase when non-interactive sudo validation fails" {
  SUDO_FAIL=1 run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  grep -qF 'osv-scanner scan source' "$TEST_LOG"
  grep -qFx 'mise lock --global --bump' "$TEST_LOG"
  grep -qF 'brew update' "$TEST_LOG"
  grep -qF 'nfu' "$TEST_LOG"
  grep -qF 'sudo -n -v' "$TEST_LOG"
  ! grep -qF 'drs' "$TEST_LOG"
  [[ "$output" == *"Failed"*"rebuild"*"sudo authentication unavailable"* ]] || false
  [[ "$output" == *"rerun 'up -s' in an interactive terminal"* ]]
}

@test "up acquires sudo immediately before privileged work" {
  MISE_DELAY=0.2 run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  local mise_line sudo_line drs_line
  mise_line=$(grep -nF 'mise install' "$TEST_LOG" | cut -d: -f1)
  sudo_line=$(grep -nF 'sudo -n -v' "$TEST_LOG" | cut -d: -f1)
  drs_line=$(grep -nF 'drs' "$TEST_LOG" | cut -d: -f1)
  [ "$mise_line" -lt "$sudo_line" ]
  [ "$sudo_line" -lt "$drs_line" ]
}

@test "up validates sudo interactively when stdin is a TTY" {
  run /usr/bin/script -q /dev/null "$UP" --frozen
  [ "$status" -eq 0 ]
  grep -qF 'sudo -v' "$TEST_LOG"
}

@test "up runs the lockfile audit before bumping" {
  run_zsh_function "$UP"
  [ "$status" -eq 0 ]
  grep -qF 'osv-scanner scan source' "$TEST_LOG"
  # The audit precedes lock resolution, the first mutation.
  audit_line=$(grep -nF 'osv-scanner scan source' "$TEST_LOG" | head -1 | cut -d: -f1)
  bump_line=$(grep -nFx 'mise lock --global --bump' "$TEST_LOG" | cut -d: -f1)
  [ "$audit_line" -lt "$bump_line" ]
}

@test "up --frozen skips the lockfile audit" {
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  ! grep -qF 'osv-scanner' "$TEST_LOG"
}

@test "up --no-audit skips the audit but still bumps" {
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  ! grep -qF 'osv-scanner' "$TEST_LOG"
  grep -qFx 'mise lock --global --bump' "$TEST_LOG"
}

@test "up aborts before any mutation on a MAL-* finding" {
  OSV_STUB_MODE=mal run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  grep -qF 'osv-scanner scan source' "$TEST_LOG"
  ! grep -qF 'mise lock --global --bump' "$TEST_LOG"
  ! grep -qF 'mise install' "$TEST_LOG"
  ! grep -qF 'dotfiles commit' "$TEST_LOG"
  ! grep -qF 'brew' "$TEST_LOG"
  [[ "$output" == *"Failed"*"audit"* ]] || false
  [[ "$output" == *"=> UPDATE INCOMPLETE"* ]]
}

@test "up never commits flake.lock when its update failed" {
  NFU_FAIL=1 run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  grep -qF 'nfu' "$TEST_LOG"
  ! grep -qF 'drs' "$TEST_LOG"
  ! grep -qF 'update flake lock' "$TEST_LOG"
  [[ "$output" == *"Failed"*"flake update"* ]] || false
  [[ "$output" == *"Not attempted"*"flake lock"*"blocked by flake update"* ]]
}

@test "up reports commit failures and exits non-zero" {
  MISE_SIMULATE_BUMP=1 DOTFILES_FAIL_COMMIT=1 run_zsh_function "$UP"
  [ "$status" -ne 0 ]
  [[ "$output" == *"Failed"*"mise lock"*"commit failed"* ]] || false
  [[ "$output" == *"dhk check"* ]] || false
  [[ "$output" == *"=> UPDATE INCOMPLETE"* ]]
}

@test "up advisory failures warn without failing the run" {
  TMUX_UPSTREAM_FAIL=1 run_zsh_function "$UP"
  [ "$status" -eq 0 ]
  [[ "$output" == *"Advisories"*"tmux"*"exit 1"* ]] || false
  [[ "$output" == *"=> UPDATE COMPLETE"* ]]
}

@test "up runs the report-only pin-audit on the bump path" {
  run_zsh_function "$UP"
  [ "$status" -eq 0 ]
  grep -qF 'pin-audit' "$TEST_LOG"
}

@test "up --frozen skips pin-audit" {
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  ! grep -qF 'pin-audit' "$TEST_LOG"
}

@test "up proceeds when the scanner is offline (warn-not-block)" {
  OSV_STUB_MODE=offline run_zsh_function "$UP"
  [ "$status" -eq 0 ]
  grep -qFx 'mise lock --global --bump' "$TEST_LOG"
  grep -qF 'dotfiles commit -m chore(nix): update flake lock' "$TEST_LOG"
}

@test "up refreshes metadata before counting formula and cask progress" {
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
case "$1" in
  update) : >"$HOME/refreshed" ;;
  outdated)
    [ "${HOMEBREW_NO_AUTO_UPDATE:-}" = 1 ] || exit 9
    if [ -f "$HOME/refreshed" ] && [ ! -f "$HOME/upgraded" ]; then
      echo '{"formulae":[{"name":"same"}],"casks":[{"name":"same"}]}'
    else
      echo '{"formulae":[],"casks":[]}'
    fi ;;
  upgrade)
    [ "${HOMEBREW_NO_AUTO_UPDATE:-}" = 1 ] || exit 9
    : >"$HOME/upgraded" ;;
esac
EOF
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  [[ "$output" == *"2 no longer outdated; none remaining after upgrade"* ]]
}

@test "up snapshot errors stop upgrades without inventing progress" {
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
if [ "$1" = outdated ]; then
  echo 'snapshot unavailable' >&2
  echo '{"formulae":{},"casks":[]}'
  exit "${SNAPSHOT_EXIT:-0}"
fi
exit 0
EOF
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  [[ "$output" == *"counts unavailable"* ]]
  grep -qF 'snapshot unavailable' "$XDG_CACHE_HOME"/up/*.log
  ! grep -q '^brew upgrade' "$TEST_LOG"
  : >"$TEST_HOME/.config/nix/flake.lock"
  SNAPSHOT_EXIT=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  [[ "$output" == *"counts unavailable"* ]]
}

@test "up failed refresh never upgrades or captures misleading snapshots" {
  BREW_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  ! grep -qF 'brew upgrade' "$TEST_LOG"
  ! grep -qF 'brew outdated' "$TEST_LOG"
}

_brew_report_fixture() {
  write_stub brew <<'STUB'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
case "$1" in
  update) exit "${REPORT_UPDATE_EXIT:-0}" ;;
  upgrade) exit "${REPORT_UPGRADE_EXIT:-0}" ;;
  outdated) echo '{"formulae":[],"casks":[]}' ;;
  doctor|vulns)
    echo "report-auto-update=${HOMEBREW_NO_AUTO_UPDATE:-unset}" >>"$TEST_LOG"
    command -v gh >>"$TEST_LOG"
    echo "$1 native report"
    echo "$1 coverage warning" >&2
    exit "${REPORT_EXIT:-0}" ;;
esac
STUB
}

@test "up Brew scan follows rebuild and lock commit with native output logged" {
  _brew_report_fixture
  run_zsh_function "$UP"
  [ "$status" -eq 0 ]
  [[ "$output" == *"vulns native report"*"Advisories"*"brew vulns"* ]]
  [[ "$output" == *"vulns coverage warning"* ]]
  grep -qF 'vulns native report' "$XDG_CACHE_HOME"/up/*.log
  grep -qF 'vulns coverage warning' "$XDG_CACHE_HOME"/up/*.log
  local commit_line scan_line
  commit_line=$(grep -nF 'dotfiles commit -m chore(nix)' "$TEST_LOG" | cut -d: -f1)
  scan_line=$(grep -nF 'brew vulns --list-skipped' "$TEST_LOG" | cut -d: -f1)
  [ "$commit_line" -lt "$scan_line" ]
  ! grep -qF 'brew doctor' "$TEST_LOG"
  grep -qFx 'report-auto-update=1' "$TEST_LOG"
}

@test "up Brew scan findings and unavailable scans remain advisory" {
  _brew_report_fixture
  local report_exit
  for report_exit in 1 127; do
    : >"$TEST_HOME/.config/nix/flake.lock"
    REPORT_EXIT=$report_exit run_zsh_function "$UP"
    [ "$status" -eq 0 ]
    [[ "$output" == *"UPDATE COMPLETE"* ]]
    [[ "$output" == *"brew vulns: advisory returned exit $report_exit"* ]]
    [[ "$output" != *"brew vulns failed"* ]]
    [[ "$output" == *"Next"*"brew vulns --list-skipped"* ]]
    [[ "$output" == *"Homebrew automatic cleanup:"*"upgrade completed"* ]]
  done
}

@test "up Brew scan still reports after a failed rebuild" {
  _brew_report_fixture
  DRS_FAIL=1 run_zsh_function "$UP"
  [ "$status" -eq 1 ]
  grep -qF 'brew vulns --list-skipped' "$TEST_LOG"
  ! grep -qF 'brew doctor' "$TEST_LOG"
  ! grep -qF 'dotfiles commit -m chore(nix)' "$TEST_LOG"
  [[ "$output" == *"rebuild failed; cleanup completion unknown"* ]]
}

@test "up Brew advisories honour audit opt-out frozen mode and earlier blocking" {
  _brew_report_fixture
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  ! grep -qF 'brew vulns' "$TEST_LOG"
  ! grep -qF 'osv-scanner scan source' "$TEST_LOG"
  : >"$TEST_HOME/.config/nix/flake.lock"
  run_zsh_function "$UP" --frozen
  [ "$status" -eq 0 ]
  ! grep -qF 'brew vulns' "$TEST_LOG"
  MISE_FAIL_LOCK=1 run_zsh_function "$UP"
  [ "$status" -eq 1 ]
  ! grep -qF 'brew vulns' "$TEST_LOG"
  ! grep -qF 'brew doctor' "$TEST_LOG"
}

@test "up Brew doctor warnings preserve the original failure and gh lookup" {
  _brew_report_fixture
  mkdir -p "$HOME/.local/bin" "$HOME/stale-shims"
  write_executable "$HOME/.local/bin/gh" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
  write_executable "$HOME/stale-shims/gh" <<'STUB'
#!/usr/bin/env bash
exit 1
STUB
  export PATH="$HOME/stale-shims:$PATH"
  REPORT_UPDATE_EXIT=1 REPORT_EXIT=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx 'brew doctor' "$TEST_LOG"
  grep -qFx "$HOME/.local/bin/gh" "$TEST_LOG"
  ! grep -qFx "$HOME/stale-shims/gh" "$TEST_LOG"
  ! grep -qF 'brew vulns' "$TEST_LOG"
  [[ "$output" == *"brew failed - recent output:"* ]]
  [[ "$output" == *"Advisories"*"brew doctor"* ]]
  [[ "$output" == *"upgrade failed; cleanup completion unknown"* ]]
  [[ "$output" != *"brew doctor failed"* ]]
}

@test "up Brew scan runs after upgrade failure and doctor" {
  _brew_report_fixture
  REPORT_UPGRADE_EXIT=1 REPORT_EXIT=127 run_zsh_function "$UP"
  [ "$status" -eq 1 ]
  local doctor_line scan_line
  doctor_line=$(grep -nFx 'brew doctor' "$TEST_LOG" | cut -d: -f1)
  scan_line=$(grep -nFx 'brew vulns --list-skipped' "$TEST_LOG" | cut -d: -f1)
  [ "$doctor_line" -lt "$scan_line" ]
  ! grep -qF 'drs' "$TEST_LOG"
  [[ "$output" == *"brew doctor: advisory returned exit 127"* ]]
  [[ "$output" == *"brew vulns: advisory returned exit 127"* ]]
}

# mise emits both real WARN shapes; 6 warnings over 3 repos, so the row must
# report repos, not warnings. The hint line is the one that names the variable.
_mise_github_401_fixture() {
  write_stub mise <<'EOF'
#!/usr/bin/env bash
echo "mise $*" >>"$TEST_LOG"
if [ "$1" = "upgrade" ] || [ "$1" = "install" ]; then
  for repo in herdrdev/herdr aws/aws-cli cli/cli; do
    echo "mise WARN  Error getting latest version for github:$repo: HTTP status client error (401 Unauthorized) for url (https://api.github.com/repos/$repo/releases?per_page=100)" >&2
    echo "mise WARN  Remote versions cannot be fetched for $repo: HTTP status client error (401 Unauthorized) for url (https://api.github.com/repos/$repo/tags?per_page=100)" >&2
    echo 'mise hint: the token in `MISE_GITHUB_TOKEN` was rejected by GitHub (401 Unauthorized)' >&2
  done
fi
exit 0
EOF
}

@test "up reports a GitHub 401 degradation while the mise phase stays applied" {
  _mise_github_401_fixture
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  [[ "$output" == *"=> UPDATE COMPLETE (update)"*"- degraded, see Next"* ]] || false
  # repos, not the 6 raw warnings
  grep -qE '^  mise .*401.*3 repos not refreshed' <<<"$output"
  [[ "$output" == *"Next"*"renew the PAT in fnox"* ]] || false
  # a degradation is not a failure: no Failed section, and the phase stays Applied
  [[ "$output" != *"Failed"* ]] || false
  [[ "$output" != *"Advisories"*"mise"* ]] || false
}

@test "up does not attribute a GitHub 401 to a later clean phase" {
  write_stub nfu <<'EOF'
#!/usr/bin/env bash
echo "nfu $*" >>"$TEST_LOG"
echo "updated" >>"$HOME/.config/nix/flake.lock"
echo 'mise WARN  Remote versions cannot be fetched for cli/cli: HTTP status client error (401 Unauthorized) for url (https://api.github.com/repos/cli/cli/tags?per_page=100)' >&2
exit 0
EOF
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qE '^  flake update .*401.*1 repo not refreshed' <<<"$output"
  ! grep -qE '^  rebuild .*not refreshed' <<<"$output"
  ! grep -qE '^  mise .*not refreshed' <<<"$output"
}

@test "up detects a degradation on the --verbose streamed path" {
  _mise_github_401_fixture
  run_zsh_function "$UP" --no-audit --verbose
  [ "$status" -eq 0 ]
  [[ "$output" == *"401 Unauthorized"* ]] || false
  grep -qE '^  mise .*401.*3 repos not refreshed' <<<"$output"
  [[ "$output" == *"- degraded, see Next"* ]] || false
}

@test "up keeps Homebrew package counts alongside a degradation" {
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
case "${1:-}" in
  outdated)
    if [ -f "$HOME/.brew-upgrade-ran" ]; then
      echo '{"formulae":[],"casks":[]}'
    else
      echo '{"formulae":[],"casks":[{"name":"chatgpt"}]}'
    fi ;;
  upgrade)
    : >"$HOME/.brew-upgrade-ran"
    echo 'mise WARN  Remote versions cannot be fetched for cli/cli: HTTP status client error (401 Unauthorized) for url (https://api.github.com/repos/cli/cli/tags?per_page=100)' >&2
    ;;
esac
exit 0
EOF
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qE '^  brew .*1 no longer outdated.*401.*1 repo not refreshed' <<<"$output"
}

@test "up appends the summary to the log and still ends stdout with Log" {
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qF '] summary' "$XDG_CACHE_HOME"/up/*.log
  grep -qF 'UPDATE COMPLETE' "$XDG_CACHE_HOME"/up/*.log
  grep -qF 'Applied' "$XDG_CACHE_HOME"/up/*.log
  [ "${lines[-2]}" = "Log" ]
}

# A FLAG is advice to act on a pin by hand; pin-audit did its job, so the count
# enriches the advisory row and nothing more.
@test "up counts pin-audit FLAGs on the pins advisory without degrading" {
  write_stub pin-audit <<'EOF2'
#!/usr/bin/env bash
echo "pin-audit $*" >>"$TEST_LOG"
echo 'pin-audit: OK   sandbox-runtime 0.0.62 - keep the exact pin'
echo 'pin-audit: FLAG aube pinned 1, 2.2.17 available'
echo 'pin-audit: FLAG npm:@playwright/cli pinned 0.1.18, 0.1.21 available'
exit 0
EOF2
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qE '^  pins .*2 flagged' <<<"$output"
  [[ "$output" != *"degraded"* ]] || false
  [[ "$output" != *"Next"* ]] || false
}

@test "up inspects desktop after Homebrew and activation without changing success" {
  export BB_INSPECT_EXIT=1
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  [ "$(grep -c '^bb-patch inspect --app /Applications/bb.app --require-set session-options-plus-activity --json$' "$TEST_LOG")" -eq 2 ]
  local brew_line inspect_line rebuild_line last_inspect
  brew_line=$(grep -n '^brew upgrade ' "$TEST_LOG" | head -1 | cut -d: -f1)
  inspect_line=$(grep -n '^bb-patch ' "$TEST_LOG" | head -1 | cut -d: -f1)
  rebuild_line=$(grep -n '^drs ' "$TEST_LOG" | head -1 | cut -d: -f1)
  last_inspect=$(grep -n '^bb-patch ' "$TEST_LOG" | tail -1 | cut -d: -f1)
  [ "$brew_line" -lt "$inspect_line" ]
  [ "$inspect_line" -lt "$rebuild_line" ]
  [ "$rebuild_line" -lt "$last_inspect" ]
  [[ "$output" == *'missingPatches'* ]]
  ! grep -qE '^bb-patch (apply|prepare|restore)|^bb .*reload|^bb .*restart|^bb .*update' "$TEST_LOG"
}

@test "up inspects after failed and partial Homebrew without masking failure" {
  export BREW_FAIL=1 BB_INSPECT_EXIT=2
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 1 ]
  [ "$(grep -c '^bb-patch inspect ' "$TEST_LOG")" -eq 2 ]
  [[ "$output" == *'BB patch requirement unverified or missing'* ]]
}

@test "up frozen activation failure still inspects desktop" {
  export DRS_FAIL=1 BB_INSPECT_EXIT=2
  run zsh --no-rcs "$UP" --frozen --no-audit
  [ "$status" -eq 1 ]
  [ "$(grep -c '^bb-patch inspect ' "$TEST_LOG")" -eq 1 ]
  ! grep -q '^brew upgrade ' "$TEST_LOG"
}

@test "up earlier required failure cannot suppress desktop advisory" {
  export NFU_FAIL=1
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -q '^bb-patch inspect ' "$TEST_LOG"
}

@test "up inspects after partial Homebrew replacement and preserves partial status" {
  export BREW_PARTIAL=1 BB_INSPECT_EXIT=1
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 1 ]
  [ "$(grep -c '^bb-patch inspect ' "$TEST_LOG")" -eq 2 ]
  [[ "$output" == *'brew'*'1 no longer outdated; remaining after upgrade: formula/podman'* ]]
  ! grep -qE '^bb-patch (apply|prepare|restore)|^bb .*reload|^bb .*restart|^bb .*update' "$TEST_LOG"
}

@test "up reports unavailable patch inspection without changing required success" {
  rm "$TEST_BIN/bb-patch"
  run zsh --no-rcs "$UP" --no-audit
  [ "$status" -eq 0 ]
  [[ "$output" == *'BB patch inspection unavailable'* ]]
  [[ "$output" == *'BB after activation'*'inspect exit 2'* ]]
}

@test "up refuses low space before resolving or installing tools" {
  UP_TEST_SPACE=1048576 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  [[ "$output" == *"disk reserve"* ]]
  ! grep -qF 'mise lock --global --bump' "$TEST_LOG"
  ! grep -qF 'mise install --locked' "$TEST_LOG"
  ! grep -q '^brew update' "$TEST_LOG"
}

@test "up refuses an unreadable free-space measurement" {
  DF_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  ! grep -qF 'mise install --locked' "$TEST_LOG"
}

_space_brew_fixture() {
  write_stub brew <<'EOF'
#!/usr/bin/env bash
echo "brew $*" >>"$TEST_LOG"
case "$1" in
  outdated)
    if [ -f "$HOME/first-done" ]; then
      echo '{"formulae":[],"casks":[{"name":"second"}]}'
    else
      echo '{"formulae":[],"casks":[{"name":"first"},{"name":"second"}]}'
    fi ;;
  upgrade)
    if [ "$*" = 'upgrade --cask --no-ask first' ]; then
      touch "$HOME/first-done" "$HOME/space-low"
      exit "${FIRST_FAIL:-0}"
    fi ;;
  cleanup)
    [ -n "${CLEANUP_FAIL:-}" ] && exit 1
    [ -n "${CLEANUP_RESTORES_SPACE:-}" ] && mv "$HOME/space-low" "$HOME/space-reclaimed"
    exit 0 ;;
esac
EOF
}

@test "up reclaims completed cask downloads before starting the next cask" {
  _space_brew_fixture
  CLEANUP_RESTORES_SPACE=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 0 ]
  grep -qFx 'brew cleanup --prune=all first' "$TEST_LOG"
  grep -qFx 'brew upgrade --cask --no-ask second' "$TEST_LOG"
  ! grep -qFx 'brew upgrade --no-ask' "$TEST_LOG"
}

@test "up stops between casks when cleanup cannot restore the reserve" {
  _space_brew_fixture
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx 'brew cleanup --prune=all first' "$TEST_LOG"
  ! grep -qFx 'brew upgrade --cask --no-ask second' "$TEST_LOG"
  ! grep -q '^nfu' "$TEST_LOG"
  [[ "$output" == *"1 no longer outdated"*"disk reserve"* ]]
}

@test "up preserves failed cask downloads and stops before the next cask" {
  _space_brew_fixture
  FIRST_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  ! grep -q '^brew cleanup' "$TEST_LOG"
  ! grep -qFx 'brew upgrade --cask --no-ask second' "$TEST_LOG"
}

@test "up checks space again before installing a newly resolved lock" {
  write_stub mise <<'STUB'
#!/usr/bin/env bash
echo "mise $*" >>"$TEST_LOG"
[ "$*" = 'lock --global --bump' ] && touch "$HOME/space-low"
exit 0
STUB
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx 'mise lock --global --bump' "$TEST_LOG"
  ! grep -qFx 'mise install --locked' "$TEST_LOG"
}

@test "up checks space again before rebuilding updated Nix inputs" {
  write_stub nfu <<'STUB'
#!/usr/bin/env bash
echo nfu >>"$TEST_LOG"
touch "$HOME/space-low"
echo updated >>"$HOME/.config/nix/flake.lock"
STUB
  run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx nfu "$TEST_LOG"
  ! grep -qFx drs "$TEST_LOG"
  ! grep -qF 'dotfiles commit -m chore(nix)' "$TEST_LOG"
}

@test "up stops without cleanup when disk measurement fails after a cask" {
  _space_brew_fixture
  DF_FAIL_AFTER_CASK=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  ! grep -q '^brew cleanup' "$TEST_LOG"
  ! grep -qFx 'brew upgrade --cask --no-ask second' "$TEST_LOG"
  [[ "$output" == *"disk measurement unavailable"* ]]
}

@test "up stops before another cask when native cleanup fails" {
  _space_brew_fixture
  CLEANUP_FAIL=1 run_zsh_function "$UP" --no-audit
  [ "$status" -eq 1 ]
  grep -qFx 'brew cleanup --prune=all first' "$TEST_LOG"
  ! grep -qFx 'brew upgrade --cask --no-ask second' "$TEST_LOG"
}
