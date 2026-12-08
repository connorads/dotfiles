#!/usr/bin/env bats

source "$BATS_TEST_DIRNAME/test_helper.bash"

CF_AS="$FUNCTIONS_DIR/cf-as"

setup() {
  setup_test_home
  write_stub fnox <<'EOF'
#!/usr/bin/env bash
stdin_data=""
if [ ! -t 0 ]; then
  stdin_data="$(cat)"
fi
{
  printf 'ARGS:'
  for arg in "$@"; do
    printf ' [%s]' "$arg"
  done
  printf '\n'
  if [ -n "$stdin_data" ]; then
    printf 'STDIN: %s\n' "$stdin_data"
  fi
} >>"$TEST_LOG"
  if [ "${1:-}" = "profiles" ]; then
    printf '%s\n' "${FNOX_PROFILES_OUT:-Available profiles:
  default (4 secrets)
  sensitive (2 secrets)
  tailnet-read (2 secrets)
  cf-main-read (2 secrets)
  cf-main-write (2 secrets)
  cf-acme-read (2 secrets)}"
    exit 0
  fi
  if [ "${4:-}" = "exec" ] && [ -n "${FNOX_DETECT_OUT:-}" ]; then
    printf '%s\n' "$FNOX_DETECT_OUT"
    exit 0
  fi
  if [ "${4:-}" = "exec" ] && [ -n "${FNOX_DETECT_FAIL:-}" ]; then
    exit 1
  fi
  exit "${FNOX_EXIT:-0}"
EOF
}

@test "cf-as --help prints usage and exits 0" {
  run "$CF_AS" --help
  [ "$status" -eq 0 ]
  [[ "$output" == *"cf-as <profile>"* ]]
  [[ "$output" == *"token-url"* ]]
}

@test "cf-as with no arguments exits 2" {
  run "$CF_AS"
  [ "$status" -eq 2 ]
  [[ "$output" == *"Usage:"* ]]
}

@test "cf-as token-url read builds account-level read-only template URL" {
  run "$CF_AS" token-url read
  [ "$status" -eq 0 ]
  [[ "$output" == "https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys="* ]]
  [[ "$output" == *"%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" == *"%22key%22%3A%22account_logs%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" == *"%22key%22%3A%22dns%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" != *"%22type%22%3A%22edit%22"* ]]
  [[ "$output" == *"&name=Cloudflare%20Local%20Read-Only" ]]
}

@test "cf-as token-url write honours --name and --account" {
  run "$CF_AS" token-url write --name "CI Deploy" --account 0123456789abcdef0123456789abcdef
  [ "$status" -eq 0 ]
  [[ "$output" == "https://dash.cloudflare.com/?to=/0123456789abcdef0123456789abcdef/api-tokens&permissionGroupKeys="* ]]
  [[ "$output" == *"%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22"* ]]
  [[ "$output" == *"%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22"* ]]
  [[ "$output" == *"%22key%22%3A%22d1%22%2C%22type%22%3A%22edit%22"* ]]
  [[ "$output" == *"%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" == *"&name=CI%20Deploy" ]]
}

@test "cf-as token-url ai builds account-level Workers AI and AI Gateway template URL" {
  run "$CF_AS" token-url ai
  [ "$status" -eq 0 ]
  [[ "$output" == "https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys="* ]]
  [[ "$output" == *"%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" == *"%22key%22%3A%22a92d2450e05d4e7bb7d0a64968f83d11%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" == *"%22key%22%3A%22bacc64e0f6c34fc0883a1223f938a104%22%2C%22type%22%3A%22edit%22"* ]]
  [[ "$output" == *"%22key%22%3A%229ac97d58e2634cfcbd4f2481e849f3dd%22%2C%22type%22%3A%22read%22"* ]]
  [[ "$output" == *"%22key%22%3A%22644535f4ed854494a59cb289d634b257%22%2C%22type%22%3A%22run%22"* ]]
  [[ "$output" != *"%22workers_scripts%22"* ]]
  [[ "$output" == *"&name=Cloudflare%20Local%20AI" ]]
}

