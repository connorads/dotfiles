"""Pre-commit guard: keep every secret-path surface in lock-step with srt.

The srt sandbox policy (~/.config/srt/base.json `denyRead`/`denyWrite`) is the
canonical secret-path list. agent-guard reads it live, but falls back to an
embedded snapshot when the config is missing or broken, and Claude's static
deny rules cannot read files at all, so drift is possible and this checker
exists to block it. It asserts:

  1. Every srt denyRead path has Read() + Edit() deny rules in
     .claude/settings.json, and every denyWrite path has Edit() rules.
     Directories need both the bare form (Read(~/.ssh)) and the contents glob
     (Read(~/.ssh/**)); files (FILE_PATHS) only the bare form.
  2. agent-guard's FALLBACK_SECRET_PATHS (src/agent-guard/src/secret-paths.ts),
     extracted from the static array literal, covers srt denyRead.
  3. The wiring is intact: `agent-guard claude` under hooks.PreToolUse on a
     matcher covering Bash in settings.json, `agent-guard codex` in
     .codex/hooks.json PreToolUse, the ~/.local/bin/agent-guard launcher, and
     the pi extension and opencode adapter both importing the agent-guard core.

Exit codes: 0 = parity holds, 1 = a breach (printed to stderr).

Tests: uv run --with pytest pytest ~/.hk-hooks/test_secret_path_parity.py -v
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path
from typing import Any

# srt paths that are single files: the contents glob (path/**) is meaningless
# for them, so only the bare deny rule is required. Everything else is treated
# as a directory and needs both forms.
FILE_PATHS = frozenset(
    {
        "~/.netrc",
        "~/.zshrc.local",
        "~/.docker/config.json",
        "~/.zshenv",
        "~/.codex/auth.json",
        "~/.pi/agent/auth.json",
        "~/.local/share/opencode/auth.json",
        "~/.grok/auth.json",
        "~/.local/share/amp/secrets.json",
        "~/.local/share/atuin/key",
        "~/.bb/auth.json",
        "~/.bb/auth-secret",
        "~/.bb/machine-environment-key",
    }
)

_TS_SECRET_ARRAY_RE = re.compile(
    r"export const FALLBACK_SECRET_PATHS(?:: [^=]+)? = \[(.*?)\](?: as const)?;?$",
    re.DOTALL | re.M,
)
_TS_STRING_RE = re.compile(r'"([^"]+)"')


def required_rules(srt_path: str, kind: str) -> list[str]:
    """Deny rules settings.json must carry for one srt path (kind Read/Edit)."""
    rules = [f"{kind}({srt_path})"]
    if srt_path not in FILE_PATHS:
        rules.append(f"{kind}({srt_path}/**)")
    return rules


def check_claude_deny(
    settings: dict[str, Any], deny_read: list[str], deny_write: list[str]
) -> list[str]:
    deny = set(settings.get("permissions", {}).get("deny", []))
    errors = []
    for path in deny_read:
        for rule in required_rules(path, "Read"):
            if rule not in deny:
                errors.append(f"Claude settings.json deny is missing {rule!r}")
    for path in deny_write:
        for rule in required_rules(path, "Edit"):
            if rule not in deny:
                errors.append(f"Claude settings.json deny is missing {rule!r}")
    return errors


def ts_secret_paths(guard_source: str) -> set[str]:
    m = _TS_SECRET_ARRAY_RE.search(guard_source)
    if not m:
        return set()
    return set(_TS_STRING_RE.findall(m.group(1)))


def check_covers(surface: str, covered: set[str], srt_relative: set[str]) -> list[str]:
    missing = srt_relative - covered
    return [f"{surface} is missing srt denyRead path {p!r}" for p in sorted(missing)]


def _pre_tool_commands(hooks: dict[str, Any], matcher_needs: str | None) -> list[str]:
    """PreToolUse commands whose matcher names `matcher_needs` (None: any matcher)."""
    return [
        hook.get("command", "")
        for entry in hooks.get("hooks", {}).get("PreToolUse", [])
        if matcher_needs is None or matcher_needs in str(entry.get("matcher", "")).split("|")
        for hook in entry.get("hooks", [])
    ]


def check_wiring(
    settings: dict[str, Any],
    codex_hooks: dict[str, Any],
    paths: dict[str, Path],
    imports: dict[str, tuple[Path, str]],
    grok_hooks: dict[str, Any] | None = None,
) -> list[str]:
    errors = []
    if not any(
        "agent-guard" in c and c.rstrip().endswith(" claude")
        for c in _pre_tool_commands(settings, "Bash")
    ):
        errors.append("`agent-guard claude` is not wired under hooks.PreToolUse (matcher Bash)")

    if not any(
        "agent-guard" in c and c.rstrip().endswith(" codex")
        for c in _pre_tool_commands(codex_hooks, None)
    ):
        errors.append("`agent-guard codex` is not wired in .codex/hooks.json PreToolUse")

    if grok_hooks is not None and not any(
        "agent-guard" in hook.get("command", "")
        and hook.get("command", "").rstrip().endswith(" grok")
        and hook.get("failClosed") is True
        for entry in grok_hooks.get("hooks", {}).get("PreToolUse", [])
        for hook in entry.get("hooks", [])
    ):
        errors.append(
            "`agent-guard grok` (with failClosed: true) is not wired in .grok/hooks/agent-guard.json PreToolUse"
        )

    for name, p in paths.items():
        if not p.exists():
            errors.append(f"{name} is missing ({p})")

    for name, (p, needle) in imports.items():
        if not p.exists():
            errors.append(f"{name} is missing ({p})")
        elif needle not in p.read_text():
            errors.append(f"{name} does not import the agent-guard core ({needle})")
    return errors


def _resolve(rel: str) -> Path:
    """Prefer the cwd-relative path (pre-commit runs from $HOME), else $HOME."""
    p = Path(rel)
    return p if p.exists() else Path.home() / rel


def main() -> int:
    srt_path = _resolve(".config/srt/base.json")
    settings_path = _resolve(".claude/settings.json")
    codex_hooks_path = _resolve(".codex/hooks.json")
    grok_hooks_path = _resolve(".grok/hooks/agent-guard.json")
    fallback_path = _resolve("src/agent-guard/src/secret-paths.ts")

    try:
        srt = json.loads(srt_path.read_text())
        settings = json.loads(settings_path.read_text())
        codex_hooks = json.loads(codex_hooks_path.read_text())
        grok_hooks = json.loads(grok_hooks_path.read_text())
    except (OSError, json.JSONDecodeError) as e:
        print(f"secret-path-parity: cannot read config: {e}", file=sys.stderr)
        return 1

    deny_read = srt["filesystem"]["denyRead"]
    deny_write = srt["filesystem"]["denyWrite"]
    srt_relative = {p.removeprefix("~/") for p in deny_read}

    errors = []
    errors += check_claude_deny(settings, deny_read, deny_write)

    if fallback_path.exists():
        errors += check_covers(
            "agent-guard FALLBACK_SECRET_PATHS",
            ts_secret_paths(fallback_path.read_text()),
            srt_relative,
        )
    else:
        errors.append(f"agent-guard secret-paths.ts is missing ({fallback_path})")

    core = "src/agent-guard/src/policy.ts"
    errors += check_wiring(
        settings,
        codex_hooks,
        {
            "agent-guard launcher": _resolve(".local/bin/agent-guard"),
            "agent-guard CLI": _resolve("src/agent-guard/src/cli.ts"),
            "pi agent-guard extension index.ts": _resolve(
                ".pi/agent/extensions/agent-guard/index.ts"
            ),
        },
        {
            "pi agent-guard guard.ts": (
                _resolve(".pi/agent/extensions/agent-guard/guard.ts"),
                core,
            ),
            "opencode policy.ts": (
                _resolve("src/opencode-plugins/src/policy.ts"),
                "agent-guard/src/policy.ts",
            ),
        },
        grok_hooks,
    )

    if errors:
        print("secret-path-parity: drift from srt denyRead/denyWrite:", file=sys.stderr)
        for e in errors:
            print(f"  - {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
