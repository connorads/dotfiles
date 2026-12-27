#!/usr/bin/env bash
# codex-config-guard: block staging untracked .codex/config.toml (even via
# `add -f`) and block machine-local [projects.*] or [desktop*] tables from
# entering .config/codex/base.toml.
set -euo pipefail

if git diff --cached --name-only | rg -qx '\.codex/config\.toml'; then
	echo "codex-config-guard: .codex/config.toml is untracked local state; edit .config/codex/base.toml instead" >&2
	exit 1
fi

if git ls-files --cached --error-unmatch .config/codex/base.toml >/dev/null 2>&1; then
	if git show :.config/codex/base.toml | rg -q '^\[(projects|desktop)[.\]]'; then
		echo "codex-config-guard: .config/codex/base.toml contains machine-local [projects.*] or [desktop*] state" >&2
		exit 1
	fi
fi
