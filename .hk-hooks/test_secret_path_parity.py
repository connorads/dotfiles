# /// script
# requires-python = ">=3.12"
# dependencies = ["pytest"]
# ///
"""Tests for the secret-path-parity pre-commit guard."""

import importlib.util
import subprocess
import sys
from pathlib import Path

# Import the module under test (filename has hyphens).
_spec = importlib.util.spec_from_file_location(
    "secret_path_parity", Path(__file__).parent / "secret-path-parity.py"
)
assert _spec
assert _spec.loader
_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_mod)


class TestRequiredRules:
    def test_directory_needs_bare_and_glob(self) -> None:
        assert _mod.required_rules("~/.ssh", "Read") == ["Read(~/.ssh)", "Read(~/.ssh/**)"]

    def test_file_needs_bare_only(self) -> None:
        assert _mod.required_rules("~/.netrc", "Read") == ["Read(~/.netrc)"]
        assert _mod.required_rules("~/.zshenv", "Edit") == ["Edit(~/.zshenv)"]


class TestClaudeDeny:
    def test_full_coverage_passes(self) -> None:
        settings = {
            "permissions": {
                "deny": [
                    "Read(~/.ssh)",
                    "Read(~/.ssh/**)",
                    "Edit(~/.ssh)",
                    "Edit(~/.ssh/**)",
                    "Edit(~/.zshenv)",
                ]
            }
        }
        assert _mod.check_claude_deny(settings, ["~/.ssh"], ["~/.ssh", "~/.zshenv"]) == []

    def test_missing_glob_form_fails(self) -> None:
        settings = {"permissions": {"deny": ["Read(~/.ssh)"]}}
        errors = _mod.check_claude_deny(settings, ["~/.ssh"], [])
        assert any("Read(~/.ssh/**)" in e for e in errors)


class TestTsExtraction:
    def test_extracts_typed_static_array(self) -> None:
        src = (
            'export const FALLBACK_SECRET_PATHS: readonly string[] = [\n  ".ssh",\n  ".aws",\n];\n'
        )
        assert _mod.ts_secret_paths(src) == {".ssh", ".aws"}

    def test_stops_at_the_first_closing_bracket(self) -> None:
        src = (
            'export const FALLBACK_SECRET_PATHS: readonly string[] = [\n  ".ssh", ".aws",\n];\n'
            '\nconst y = ["other"];\n'
        )
        assert _mod.ts_secret_paths(src) == {".ssh", ".aws"}

    def test_missing_array_extracts_nothing(self) -> None:
        assert _mod.ts_secret_paths("export const OTHER = 1;") == set()


