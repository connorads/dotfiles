from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
QUEUE_SCRIPT = SKILL_DIR / "scripts" / "queue.py"


def run_queue(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(QUEUE_SCRIPT), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def make_skill(
    root: Path,
    name: str,
    body: str = "# Demo\n",
    *,
    with_script: bool = False,
    with_ref: bool = False,
) -> Path:
    skill_dir = root / name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {name}\ndescription: Demo skill.\n---\n\n{body}\n",
        encoding="utf-8",
    )
    if with_script:
        (skill_dir / "scripts").mkdir(exist_ok=True)
        (skill_dir / "scripts" / "run.sh").write_text("#!/usr/bin/env bash\n", encoding="utf-8")
    if with_ref:
        (skill_dir / "references").mkdir(exist_ok=True)
        (skill_dir / "references" / "guide.md").write_text("# Guide\n", encoding="utf-8")
    return skill_dir


def write_mise_lock(path: Path, tools: dict[str, str]) -> None:
    lines: list[str] = []
    for tool, version in tools.items():
        lines.append(f"[[tools.{tool}]]")
        lines.append(f'version = "{version}"')
        lines.append("")
    path.write_text("\n".join(lines), encoding="utf-8")


def test_discovers_skills_and_ranks_fast_before_slow(tmp_path: Path) -> None:
    pub = tmp_path / "public"
    make_skill(pub, "slow-prose", "Plain guidance without tools.")
    make_skill(pub, "fast-tool", "Run ruff check and ast-grep.", with_script=True)
    make_skill(pub, "mid-ref", "Some guidance.", with_ref=True)
    (pub / ".hidden").mkdir()
    (pub / ".hidden" / "SKILL.md").write_text("ignored", encoding="utf-8")

    mise_lock = tmp_path / "mise.lock"
    write_mise_lock(mise_lock, {"ruff": "0.17.7", "ast-grep": "0.40.0"})
    state = tmp_path / "ledger.json"

    proc = run_queue(
        "next",
        "--limit",
        "5",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-02T00:00:00Z",
        "--json",
    )
    assert proc.returncode == 0, proc.stderr
    data = json.loads(proc.stdout)
    keys = [item["key"] for item in data["due"]]
    assert keys == ["public/fast-tool", "public/mid-ref", "public/slow-prose"]
    assert data["due"][0]["baseCadenceDays"] == 45
    assert data["due"][1]["baseCadenceDays"] == 90
    assert data["due"][2]["baseCadenceDays"] == 180
    assert not state.exists(), "read-only next must not create ledger file"


def test_tool_bump_triggers_every_affected_skill_independently(tmp_path: Path) -> None:
    pub = tmp_path / "public"
    make_skill(pub, "alpha-ruff", "Run `ruff check` on Python files.")
    make_skill(pub, "beta-ruff", "Configure `ruff.toml` for strict lints.")
    make_skill(pub, "gamma-other", "Pure methodology.")

    mise_lock = tmp_path / "mise.lock"
    write_mise_lock(mise_lock, {"ruff": "0.17.6"})
    state = tmp_path / "ledger.json"

    rec = run_queue(
        "record",
        "public/alpha-ruff",
        "public/beta-ruff",
        "public/gamma-other",
        "--outcome",
        "auto_fixed",
        "--summary",
        "initial audit",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-01T00:00:00Z",
    )
    assert rec.returncode == 0, rec.stderr

    # Nothing is due one day later with unchanged tools.
    idle = run_queue(
        "next",
        "--only-due",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-02T00:00:00Z",
        "--json",
    )
    assert idle.returncode == 0, idle.stderr
    assert json.loads(idle.stdout)["due"] == []

    # Bump ruff: BOTH alpha-ruff and beta-ruff become due immediately.
    write_mise_lock(mise_lock, {"ruff": "0.17.7"})
    bumped = run_queue(
        "next",
        "--limit",
        "5",
        "--only-due",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-02T00:00:00Z",
        "--json",
    )
    assert bumped.returncode == 0, bumped.stderr
    due_items = json.loads(bumped.stdout)["due"]
    assert [item["key"] for item in due_items] == ["public/alpha-ruff", "public/beta-ruff"]
    assert any("tool_bump:ruff" in r for r in due_items[0]["reasons"])

    # Recording alpha-ruff clears alpha-ruff's bump without clearing beta-ruff's bump.
    rec_alpha = run_queue(
        "record",
        "public/alpha-ruff",
        "--outcome",
        "no_change",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-02T01:00:00Z",
    )
    assert rec_alpha.returncode == 0, rec_alpha.stderr

    after = run_queue(
        "next",
        "--limit",
        "5",
        "--only-due",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-02T02:00:00Z",
        "--json",
    )
    assert after.returncode == 0, after.stderr
    assert [item["key"] for item in json.loads(after.stdout)["due"]] == ["public/beta-ruff"]


