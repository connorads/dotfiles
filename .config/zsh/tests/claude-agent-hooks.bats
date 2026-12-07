#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

load test_helper

# Guards the hooks wired into ~/.claude/settings.json: the Bash guard stays
# wired and the srt secret-path denies stay present.
SETTINGS="$HOME/.claude/settings.json"

cmds() { jq -r "$1" "$SETTINGS"; }

setup() {
  command -v jq >/dev/null || skip "jq not installed"
  [ -f "$SETTINGS" ] || skip "no settings.json"
}

@test "settings.json is valid JSON" {
  run jq empty "$SETTINGS"
  [ "$status" -eq 0 ]
}

@test "PreToolUse keeps the agent-guard hook" {
  guards=$(cmds '.hooks.PreToolUse[] | select(.matcher=="Bash|Monitor|WebFetch|WebSearch") | .hooks[].command')
  [ "$guards" = '~/.local/bin/agent-guard claude' ]
}

@test "permissions.deny covers srt secret paths for Read and Edit" {
  # Static twin of the srt denyRead list (~/.config/srt/base.json); the
  # secret-path-parity hk step checks full coverage - this asserts a
  # representative entry so a wholesale removal fails fast in the zsh suite.
  deny=$(cmds '.permissions.deny[]')
  echo "$deny" | grep -qxF 'Read(~/.ssh/**)'
  echo "$deny" | grep -qxF 'Edit(~/.ssh/**)'
  echo "$deny" | grep -qxF 'Read(~/.aws/**)'
  echo "$deny" | grep -qxF 'Edit(~/.zshenv)'
}
