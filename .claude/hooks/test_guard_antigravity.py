"""End-to-end tests for the guard-antigravity.py shim over agent-guard."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

HOOK = Path(__file__).parent / "guard-antigravity.py"


def run_hook(payload: dict[str, object], env: dict[str, str] | None = None) -> dict[str, object]:
    proc = subprocess.run(
        [sys.executable, str(HOOK)],
        input=json.dumps(payload),
        capture_output=True,
        text=True,
        check=True,
        env=env,
    )
    return json.loads(proc.stdout)


def command(line: str) -> dict[str, object]:
    return {"toolCall": {"name": "run_command", "args": {"CommandLine": line}}}


def test_denies_recursive_force_rm() -> None:
    res = run_hook(command("rm -rf /tmp/foo"))
    assert res["decision"] == "deny"
    assert "reason" in res


def test_denies_git_force_push() -> None:
    assert run_hook(command("git push --force origin main"))["decision"] == "deny"


def test_allows_safe_command() -> None:
    assert run_hook(command("git status -sb")) == {"decision": "allow"}


def test_denies_shell_secret_path_and_honours_bypass() -> None:
    denied = run_hook(command("cat ~/.ssh/id_ed25519"))
    assert denied["decision"] == "deny"
    assert "SECRETS_OK=1" in str(denied["reason"])
    assert run_hook(command("SECRETS_OK=1 cat ~/.ssh/id_ed25519")) == {"decision": "allow"}


def test_denies_supply_chain_bypass() -> None:
    res = run_hook(command("pnpm install --ignore-scripts=false"))
    assert res["decision"] == "deny"
    assert "explicit approval" in str(res["reason"])


def test_denies_file_tool_secret_path() -> None:
    secret = {
        "toolCall": {"name": "read_file", "args": {"Path": str(Path.home() / ".ssh/id_ed25519")}}
    }
    assert run_hook(secret)["decision"] == "deny"
    plain = {
        "toolCall": {
            "name": "read_file",
            "args": {"Path": str(Path.home() / "git/example/AGENTS.md")},
        }
    }
    assert run_hook(plain) == {"decision": "allow"}


def test_denies_when_launcher_is_missing(tmp_path: Path) -> None:
    env = {**os.environ, "HOME": str(tmp_path)}
    res = run_hook(command("git status -sb"), env=env)
    assert res["decision"] == "deny"
    assert "agent-guard is unavailable" in str(res["reason"])
