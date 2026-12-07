#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

load test_helper

# Guards the Codex hook wiring: [features] hooks = true is set and
# ~/.codex/hooks.json runs agent-guard on Bash.
HOOKS="$HOME/.codex/hooks.json"
CONFIG="$HOME/.codex/config.toml"

setup() {
  command -v jq >/dev/null || skip "jq not installed"
  [ -f "$HOOKS" ] || skip "no codex hooks.json"
}

@test "[features] hooks = true is set in config.toml" {
  [ -f "$CONFIG" ] || skip "no codex config.toml"
  grep -qE '^hooks = true$' "$CONFIG"
}

# The guard command exactly as Codex runs it, fed one PreToolUse payload.
guard() {
  local cmd
  cmd=$(jq -r '.hooks.PreToolUse[] | select(.matcher=="^Bash$") | .hooks[].command | select(contains("agent-guard"))' "$HOOKS")
  [ -n "$cmd" ] || return 99
  jq -cn --arg c "$1" '{tool_name: "Bash", tool_input: {command: $c}}' | sh -c "$cmd"
}

@test "PreToolUse wires exactly one guard, agent-guard codex, on Bash" {
  run jq -r '.hooks.PreToolUse[] | select(.matcher=="^Bash$") | .hooks[].command' "$HOOKS"
  [ "$output" = '"$HOME/.local/bin/agent-guard" codex' ]
}

@test "the wired guard lets an ordinary command run" {
  run guard 'git status'
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "the wired guard blocks a secret-path read" {
  run guard 'cat ~/.ssh/id_example'
  [ "$status" -eq 2 ]
  [[ "$output" == *"secret path"* ]]
}

@test "the wired guard blocks a PR merge in BB reviewer mode" {
  BB_THREAD_ID=thr_fixture run guard 'gh pr merge 1 --squash'
  [ "$status" -eq 2 ]
}
