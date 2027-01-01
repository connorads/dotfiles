#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

load test_helper

DOTFILES="$FUNCTIONS_DIR/git/dotfiles"

dfgit() {
  git --git-dir="$HOME/git/dotfiles" --work-tree="$HOME" "$@"
}

setup() {
  setup_test_home

  mkdir -p "$HOME/git" "$HOME/.claude" "$HOME/.pi/agent"
  git init --quiet --separate-git-dir="$HOME/git/dotfiles" "$HOME"
  dfgit config user.email "tester@users.noreply.github.com"
  dfgit config user.name "Dotfiles Test"
  dfgit config filter.claude-settings.clean "$FUNCTIONS_DIR/claude-settings-clean"
  dfgit config filter.claude-settings.smudge cat
  dfgit config filter.claude-settings.required true
  dfgit config filter.pi-agent-settings.clean "$FUNCTIONS_DIR/pi-agent-settings-clean"
  dfgit config filter.pi-agent-settings.smudge cat
  dfgit config filter.pi-agent-settings.required true

  printf '.claude/settings.json filter=claude-settings\n.pi/agent/settings.json filter=pi-agent-settings\n' >"$HOME/.gitattributes"
  cat >"$HOME/.claude/settings.json" <<'EOF'
{
  "permissions": {
    "allow": ["Bash(git status:*)"]
  }
}
EOF
  cat >"$HOME/.pi/agent/settings.json" <<'EOF'
{
  "defaultProvider": "openai-codex",
  "defaultModel": "gpt-5.5",
  "defaultThinkingLevel": "high",
  "theme": "dark"
}
EOF

  dfgit add .gitattributes .claude/settings.json .pi/agent/settings.json
  dfgit commit -qm init
}

# Opens the gate for a queue test that failed early, so its hooks exit.
teardown() {
  touch "$HOME/gate"
}

@test "status batches clean-only churn across all controlled settings" {
  jq '.model = "opus"' "$HOME/.claude/settings.json" >"$HOME/.claude/settings.tmp"
  mv "$HOME/.claude/settings.tmp" "$HOME/.claude/settings.json"
  jq '.defaultModel = "claude-opus-4-8" | .lastChangelogVersion = "1.5.2"' "$HOME/.pi/agent/settings.json" >"$HOME/.pi/agent/settings.tmp"
  mv "$HOME/.pi/agent/settings.tmp" "$HOME/.pi/agent/settings.json"

  run "$DOTFILES" status --short -- .claude/settings.json .pi/agent/settings.json

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
}

@test "status preserves a real edit while hiding another file's clean-only churn" {
  jq '.model = "opus"' "$HOME/.claude/settings.json" >"$HOME/.claude/settings.tmp"
  mv "$HOME/.claude/settings.tmp" "$HOME/.claude/settings.json"
  jq '.theme = "light"' "$HOME/.pi/agent/settings.json" >"$HOME/.pi/agent/settings.tmp"
  mv "$HOME/.pi/agent/settings.tmp" "$HOME/.pi/agent/settings.json"

  run "$DOTFILES" status --short -- .claude/settings.json .pi/agent/settings.json

  [ "$status" -eq 0 ]
  [ "$output" = " M .pi/agent/settings.json" ]
  dfgit diff --cached --quiet -- .claude/settings.json .pi/agent/settings.json
}

@test "status leaves missing and untracked controlled paths untouched" {
  dfgit rm -q --cached .claude/settings.json
  rm "$HOME/.claude/settings.json"
  cat >"$HOME/.claude/settings.json" <<'EOF'
{"model":"local-only"}
EOF
  rm "$HOME/.pi/agent/settings.json"

  run "$DOTFILES" status --short -- .claude/settings.json .pi/agent/settings.json

  [ "$status" -eq 0 ]
  [[ "$output" == *"D  .claude/settings.json"* ]]
  [[ "$output" == *" D .pi/agent/settings.json"* ]]
  [[ "$output" == *"?? .claude/settings.json"* ]]
}