@test "cf-as token-url accepts ro and deploy aliases and rejects unknown presets" {
  run "$CF_AS" token-url ro
  [ "$status" -eq 0 ]
  [[ "$output" != *"%22type%22%3A%22edit%22"* ]]

  run "$CF_AS" token-url deploy
  [ "$status" -eq 0 ]
  [[ "$output" == *"%22type%22%3A%22edit%22"* ]]

  run "$CF_AS" token-url admin
  [ "$status" -eq 2 ]
}

@test "cf-as list prints only cf-* profiles" {
  run "$CF_AS" list
  [ "$status" -eq 0 ]
  [[ "$output" == *"main-read"* ]]
  [[ "$output" == *"main-write"* ]]
  [[ "$output" == *"acme-read"* ]]
  [[ "$output" != *"default"* ]]
  [[ "$output" != *"sensitive"* ]]
  [[ "$output" != *"tailnet-read"* ]]
}

@test "cf-as list prints setup hint when no cf-* profiles exist" {
  export FNOX_PROFILES_OUT=$'Available profiles:\n  default (4 secrets)'
  run "$CF_AS" list
  [ "$status" -eq 0 ]
  [[ "$output" == *"cf-as setup"* ]]
}

@test "cf-as read profile runs fnox exec with --no-defaults and daemon cache" {
  export FNOX_EXIT=7
  run "$CF_AS" main-read cf workers list --quiet
  [ "$status" -eq 7 ]
  grep -qFx 'ARGS: [-P] [cf-main-read] [--no-defaults] [exec] [--only] [CLOUDFLARE_*] [--] [cf] [workers] [list] [--quiet]' "$TEST_LOG"
}

@test "cf-as accepts cf- prefixed profile names without double-prefixing" {
  run "$CF_AS" cf-acme-ro -- wrangler whoami
  [ "$status" -eq 0 ]
  grep -qFx 'ARGS: [-P] [cf-acme-ro] [--no-defaults] [exec] [--only] [CLOUDFLARE_*] [--] [wrangler] [whoami]' "$TEST_LOG"
}

@test "cf-as write and non-read profiles use the fnox daemon cache" {
  run "$CF_AS" main-write wrangler deploy
  [ "$status" -eq 0 ]
  grep -qFx 'ARGS: [-P] [cf-main-write] [--no-defaults] [exec] [--only] [CLOUDFLARE_*] [--] [wrangler] [deploy]' "$TEST_LOG"

  : >"$TEST_LOG"
  run "$CF_AS" staging wrangler deploy
  [ "$status" -eq 0 ]
  grep -qFx 'ARGS: [-P] [cf-staging] [--no-defaults] [exec] [--only] [CLOUDFLARE_*] [--] [wrangler] [deploy]' "$TEST_LOG"
}

@test "cf-as rejects default profile and missing command" {
  run "$CF_AS" default cf auth whoami
  [ "$status" -eq 2 ]
  [ ! -s "$TEST_LOG" ]

  run "$CF_AS" main-read
  [ "$status" -eq 2 ]
  [ ! -s "$TEST_LOG" ]
}

@test "cf-as setup infers preset, opens token URL, stores account ID, and reencrypts" {
  run "$CF_AS" setup acme-write --account 0123456789abcdef0123456789abcdef
  [ "$status" -eq 0 ]
  [[ "$output" == *"Step 1/2:"*"CLOUDFLARE_API_TOKEN"* ]]
  [[ "$output" == *'cache_ttl = "1m"'*'max_cache_ttl = "2m"'* ]]
  grep -qE '^ARGS: \[-P\] \[cf-acme-write\] \[set\] \[-g\] \[CLOUDFLARE_API_TOKEN\] \[--provider\] \[age\] \[--url\] \[https://dash\.cloudflare\.com/\?to=/0123456789abcdef0123456789abcdef/api-tokens&.*edit.*\] \[--open\]$' "$TEST_LOG"
  grep -qFx 'ARGS: [-P] [cf-acme-write] [set] [-g] [CLOUDFLARE_ACCOUNT_ID] [--provider] [age]' "$TEST_LOG"
  grep -qFx 'STDIN: 0123456789abcdef0123456789abcdef' "$TEST_LOG"
  grep -qFx 'ARGS: [-P] [cf-acme-write] [--no-defaults] [reencrypt] [--provider] [age]' "$TEST_LOG"
}

