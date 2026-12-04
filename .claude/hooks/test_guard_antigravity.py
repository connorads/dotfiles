"""End-to-end tests for the guard-antigravity.py shim over agent-guard."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

HOOK = Path(__file__).parent / "guard-antigravity.py"


_REPARENT = """
import os, subprocess, sys, time
r, w = os.pipe()
c1 = os.fork()
if c1 == 0:
    os.close(r)
    c1_pid = os.getpid()
    c2 = os.fork()
    if c2 == 0:
        while os.getppid() == c1_pid:
            time.sleep(0.001)
        rc = subprocess.run(sys.argv[1:]).returncode
        os.write(w, str(rc).encode())
        os.close(w)
        os._exit(0)
    os.close(w)
    os._exit(0)
os.close(w)
os.waitpid(c1, 0)
data = os.read(r, 32).decode().strip()
os.close(r)
sys.exit(int(data) if data else 1)
"""


def run_hook(
    payload: dict[str, object],
    env: dict[str, str] | None = None,
    parent: list[str] | None = None,
) -> dict[str, object]:
    """Run the hook reparented to init, so the host's process tree never leaks into ps."""
    hook = [sys.executable, str(HOOK)]
    spawn = "import subprocess, sys; sys.exit(subprocess.run(sys.argv[1:]).returncode)"
    cmd = hook if parent is None else [*parent[:1], "-c", spawn, *hook, *parent[1:]]
    proc = subprocess.run(
        [sys.executable, "-c", _REPARENT, *cmd],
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


def agy(tmp_path: Path) -> str:
    """A Python interpreter named `agy`, so the hook sees an Antigravity ancestor."""
    link = tmp_path / "agy"
    link.symlink_to(sys.executable)
    return str(link)


def test_denies_shell_secret_path_without_interactive_agy() -> None:
    for line in ("cat ~/.ssh/id_ed25519", "SECRETS_OK=1 cat ~/.ssh/id_ed25519"):
        res = run_hook(command(line))
        assert res["decision"] == "deny"
        assert "explicit approval" in str(res["reason"])


def test_interactive_agy_forces_a_prompt(tmp_path: Path) -> None:
    parent = [agy(tmp_path)]
    for line in ("cat ~/.ssh/id_ed25519", "pnpm install --ignore-scripts=false"):
        assert run_hook(command(line), parent=parent)["decision"] == "force_ask"


def test_chained_ask_denies_under_interactive_agy(tmp_path: Path) -> None:
    res = run_hook(command("pwd && cat ~/.ssh/id_ed25519"), parent=[agy(tmp_path)])
    assert res["decision"] == "deny"
    assert "run alone" in str(res["reason"])


def test_agy_skipping_permissions_denies(tmp_path: Path) -> None:
    res = run_hook(
        command("cat ~/.ssh/id_ed25519"), parent=[agy(tmp_path), "--dangerously-skip-permissions"]
    )
    assert res["decision"] == "deny"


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
