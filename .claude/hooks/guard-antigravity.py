"""Antigravity CLI PreToolUse hook denying destructive commands and secret paths.

Reuses _destructive and _secretpaths (the shared guards behind Claude Code's
and Codex's hooks) for Antigravity's camelCase PreToolUse JSON contract:
  stdin:  {"toolCall": {"name": "...", "args": {...}}, ...}
  stdout: {"decision": "allow"} or {"decision": "deny", "reason": "..."}

Tests: uv run --with pytest pytest ~/.claude/hooks/test_guard_antigravity.py -v
"""

from __future__ import annotations

import json
import shlex
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import _destructive
import _secretpaths

FILE_TOOLS = frozenset({"read_file", "write_file", "edit_file"})


def evaluate(input_data: dict[str, object]) -> dict[str, str]:
    tool_call = input_data.get("toolCall")
    if not isinstance(tool_call, dict):
        return {"decision": "allow"}

    name = tool_call.get("name")
    args = tool_call.get("args")
    if not isinstance(name, str) or not isinstance(args, dict):
        return {"decision": "allow"}

    if name == "run_command":
        command = args.get("CommandLine")
        if not isinstance(command, str) or not command:
            return {"decision": "allow"}
        reason = _destructive.destructive_reason(command)
        if reason:
            return {"decision": "deny", "reason": f"This command {reason}"}
        secret_reason = _secretpaths.secret_access_reason(command)
        if secret_reason:
            return {
                "decision": "deny",
                "reason": (
                    f"This command {secret_reason} (srt denyRead twin; see "
                    "~/.config/srt/AGENTS.md two-layer model). If access is "
                    f"genuinely intended, re-run with a `{_secretpaths.BYPASS_VAR}=1` "
                    "prefix to bypass."
                ),
            }
        return {"decision": "allow"}

    if name in FILE_TOOLS:
        path = args.get("Path")
        if not isinstance(path, str) or not path:
            return {"decision": "allow"}
        secret_reason = _secretpaths.secret_access_reason(f"cat {shlex.quote(path)}")
        if secret_reason:
            return {
                "decision": "deny",
                "reason": (
                    f"This tool call {secret_reason} (srt denyRead twin; see "
                    "~/.config/srt/AGENTS.md two-layer model)."
                ),
            }
        return {"decision": "allow"}

    return {"decision": "allow"}


def main() -> int:
    try:
        input_data = json.load(sys.stdin)
    except json.JSONDecodeError:
        json.dump({"decision": "allow"}, sys.stdout)
        return 0

    result = evaluate(input_data) if isinstance(input_data, dict) else {"decision": "allow"}
    json.dump(result, sys.stdout)
    return 0


if __name__ == "__main__":
    sys.exit(main())