def test_dream_friction_prioritises_matching_skill(tmp_path: Path) -> None:
    pub = tmp_path / "public"
    make_skill(pub, "test-coverage", "Coverage thresholds.")
    make_skill(pub, "architecture", "Ports and adapters.")

    state = tmp_path / "ledger.json"
    mise_lock = tmp_path / "mise.lock"
    write_mise_lock(mise_lock, {})
    run_queue(
        "record",
        "public/test-coverage",
        "public/architecture",
        "--outcome",
        "no_change",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-01T00:00:00Z",
    )

    dream = tmp_path / "dream.json"
    dream.write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "observations": [
                    {
                        "id": "obs-1",
                        "mechanism": "Coverage example failure handling",
                        "scope": "Fix the test-coverage example so missing reports fail.",
                        "status": "watching",
                        "evidence": [{"timestamp": "2027-01-02T00:00:00Z"}],
                    },
                    {
                        "id": "obs-prose",
                        "mechanism": "Plain English mention",
                        "scope": "Agents present architecture options with too much jargon.",
                        "status": "watching",
                        "evidence": [{"timestamp": "2027-01-02T01:00:00Z"}],
                    },
                    {
                        "id": "obs-old",
                        "mechanism": "Old applied note",
                        "scope": "skills/architecture tweak already applied",
                        "status": "applied",
                        "evidence": [{"timestamp": "2026-12-01T00:00:00Z"}],
                    },
                ],
            }
        ),
        encoding="utf-8",
    )

    proc = run_queue(
        "next",
        "--only-due",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--dream-ledger",
        str(dream),
        "--now",
        "2027-01-02T05:00:00Z",
        "--json",
    )
    assert proc.returncode == 0, proc.stderr
    due = json.loads(proc.stdout)["due"]
    assert [item["key"] for item in due] == ["public/test-coverage"]
    assert any("dream_friction:obs-1" in r for r in due[0]["reasons"])


def test_three_no_change_runs_double_cadence_and_fix_resets(tmp_path: Path) -> None:
    pub = tmp_path / "public"
    make_skill(pub, "fast-skill", "Uses ruff.", with_script=True)
    state = tmp_path / "ledger.json"
    mise_lock = tmp_path / "mise.lock"
    write_mise_lock(mise_lock, {"ruff": "0.17.7"})

    for day in ("2027-01-01", "2027-02-20", "2027-04-10"):
        proc = run_queue(
            "record",
            "public/fast-skill",
            "--outcome",
            "no_change",
            "--root",
            f"public={pub}",
            "--state",
            str(state),
            "--mise-lock",
            str(mise_lock),
            "--now",
            f"{day}T00:00:00Z",
        )
        assert proc.returncode == 0, proc.stderr

    ledger = json.loads(state.read_text(encoding="utf-8"))
    entry = ledger["skills"]["public/fast-skill"]
    assert entry["consecutiveNoChange"] == 3
    assert entry["effectiveCadenceDays"] == 90

    # An auto_fixed run resets consecutiveNoChange and effectiveCadenceDays.
    proc = run_queue(
        "record",
        "public/fast-skill",
        "--outcome",
        "auto_fixed",
        "--summary",
        "updated flag",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-07-15T00:00:00Z",
    )
    assert proc.returncode == 0, proc.stderr
    ledger = json.loads(state.read_text(encoding="utf-8"))
    entry = ledger["skills"]["public/fast-skill"]
    assert entry["consecutiveNoChange"] == 0
    assert entry["effectiveCadenceDays"] == 45


def test_stopword_tools_do_not_cause_false_tool_bumps(tmp_path: Path) -> None:
    pub = tmp_path / "public"
    make_skill(pub, "prose-only", "Just keep age in mind when you act on delta.")
    mise_lock = tmp_path / "mise.lock"
    write_mise_lock(mise_lock, {"age": "1.3.0", "just": "1.0.0", "act": "0.2.0", "delta": "0.18.0"})
    state = tmp_path / "ledger.json"

    run_queue(
        "record",
        "public/prose-only",
        "--outcome",
        "no_change",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-01T00:00:00Z",
    )

    write_mise_lock(mise_lock, {"age": "1.4.0", "just": "1.1.0", "act": "0.3.0", "delta": "0.19.0"})
    proc = run_queue(
        "next",
        "--only-due",
        "--root",
        f"public={pub}",
        "--state",
        str(state),
        "--mise-lock",
        str(mise_lock),
        "--now",
        "2027-01-02T00:00:00Z",
        "--json",
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout)["due"] == []
