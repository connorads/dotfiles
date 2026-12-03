# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest"]
# ///
"""Tests for the private-terms local-blocklist pre-commit guard."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "private_terms", Path(__file__).parent / "private-terms.py"
)
assert _spec
assert _spec.loader
_mod = importlib.util.module_from_spec(_spec)
sys.modules["private_terms"] = _mod
_spec.loader.exec_module(_mod)

SCRIPT = Path(__file__).with_name("private-terms.py")


class TestParseBlocklist:
    def test_ignores_blanks_and_comments_and_tracks_line_numbers(self) -> None:
        text = "\n# heading\n  # indented comment\n\\bzephyr-corp\\b\n\nhelios\\d+\n"
        rules = _mod.parse_blocklist(text)
        assert [r.line_no for r in rules] == [4, 6]
        assert rules[0].pattern.search("Meeting with Zephyr-Corp")
        assert rules[1].pattern.search("project HELIOS42")

    def test_invalid_regex_raises_without_echoing_pattern(self) -> None:
        with pytest.raises(_mod.BlocklistError) as exc_info:
            _mod.parse_blocklist("valid-term\n[unclosed-secret-token\n", source="terms.txt")
        message = str(exc_info.value)
        assert "terms.txt:2:" in message
        assert "unclosed-secret-token" not in message


class TestParseAddedLines:
    def test_extracts_new_file_line_numbers_across_hunks(self) -> None:
        diff = (
            "diff --git a/notes.md b/notes.md\n"
            "index 1111111..2222222 100644\n"
            "--- a/notes.md\n"
            "+++ b/notes.md\n"
            "@@ -1,0 +1,2 @@\n"
            "+First line\n"
            "+Second line\n"
            "@@ -10,2 +12,2 @@\n"
            "-Old line\n"
            "+Updated line twelve\n"
            "+Added line thirteen\n"
        )
        assert _mod.parse_added_lines(diff) == [
            (1, "First line"),
            (2, "Second line"),
            (12, "Updated line twelve"),
            (13, "Added line thirteen"),
        ]

    def test_ignores_deleted_lines_and_binary_diff(self) -> None:
        diff = (
            "diff --git a/notes.md b/notes.md\n"
            "--- a/notes.md\n"
            "+++ b/notes.md\n"
            "@@ -5,1 +5,0 @@\n"
            "-Removed zephyr-corp line\n"
        )
        assert _mod.parse_added_lines(diff) == []
        assert _mod.parse_added_lines("Binary files a/x.png and b/x.png differ\n") == []


class TestScanAndRender:
    def test_matches_lines_and_paths_without_leaking_terms(self) -> None:
        rules = _mod.parse_blocklist("# comment\n\\bzephyr-corp\\b\n")
        findings = _mod.scan_path_and_lines(
            "docs/zephyr-corp.md",
            [(1, "Intro"), (4, "Notes for Zephyr-Corp")],
            rules,
        )
        assert [(f.path, f.location, f.rule_line) for f in findings] == [
            ("docs/zephyr-corp.md", "path", 2),
            ("docs/zephyr-corp.md", "4", 2),
        ]
        rendered = _mod.render_finding(findings[1])
        assert rendered == "docs/zephyr-corp.md:4: matches local blocklist rule (line 2)"
        assert "Notes for" not in rendered


def _git(repo: Path, *args: str) -> None:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"}
    }
    subprocess.run(
        ["git", *args],
        cwd=repo,
        env=env,
        check=True,
        capture_output=True,
    )


def _run_hook(repo: Path, blocklist: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {
        k: v
        for k, v in os.environ.items()
        if k not in {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"}
    }
    env[_mod.ENV_VAR] = str(blocklist)
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        cwd=repo,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


class TestGitIntegration:
    def test_blocks_staged_match_and_allows_deletion(self, tmp_path: Path) -> None:
        repo = tmp_path / "repo"
        repo.mkdir()
        _git(repo, "init", "-q")
        _git(repo, "config", "user.email", "test@example.com")
        _git(repo, "config", "user.name", "Test")

        terms = tmp_path / "terms.txt"
        terms.write_text("# synthetic\n\\bzephyr-corp\\b\n", encoding="utf-8")

        notes = repo / "notes.md"
        notes.write_text("Line one\nLine two\nClient Zephyr-Corp call\n", encoding="utf-8")
        _git(repo, "add", "notes.md")

        res = _run_hook(repo, terms)
        assert res.returncode == 1
        assert "notes.md:3:" in res.stderr
        assert "Zephyr-Corp" not in res.stderr

        # Commit cleanly without the term, then check clean staging passes.
        notes.write_text("Line one\nLine two\nClient Acme call\n", encoding="utf-8")
        _git(repo, "add", "notes.md")
        assert _run_hook(repo, terms).returncode == 0

    def test_missing_blocklist_warns_and_skips(self, tmp_path: Path) -> None:
        repo = tmp_path / "repo"
        repo.mkdir()
        _git(repo, "init", "-q")
        (repo / "notes.md").write_text("Client Zephyr-Corp call\n", encoding="utf-8")
        _git(repo, "add", "notes.md")

        res = _run_hook(repo, tmp_path / "missing.txt")
        assert res.returncode == 0
        assert "blocklist absent" in res.stderr

    def test_blocks_staging_blocklist_file_itself(self, tmp_path: Path) -> None:
        repo = tmp_path / "repo"
        repo.mkdir()
        _git(repo, "init", "-q")
        target = repo / ".config" / "hk" / "private-terms.txt"
        target.parent.mkdir(parents=True)
        target.write_text("zephyr-corp\n", encoding="utf-8")
        _git(repo, "add", "-f", ".config/hk/private-terms.txt")

        res = _run_hook(repo, tmp_path / "missing.txt")
        assert res.returncode == 1
        assert ".config/hk/private-terms.txt" in res.stderr

    def test_explicit_file_arguments_scan_and_skip_binaries(self, tmp_path: Path) -> None:
        terms = tmp_path / "terms.txt"
        terms.write_text("\\bzephyr-corp\\b\n", encoding="utf-8")
        bad = tmp_path / "doc.md"
        bad.write_text("ok\nzephyr-corp\n", encoding="utf-8")
        binary = tmp_path / "blob.bin"
        binary.write_bytes(b"\x00zephyr-corp\x00")

        res = _run_hook(tmp_path, terms, str(binary), str(bad))
        assert res.returncode == 1
        assert f"{bad}:2:" in res.stderr
        assert str(binary) not in res.stderr
