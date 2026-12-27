"""Tests for codex_config overlay and TOML serialisation."""

from __future__ import annotations

import datetime
import stat
import tomllib
from pathlib import Path

import pytest
from codex_config import apply_config, dump_toml, main, merge_tables

SAMPLE_BASE = """\
model = "gpt-5.5"
model_reasoning_effort = "medium"
plan_mode_reasoning_effort = "high"
model_verbosity = "low"
tool_output_token_limit = 25000
analytics.enabled = false

[sandbox_workspace_write]
network_access = false

[notice]
"hide_rate_limit_model_nudge" = true
"hide_gpt-5.1-codex-max_migration_prompt" = true

[features]
default_mode_request_user_input = false
hooks = true

[[skills.config]]
name = "skill-creator"
enabled = false

[plugins."github@openai-curated"]
enabled = true

[tui]
status_line = ["current-dir", "git-branch"]
"""


def test_bootstrap_creates_missing_target_with_0600(tmp_path: Path) -> None:
    base = tmp_path / "base.toml"
    target = tmp_path / "nested" / "config.toml"
    base.write_text(SAMPLE_BASE, encoding="utf-8")

    changed = apply_config(base, target)

    assert changed is True
    assert target.exists()
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    parsed = tomllib.loads(target.read_text(encoding="utf-8"))
    assert parsed["model"] == "gpt-5.5"
    assert parsed["analytics"]["enabled"] is False
    assert parsed["features"]["default_mode_request_user_input"] is False
    assert parsed["skills"]["config"] == [{"name": "skill-creator", "enabled": False}]


def test_preserves_local_state_and_model_picker_while_overlaying_base(tmp_path: Path) -> None:
    base = tmp_path / "base.toml"
    target = tmp_path / "config.toml"
    base.write_text(SAMPLE_BASE, encoding="utf-8")
    target.write_text(
        """\
model = "gpt-5.6"
model_reasoning_effort = "xhigh"
plan_mode_reasoning_effort = "low"
model_verbosity = "high"
tool_output_token_limit = 99999

[projects."/Users/example/work"]
trust_level = "trusted"

[notice.model_migrations]
"gpt-5.5" = "gpt-5.6"

[tui]
status_line = ["old"]
screen_reader_detection_done = true

[desktop]
migratedFollowUpQueueToSteer = true
conversationDetailMode = "STEPS_COMMANDS"

[desktop.daybreak-enabled]
accountId = "00000000-0000-0000-0000-000000000001"
userId = "user-example123"
enabled = false

[hooks.state."/Users/example/.codex/hooks.json"]
trusted_hash = "abc123"

[plugins."plan@openai-bundled"]
enabled = true
""",
        encoding="utf-8",
    )

    changed = apply_config(base, target)

    assert changed is True
    parsed = tomllib.loads(target.read_text(encoding="utf-8"))
    assert parsed["model"] == "gpt-5.6"
    assert parsed["model_reasoning_effort"] == "xhigh"
    assert parsed["plan_mode_reasoning_effort"] == "low"
    assert parsed["model_verbosity"] == "low"
    assert parsed["tool_output_token_limit"] == 25000
    assert parsed["projects"]["/Users/example/work"]["trust_level"] == "trusted"
    assert parsed["notice"]["model_migrations"]["gpt-5.5"] == "gpt-5.6"
    assert parsed["notice"]["hide_rate_limit_model_nudge"] is True
    assert parsed["tui"]["status_line"] == ["current-dir", "git-branch"]
    assert parsed["tui"]["screen_reader_detection_done"] is True
    assert parsed["desktop"]["conversationDetailMode"] == "STEPS_COMMANDS"
    assert parsed["desktop"]["daybreak-enabled"]["userId"] == "user-example123"
    assert parsed["hooks"]["state"]["/Users/example/.codex/hooks.json"]["trusted_hash"] == "abc123"
    assert parsed["plugins"]["plan@openai-bundled"]["enabled"] is True
    assert parsed["plugins"]["github@openai-curated"]["enabled"] is True


def test_idempotent_noop_does_not_rewrite_target(tmp_path: Path) -> None:
    base = tmp_path / "base.toml"
    target = tmp_path / "config.toml"
    base.write_text(SAMPLE_BASE, encoding="utf-8")
    assert apply_config(base, target) is True
    before = target.stat().st_mtime_ns

    assert apply_config(base, target) is False
    assert target.stat().st_mtime_ns == before


def test_skills_config_merges_by_name_without_duplication(tmp_path: Path) -> None:
    base = tmp_path / "base.toml"
    target = tmp_path / "config.toml"
    base.write_text(SAMPLE_BASE, encoding="utf-8")
    target.write_text(
        """\
[[skills.config]]
name = "local-skill"
enabled = true

[[skills.config]]
name = "skill-creator"
enabled = true
""",
        encoding="utf-8",
    )

    assert apply_config(base, target) is True
    assert apply_config(base, target) is False
    parsed = tomllib.loads(target.read_text(encoding="utf-8"))
    assert parsed["skills"]["config"] == [
        {"name": "local-skill", "enabled": True},
        {"name": "skill-creator", "enabled": False},
    ]


def test_check_mode_reports_drift_without_modifying_file(tmp_path: Path) -> None:
    base = tmp_path / "base.toml"
    target = tmp_path / "config.toml"
    base.write_text(SAMPLE_BASE, encoding="utf-8")
    target.write_text('model_verbosity = "high"\n', encoding="utf-8")

    assert main(["--base", str(base), "--target", str(target), "--check"]) == 1
    assert target.read_text(encoding="utf-8") == 'model_verbosity = "high"\n'

    assert main(["--base", str(base), "--target", str(target)]) == 0
    assert main(["--base", str(base), "--target", str(target), "--check"]) == 0


def test_missing_base_returns_nonzero(tmp_path: Path) -> None:
    missing = tmp_path / "missing.toml"
    target = tmp_path / "config.toml"
    assert main(["--base", str(missing), "--target", str(target)]) == 1


def test_dump_toml_round_trips_edge_types() -> None:
    sample: dict[str, object] = {
        "flag": True,
        "count": 42,
        "ratio": 1.5,
        "escaped": 'line1\n"quoted"\\path\t\x01',
        "empty_list": [],
        "timestamp": datetime.datetime(2026, 12, 27, 10, 0, tzinfo=datetime.UTC),
        "empty_table": {},
        "nested": {"dotted.key": {"value": [1, 2, {"inline": "ok"}]}},
        "skills": {"config": [{"name": "a", "enabled": False, "meta": {"x": 1}}]},
    }

    rendered = dump_toml(sample)
    assert tomllib.loads(rendered) == sample


def test_merge_tables_does_not_mutate_inputs() -> None:
    existing: dict[str, object] = {"features": {"hooks": False}}
    base: dict[str, object] = {"features": {"hooks": True, "fast_mode": True}}

    merged = merge_tables(existing, base)

    assert existing == {"features": {"hooks": False}}
    assert base == {"features": {"hooks": True, "fast_mode": True}}
    assert merged == {"features": {"hooks": True, "fast_mode": True}}


def test_dump_toml_rejects_unsupported_type() -> None:
    with pytest.raises(TypeError, match="Unsupported TOML value type"):
        dump_toml({"bad": object()})