@test "status hides pi model picker churn and missing final newline" {
  printf '%s' '{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-opus-4-8",
  "defaultThinkingLevel": "xhigh",
  "theme": "dark"
}' >"$HOME/.pi/agent/settings.json"

  run "$DOTFILES" status --short .pi/agent/settings.json

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .pi/agent/settings.json
}

@test "status leaves real pi settings edits unstaged" {
  cat >"$HOME/.pi/agent/settings.json" <<'EOF'
{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-opus-4-8",
  "defaultThinkingLevel": "xhigh",
  "theme": "light"
}
EOF

  run "$DOTFILES" status --short .pi/agent/settings.json

  [ "$status" -eq 0 ]
  [ "$output" = " M .pi/agent/settings.json" ]
  dfgit diff --cached --quiet -- .pi/agent/settings.json

  run dfgit diff -- .pi/agent/settings.json
  [[ "$output" == *'"theme": "light"'* ]]
}

@test "status preserves staged edits while hiding stripped worktree noise" {
  jq '.theme = "light"' "$HOME/.pi/agent/settings.json" >"$HOME/.pi/agent/settings.tmp"
  mv "$HOME/.pi/agent/settings.tmp" "$HOME/.pi/agent/settings.json"
  dfgit add .pi/agent/settings.json

  jq '.defaultModel = "claude-opus-4-8" | .lastChangelogVersion = "2.0.0"' "$HOME/.pi/agent/settings.json" >"$HOME/.pi/agent/settings.tmp"
  mv "$HOME/.pi/agent/settings.tmp" "$HOME/.pi/agent/settings.json"

  run "$DOTFILES" status --short .pi/agent/settings.json

  [ "$status" -eq 0 ]
  [ "$output" = "M  .pi/agent/settings.json" ]
  dfgit diff --quiet -- .pi/agent/settings.json

  run dfgit diff --cached -- .pi/agent/settings.json
  [[ "$output" == *'"theme": "light"'* ]]
}

# wait_for FILE PATTERN - poll until FILE holds PATTERN, failing after ~10s.
wait_for() {
  local i
  for ((i = 0; i < 200; i++)); do
    grep -q -- "$2" "$1" 2>/dev/null && return 0
    sleep 0.05
  done
  echo "never saw '$2' in $1" >&2
  return 1
}

@test "overlapping commits queue instead of running their hooks together" {
  mkdir -p "$HOME/hooks"
  cat >"$HOME/hooks/pre-commit" <<'EOF'
#!/bin/sh
echo start >>"$HOME/hook.log"
while [ -d "$HOME" ] && [ ! -f "$HOME/gate" ]; do sleep 0.05; done
echo end >>"$HOME/hook.log"
EOF
  chmod +x "$HOME/hooks/pre-commit"
  dfgit config core.hooksPath "$HOME/hooks"

  "$DOTFILES" commit --allow-empty -qm first 3>&- &
  local first=$!
  wait_for "$HOME/hook.log" start
  "$DOTFILES" commit --allow-empty -qm second 2>"$HOME/second.err" 3>&- &
  local second=$!
  wait_for "$HOME/second.err" "waiting for another dotfiles commit"
  [ "$(cat "$HOME/hook.log")" = "start" ]

  touch "$HOME/gate"
  wait "$first"
  wait "$second"
  [ "$(tr '\n' ' ' <"$HOME/hook.log")" = "start end start end " ]
  [ "$(dfgit log --format=%s -2 | tr '\n' ' ')" = "second first " ]
}

@test "a queued commit keeps stdin, quoting and git's exit status" {
  printf 'subject with  spaces\n\nbody\n' | "$DOTFILES" commit --allow-empty -qF -
  [ "$(dfgit log -1 --format=%B)" = $'subject with  spaces\n\nbody' ]

  run "$DOTFILES" commit -m "nothing staged"
  [ "$status" -eq 1 ]
}
