#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

WRAPPER="$FUNCTIONS_DIR/agents/bb-claude-code"

link_real() {
  local name=$1 real
  real="$(command -v "$name" 2>/dev/null)" || return 0
  ln -sf "$real" "$TEST_BIN/$name"
}

write_fake_claude() {
  cat >"$TEST_BIN/claude" <<'EOF'
#!/bin/sh
printf -- '%s\n' "$@"
EOF
  chmod +x "$TEST_BIN/claude"
}

setup() {
  setup_test_home
  link_real jq
  write_fake_claude
}

@test "appends --settings override when no --settings flag is passed" {
  run "$WRAPPER" -p --output-format stream-json

  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "-p" ]
  [ "${lines[1]}" = "--output-format" ]
  [ "${lines[2]}" = "stream-json" ]
  [ "${lines[3]}" = "--settings" ]
  run jq -r '[.syncClaudeAiSkills, .syncClaudeAiPlugins] | @tsv' <<<"${lines[4]}"
  [ "$output" = $'false\tfalse' ]
}

@test "merges override into existing --settings JSON while preserving BB keys" {
  run "$WRAPPER" -p --settings '{"autoMemoryEnabled":false,"syncClaudeAiSkills":true,"sandbox":{"enabled":true}}' --verbose

  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "-p" ]
  [ "${lines[1]}" = "--settings" ]
  [ "${lines[3]}" = "--verbose" ]
  run jq -r '[.autoMemoryEnabled, .syncClaudeAiSkills, .syncClaudeAiPlugins, .sandbox.enabled] | @tsv' <<<"${lines[2]}"
  [ "$output" = $'false\tfalse\tfalse\ttrue' ]
}

@test "merges override into --settings=JSON form" {
  run "$WRAPPER" --settings='{"autoMemoryEnabled":false}' -p

  [ "$status" -eq 0 ]
  [[ "${lines[0]}" == --settings=* ]]
  [ "${lines[1]}" = "-p" ]
  local json="${lines[0]#--settings=}"
  run jq -r '[.autoMemoryEnabled, .syncClaudeAiSkills, .syncClaudeAiPlugins] | @tsv' <<<"$json"
  [ "$output" = $'false\tfalse\tfalse' ]
}

@test "merges override when --settings points to a JSON file" {
  local settings_file="$TEST_HOME/bb-settings.json"
  printf '{"autoMemoryEnabled":false}\n' >"$settings_file"

  run "$WRAPPER" --settings "$settings_file"

  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "--settings" ]
  run jq -r '[.autoMemoryEnabled, .syncClaudeAiSkills, .syncClaudeAiPlugins] | @tsv' <<<"${lines[1]}"
  [ "$output" = $'false\tfalse\tfalse' ]
}

@test "inserts --settings before -- end-of-options separator" {
  run "$WRAPPER" -p -- --not-a-flag

  [ "$status" -eq 0 ]
  [ "${lines[0]}" = "-p" ]
  [ "${lines[1]}" = "--settings" ]
  [ "${lines[3]}" = "--" ]
  [ "${lines[4]}" = "--not-a-flag" ]
}

@test "passes version, help and subcommands through without --settings" {
  run "$WRAPPER" --version
  [ "$status" -eq 0 ]
  [ "$output" = "--version" ]

  run "$WRAPPER" auth status --json
  [ "$status" -eq 0 ]
  [ "${#lines[@]}" -eq 3 ]
  [ "${lines[0]}" = "auth" ]
  [ "${lines[1]}" = "status" ]
  [ "${lines[2]}" = "--json" ]
}

@test "does not recurse when claude on PATH symlinks back to wrapper" {
  local alt_bin="$TEST_HOME/alt-bin"
  mkdir -p "$alt_bin"
  mv "$TEST_BIN/claude" "$alt_bin/claude"
  ln -sf "$WRAPPER" "$TEST_BIN/claude"
  export PATH="$TEST_BIN:$alt_bin:$PATH"

  run "$WRAPPER" --version

  [ "$status" -eq 0 ]
  [ "$output" = "--version" ]
}

@test "autoloaded invocation returns without replacing the caller shell" {
  run_zsh_function "$WRAPPER" --version

  [ "$status" -eq 0 ]
  [ "$output" = "--version" ]
}
