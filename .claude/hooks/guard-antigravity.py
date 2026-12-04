"""Antigravity CLI PreToolUse hook: hand the call to agent-guard.

Antigravity's hook config points at this path, so it stays as a stdlib-only
shim. agent-guard owns the policy and Antigravity's camelCase contract:
  stdin:  {"toolCall": {"name": "...", "args": {...}}, ...}
  stdout: {"decision": "allow"} or {"decision": "force_ask"|"deny", "reason": "..."}
Without the launcher the call is denied, so a broken install cannot fail open.

Tests: uv run --with pytest pytest ~/.claude/hooks/test_guard_antigravity.py -v
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path


def main() -> int:
    launcher = Path.home() / ".local/bin/agent-guard"
    try:
        os.execv(launcher, [str(launcher), "antigravity"])
    except OSError as e:
        reason = (
            f"agent-guard is unavailable ({launcher}: {e.strerror}), so this tool call is blocked."
        )
        json.dump({"decision": "deny", "reason": reason}, sys.stdout)
        return 0


if __name__ == "__main__":
    sys.exit(main())