@test "cf-as setup infers ai preset for -ai profiles" {
  run "$CF_AS" setup acme-ai --account 0123456789abcdef0123456789abcdef
  [ "$status" -eq 0 ]
  [[ "$output" == *"Step 1/2:"*"CLOUDFLARE_API_TOKEN"* ]]
  [[ "$output" != *'cache_ttl = "1m"'* ]]
  grep -qE '^ARGS: \[-P\] \[cf-acme-ai\] \[set\] \[-g\] \[CLOUDFLARE_API_TOKEN\] \[--provider\] \[age\] \[--url\] \[https://dash\.cloudflare\.com/\?to=/0123456789abcdef0123456789abcdef/api-tokens&.*a92d2450e05d4e7bb7d0a64968f83d11.*\] \[--open\]$' "$TEST_LOG"
  grep -qFx 'ARGS: [-P] [cf-acme-ai] [set] [-g] [CLOUDFLARE_ACCOUNT_ID] [--provider] [age]' "$TEST_LOG"
  grep -qFx 'STDIN: 0123456789abcdef0123456789abcdef' "$TEST_LOG"
  grep -qFx 'ARGS: [-P] [cf-acme-ai] [--no-defaults] [reencrypt] [--provider] [age]' "$TEST_LOG"
}

@test "cf-as setup auto-detects account ID when --account is omitted" {
  export FNOX_DETECT_OUT=$'abcdef0123456789abcdef0123456789\037Acme Account'
  run "$CF_AS" setup acme-read
  [ "$status" -eq 0 ]
  [[ "$output" == *"Step 2/2: Detected CLOUDFLARE_ACCOUNT_ID for Acme Account (abcdef0123456789abcdef0123456789)."* ]]
  grep -qFx 'STDIN: abcdef0123456789abcdef0123456789' "$TEST_LOG"
}

@test "cf-as setup prints labelled account ID prompt when auto-detect fails" {
  export FNOX_DETECT_FAIL=1
  run "$CF_AS" setup acme-read
  [ "$status" -eq 0 ]
  [[ "$output" == *"Step 2/2: Paste CLOUDFLARE_ACCOUNT_ID"* ]]
  grep -qFx 'ARGS: [-P] [cf-acme-read] [set] [-g] [CLOUDFLARE_ACCOUNT_ID] [--provider] [age]' "$TEST_LOG"
}

@test "cf-as rotate reuses saved URL via --open and reencrypts" {
  run "$CF_AS" rotate main-write
  [ "$status" -eq 0 ]
  grep -qFx 'ARGS: [-P] [cf-main-write] [set] [-g] [CLOUDFLARE_API_TOKEN] [--provider] [age] [--open]' "$TEST_LOG"
  grep -qFx 'ARGS: [-P] [cf-main-write] [--no-defaults] [reencrypt] [--provider] [age]' "$TEST_LOG"
}

@test "cf-as works when autoloaded in zsh" {
  run zsh --no-rcs -c 'fpath=("$1" $fpath); autoload -Uz cf-as; cf-as main-read cf auth whoami' _ "$FUNCTIONS_DIR"
  [ "$status" -eq 0 ]
  grep -qFx 'ARGS: [-P] [cf-main-read] [--no-defaults] [exec] [--only] [CLOUDFLARE_*] [--] [cf] [auth] [whoami]' "$TEST_LOG"
}
