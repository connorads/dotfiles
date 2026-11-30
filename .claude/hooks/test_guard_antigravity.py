"""Tests for guard-antigravity.py."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

HOOK = Path(__file__).parent / "guard-antigravity.py"


def run_hook(payload: dict[str, object]) -> dict[str, object]:
    proc = subprocess.run(
        [sys.executable, str(HOOK)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def test_denies_recursive_force_rm() -> None:
    res = run_hook(
        {"toolCall": {"name": "run_command", "args": {"CommandLine": "rm -rf /tmp/foo"}}}
    )
    assert res["decision"] == "deny"
    assert "reason" in res


def test_denies_git_force_push() -> None:
    res = run_hook(
        {
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": "git push --force origin main"},
            }
        }
    )
    assert res["decision"] == "deny"


def test_allows_safe_command() -> None:
    res = run_hook({"toolCall": {"name": "run_command", "args": {"CommandLine": "git status -sb"}}})
    assert res == {"decision": "allow"}


def test_denies_shell_secret_path_and_honours_bypass() -> None:
    denied = run_hook(
        {"toolCall": {"name": "run_command", "args": {"CommandLine": "cat ~/.ssh/id_ed25519"}}}
    )
    assert denied["decision"] == "deny"
    assert "SECRETS_OK=1" in str(denied["reason"])

    allowed = run_hook(
        {
            "toolCall": {
                "name": "run_command",
                "args": {"CommandLine": "SECRETS_OK=1 cat ~/.ssh/id_ed25519"},
            }
        }
    )
    assert allowed == {"decision": "allow"}


def test_denies_file_tool_secret_path() -> None:
    denied = run_hook(
        {"toolCall": {"name": "read_file", "args": {"Path": str(Path.home() / ".ssh/id_ed25519")}}}
    )
    assert denied["decision"] == "deny"

    allowed = run_hook(
        {
            "toolCall": {
                "name": "read_file",
                "args": {"Path": str(Path.home() / "git/dream/AGENTS.md")},
            }
        }
    )
    assert allowed == {"decision": "allow"}
