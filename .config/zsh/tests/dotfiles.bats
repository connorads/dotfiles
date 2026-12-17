#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

load test_helper

DOTFILES="$FUNCTIONS_DIR/git/dotfiles"

dfgit() {
  git --git-dir="$HOME/git/dotfiles" --work-tree="$HOME" "$@"
}

setup() {
  setup_test_home

  mkdir -p "$HOME/git" "$HOME/.codex" "$HOME/.claude" "$HOME/.pi/agent"
  git init --quiet --separate-git-dir="$HOME/git/dotfiles" "$HOME"
  dfgit config user.email "tester@users.noreply.github.com"
  dfgit config user.name "Dotfiles Test"
  dfgit config filter.codex-config.clean "$FUNCTIONS_DIR/codex-config-clean"
  dfgit config filter.codex-config.smudge cat
  dfgit config filter.codex-config.required true
  dfgit config filter.claude-settings.clean "$FUNCTIONS_DIR/claude-settings-clean"
  dfgit config filter.claude-settings.smudge cat
  dfgit config filter.claude-settings.required true
  dfgit config filter.pi-agent-settings.clean "$FUNCTIONS_DIR/pi-agent-settings-clean"
  dfgit config filter.pi-agent-settings.smudge cat
  dfgit config filter.pi-agent-settings.required true

  printf '.codex/config.toml filter=codex-config\n.claude/settings.json filter=claude-settings\n.pi/agent/settings.json filter=pi-agent-settings\n' >"$HOME/.gitattributes"
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"
EOF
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

  dfgit add .gitattributes .codex/config.toml .claude/settings.json .pi/agent/settings.json
  dfgit commit -qm init
}

@test "status batches clean-only churn across all controlled settings" {
  sed 's/model = "gpt-5.5"/model = "gpt-5.4"/' "$HOME/.codex/config.toml" >"$HOME/.codex/config.tmp"
  mv "$HOME/.codex/config.tmp" "$HOME/.codex/config.toml"
  jq '.model = "opus"' "$HOME/.claude/settings.json" >"$HOME/.claude/settings.tmp"
  mv "$HOME/.claude/settings.tmp" "$HOME/.claude/settings.json"
  jq '.defaultModel = "claude-opus-4-8" | .lastChangelogVersion = "1.5.2"' "$HOME/.pi/agent/settings.json" >"$HOME/.pi/agent/settings.tmp"
  mv "$HOME/.pi/agent/settings.tmp" "$HOME/.pi/agent/settings.json"

  run "$DOTFILES" status --short -- .codex/config.toml .claude/settings.json .pi/agent/settings.json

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

@test "status hides stripped codex blocks without staging" {
  cat >>"$HOME/.codex/config.toml" <<'EOF'

[projects."/Users/connorads"]
trust_level = "trusted"
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .codex/config.toml
}

@test "status leaves real codex config edits unstaged" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 12000

[projects."/Users/connorads"]
trust_level = "trusted"
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = " M .codex/config.toml" ]
  dfgit diff --cached --quiet -- .codex/config.toml

  run dfgit diff -- .codex/config.toml
  [[ "$output" == *'tool_output_token_limit = 12000'* ]]
}

@test "status hides codex model picker churn" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.4"
model_reasoning_effort = "xhigh"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "xhigh"

[projects."/Users/connorads"]
trust_level = "trusted"
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .codex/config.toml
}

@test "status hides codex desktop and app-injected mcp churn" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[desktop]
followUpQueueMode = "queue"

[hooks.state]
EOF
  dfgit add .codex/config.toml
  dfgit commit -qm codex-desktop-baseline

  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[desktop]
followUpQueueMode = "queue"
dock-icon-preference = "codex-system"

[hooks.state]

[mcp_servers.computer-use]
command = "./Codex Computer Use.app/Contents/SharedSupport/SkyComputerUseClient.app/Contents/MacOS/SkyComputerUseClient"
args = ["mcp"]
cwd = "."
enabled = false
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .codex/config.toml
}

@test "status hides codex app-injected plugin churn" {
  cat >>"$HOME/.codex/config.toml" <<'EOF'

[plugins."codex-app-tools@openai-bundled"]
enabled = true

[plugins."unified-computer-use@openai-bundled"]
enabled = true
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .codex/config.toml
}

@test "status hides codex notice and accessibility probe churn" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[tui]
status_line = ["current-dir"]

[desktop]
followUpQueueMode = "queue"
EOF
  dfgit add .codex/config.toml
  dfgit commit -qm codex-notice-baseline

  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[notice.model_migrations]
"gpt-5.5" = "gpt-5.6-sol"

[tui]
status_line = ["current-dir"]
screen_reader_detection_done = true

[desktop]
followUpQueueMode = "queue"
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .codex/config.toml
}

@test "status hides codex avatar and shell-env browser wiring churn" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[desktop]
followUpQueueMode = "queue"

[shell_environment_policy.set]
EOF
  dfgit add .codex/config.toml
  dfgit commit -qm codex-shellenv-baseline

  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[desktop]
followUpQueueMode = "queue"
selected-avatar-id = "custom:connor"

[shell_environment_policy.set]
BROWSER_USE_AVAILABLE_BACKENDS = "chrome,iab"
NODE_REPL_TRUSTED_BROWSER_CLIENT_SHA256S = "6d25aa7656feac858f3a3bdaea5bcbab0dbfd426c9de8e6931ce90c399ee8e4f"
NODE_REPL_TRUSTED_CODE_PATHS = "/Users/connorads/.codex"
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "" ]
  dfgit diff --cached --quiet -- .codex/config.toml
}

@test "clean keeps a portable env var under shell_environment_policy.set" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 25000
plan_mode_reasoning_effort = "high"

[shell_environment_policy.set]
BROWSER_USE_AVAILABLE_BACKENDS = "chrome,iab"
MY_PORTABLE_VAR = "keep-me"
NODE_REPL_TRUSTED_CODE_PATHS = "/Users/connorads/.codex"
EOF

  run "$FUNCTIONS_DIR/codex-config-clean" <"$HOME/.codex/config.toml"

  [ "$status" -eq 0 ]
  [[ "$output" == *'MY_PORTABLE_VAR = "keep-me"'* ]]
  [[ "$output" != *'BROWSER_USE_AVAILABLE_BACKENDS'* ]]
  [[ "$output" != *'NODE_REPL_TRUSTED_CODE_PATHS'* ]]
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

@test "status preserves staged codex edits while hiding stripped worktree noise" {
  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.5"
model_reasoning_effort = "medium"
tool_output_token_limit = 12000
EOF
  dfgit add .codex/config.toml

  cat >"$HOME/.codex/config.toml" <<'EOF'
model = "gpt-5.4"
model_reasoning_effort = "xhigh"
tool_output_token_limit = 12000

[projects."/Users/connorads"]
trust_level = "trusted"
EOF

  run "$DOTFILES" status --short .codex/config.toml

  [ "$status" -eq 0 ]
  [ "$output" = "M  .codex/config.toml" ]
  dfgit diff --quiet -- .codex/config.toml

  run dfgit diff --cached -- .codex/config.toml
  [[ "$output" == *'tool_output_token_limit = 12000'* ]]
}
