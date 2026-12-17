"""Tests for .hk-hooks/pnpm-policy-contract.py."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

_SCRIPT = Path(__file__).with_name("pnpm-policy-contract.py")
_SPEC = importlib.util.spec_from_file_location("pnpm_policy_contract", _SCRIPT)
assert _SPEC is not None
assert _SPEC.loader is not None
_MOD = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = _MOD
_SPEC.loader.exec_module(_MOD)


def test_tracked_config_passes_all_contracts() -> None:
    tracked = Path.home() / ".config" / "pnpm" / "config.yaml"
    assert _MOD.verify_contract(tracked) == []


def test_missing_ignore_scripts_fails_contract(tmp_path: Path) -> None:
    cfg = tmp_path / "config.yaml"
    cfg.write_text("minimumReleaseAge: 5760\n", encoding="utf-8")
    errors = _MOD.verify_contract(cfg)
    assert any("ignoreScripts" in e for e in errors)


def test_zero_release_age_fails_contract(tmp_path: Path) -> None:
    cfg = tmp_path / "config.yaml"
    cfg.write_text("minimumReleaseAge: 0\nignoreScripts: true\n", encoding="utf-8")
    errors = _MOD.verify_contract(cfg)
    assert any("minimumReleaseAge" in e for e in errors)