class TestWiring:
    CLAUDE = {
        "hooks": {
            "PreToolUse": [
                {
                    "matcher": "Bash|Monitor|WebFetch|WebSearch",
                    "hooks": [{"command": "~/.local/bin/agent-guard claude", "onFailure": "block"}],
                }
            ]
        }
    }
    CODEX = {
        "hooks": {
            "PreToolUse": [
                {
                    "matcher": "^Bash$",
                    "hooks": [{"command": '"$HOME/.local/bin/agent-guard" codex'}],
                }
            ]
        }
    }

    CLAUDE_UNWIRED = '`agent-guard claude` (with onFailure: "block") is not wired under hooks.PreToolUse (matcher Bash)'

    def _core(self, tmp_path: Path, text: str) -> dict[str, tuple[Path, str]]:
        guard = tmp_path / "guard.ts"
        guard.write_text(text)
        return {"pi guard.ts": (guard, "src/agent-guard/src/policy.ts")}

    def test_intact_wiring_passes(self, tmp_path: Path) -> None:
        imports = self._core(
            tmp_path, 'import { piDecision } from "../../../../src/agent-guard/src/policy.ts";'
        )
        assert _mod.check_wiring(self.CLAUDE, self.CODEX, {"launcher": tmp_path}, imports) == []

    def test_claude_guard_on_a_non_bash_matcher_fails(self) -> None:
        settings = {
            "hooks": {
                "PreToolUse": [
                    {
                        "matcher": "WebFetch",
                        "hooks": [{"command": "agent-guard claude", "onFailure": "block"}],
                    }
                ]
            }
        }
        errors = _mod.check_wiring(settings, self.CODEX, {}, {})
        assert errors == [self.CLAUDE_UNWIRED]

    def test_claude_guard_requires_block_on_failure(self) -> None:
        settings = {
            "hooks": {
                "PreToolUse": [{"matcher": "Bash", "hooks": [{"command": "agent-guard claude"}]}]
            }
        }
        assert _mod.check_wiring(settings, self.CODEX, {}, {}) == [self.CLAUDE_UNWIRED]

    def test_missing_codex_guard_fails(self) -> None:
        errors = _mod.check_wiring(self.CLAUDE, {"hooks": {}}, {}, {})
        assert errors == ["`agent-guard codex` is not wired in .codex/hooks.json PreToolUse"]

    def test_grok_guard_requires_fail_closed(self) -> None:
        grok_open = {
            "hooks": {
                "PreToolUse": [
                    {"matcher": "run_terminal_command", "hooks": [{"command": "agent-guard grok"}]}
                ]
            }
        }
        errors = _mod.check_wiring(self.CLAUDE, self.CODEX, {}, {}, grok_open)
        assert errors == [
            "`agent-guard grok` (with failClosed: true) is not wired in .grok/hooks/agent-guard.json PreToolUse"
        ]
        grok_closed = {
            "hooks": {
                "PreToolUse": [
                    {
                        "matcher": "run_terminal_command",
                        "hooks": [{"command": "agent-guard grok", "failClosed": True}],
                    }
                ]
            }
        }
        assert _mod.check_wiring(self.CLAUDE, self.CODEX, {}, {}, grok_closed) == []

    def test_grok_config_requires_claude_hooks_off(self) -> None:
        for config in ({}, {"compat": {"claude": {"hooks": True}}}):
            errors = _mod.check_wiring(self.CLAUDE, self.CODEX, {}, {}, None, config)
            assert errors == [".grok/config.toml must set [compat.claude] hooks = false"]
        off = {"compat": {"claude": {"hooks": False}}}
        assert _mod.check_wiring(self.CLAUDE, self.CODEX, {}, {}, None, off) == []

    def test_missing_path_fails(self, tmp_path: Path) -> None:
        errors = _mod.check_wiring(self.CLAUDE, self.CODEX, {"launcher": tmp_path / "absent"}, {})
        assert errors == [f"launcher is missing ({tmp_path / 'absent'})"]

    def test_adapter_without_core_import_fails(self, tmp_path: Path) -> None:
        imports = self._core(tmp_path, "export const SECRET_PATHS = [];")
        errors = _mod.check_wiring(self.CLAUDE, self.CODEX, {}, imports)
        assert errors == [
            "pi guard.ts does not import the agent-guard core (src/agent-guard/src/policy.ts)"
        ]


class TestCodexAskRules:
    TS_SOURCE = (
        'const TIER_3 = "human only.";\n'
        'const TIER_2 = "discards work.";\n'
        "export const CODEX_PROMPT_PREFIXES: ReadonlyArray<readonly [readonly string[], string]> = [\n"
        '  [["gh", "pr", "merge"], TIER_3],\n'
        '  [["git", "reset", "--hard"], TIER_2],\n'
        "];\n"
    )

    def test_matching_rules_pass(self) -> None:
        rendered = _mod.render_codex_ask_rules(self.TS_SOURCE)
        assert rendered is not None
        assert _mod.check_codex_ask_rules(self.TS_SOURCE, rendered) == []

    def test_removed_or_altered_rule_fails(self) -> None:
        rendered = _mod.render_codex_ask_rules(self.TS_SOURCE)
        assert rendered is not None
        altered = rendered.replace('decision = "prompt"', 'decision = "allow"', 1)
        errors = _mod.check_codex_ask_rules(self.TS_SOURCE, altered)
        assert any("ask.rules" in e for e in errors)
        assert _mod.check_codex_ask_rules(self.TS_SOURCE, "") != []

    def test_unparseable_table_fails(self) -> None:
        errors = _mod.check_codex_ask_rules("export const OTHER = 1;", "")
        assert any("CODEX_PROMPT_PREFIXES" in e for e in errors)


class TestCovers:
    def test_superset_passes(self) -> None:
        assert _mod.check_covers("x", {".ssh", ".aws", ".extra"}, {".ssh", ".aws"}) == []

    def test_missing_path_reported(self) -> None:
        errors = _mod.check_covers("x", {".ssh"}, {".ssh", ".aws"})
        assert errors == ["x is missing srt denyRead path '.aws'"]


class TestLiveTree:
    """The real dotfiles must pass - the same invocation hk runs."""

    CHECKER = str(Path(__file__).parent / "secret-path-parity.py")

    def test_current_tree_passes(self) -> None:
        r = subprocess.run(
            [sys.executable, self.CHECKER],
            capture_output=True,
            text=True,
            cwd=Path.home(),
            check=False,
        )
        assert r.returncode == 0, r.stderr
