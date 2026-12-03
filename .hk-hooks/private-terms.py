#!/usr/bin/env python3
"""Block staged public-content leaks matching an untracked local blocklist.

Reads one case-insensitive regex per line from ~/.config/hk/private-terms.txt
(overridable via HK_PRIVATE_TERMS_FILE for tests), ignoring blank lines and `#`
comments. Warns and exits 0 when the local blocklist file is absent (fresh host
or CI). Reports file and line numbers without echoing matched terms or line text.
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path

ENV_VAR = "HK_PRIVATE_TERMS_FILE"
DEFAULT_REL_PATH = Path(".config/hk/private-terms.txt")
DENIED_STAGED_PATHS = (
    re.compile(r"(^|/)\.config/hk/private-terms\.txt$"),
    re.compile(r"(^|/)\.config/hk/"),
)
HUNK_HEADER_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")


@dataclass(frozen=True, slots=True)
class Rule:
    """One compiled blocklist entry and its 1-based line in the blocklist file."""

    line_no: int
    pattern: re.Pattern[str]


@dataclass(frozen=True, slots=True)
class Finding:
    """One match in a staged file or explicit file argument."""

    path: str
    location: str
    rule_line: int


class BlocklistError(Exception):
    """Raised when the local blocklist contains an invalid regular expression."""


def resolve_blocklist_path() -> Path:
    override = os.environ.get(ENV_VAR, "").strip()
    if override:
        return Path(override).expanduser()
    return Path.home() / DEFAULT_REL_PATH


def parse_blocklist(text: str, source: str = "<blocklist>") -> list[Rule]:
    """Compile non-empty, non-comment lines as case-insensitive regexes."""
    rules: list[Rule] = []
    for line_no, raw in enumerate(text.splitlines(), start=1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        try:
            compiled = re.compile(stripped, re.IGNORECASE)
        except re.error as exc:
            raise BlocklistError(f"invalid regex in {source}:{line_no}: {exc.msg}") from None
        rules.append(Rule(line_no=line_no, pattern=compiled))
    return rules


def parse_added_lines(diff_text: str) -> list[tuple[int, str]]:
    """Extract (new_file_line_number, line_text) pairs from a unified diff."""
    added: list[tuple[int, str]] = []
    current_line = 0
    in_hunk = False
    for raw in diff_text.splitlines():
        hunk = HUNK_HEADER_RE.match(raw)
        if hunk:
            current_line = int(hunk.group(1))
            in_hunk = True
            continue
        if not in_hunk:
            continue
        if raw.startswith("+") and not raw.startswith("+++"):
            added.append((current_line, raw[1:]))
            current_line += 1
        elif raw.startswith(" "):
            current_line += 1
        elif raw.startswith("-") and not raw.startswith("---"):
            continue
        elif raw.startswith("\\"):
            # "\ No newline at end of file" does not advance line counts.
            continue
        else:
            in_hunk = False
    return added


def scan_path_and_lines(
    path: str, lines: Iterable[tuple[int, str]], rules: Sequence[Rule]
) -> list[Finding]:
    """Return every rule match on the file path and on each (line_no, text) pair."""
    findings: list[Finding] = []
    for rule in rules:
        if rule.pattern.search(path):
            findings.append(Finding(path=path, location="path", rule_line=rule.line_no))
            break
    for line_no, text in lines:
        for rule in rules:
            if rule.pattern.search(text):
                findings.append(Finding(path=path, location=str(line_no), rule_line=rule.line_no))
                break
    return findings


def is_denied_staged_path(path: str, blocklist_path: Path, worktree: Path | None) -> bool:
    normalised = path.replace("\\", "/")
    if any(pattern.search(normalised) for pattern in DENIED_STAGED_PATHS):
        return True
    if worktree is not None:
        try:
            candidate = (worktree / path).resolve()
            if candidate == blocklist_path.resolve():
                return True
        except OSError:
            pass
    return False


def git_command() -> list[str]:
    """Use the active git repo under hk/CI, or fall back to the dotfiles bare dir."""
    probe = subprocess.run(
        ["git", "rev-parse", "--git-dir"],
        capture_output=True,
        check=False,
    )
    if probe.returncode == 0:
        return ["git"]
    home = Path.home()
    return [
        "git",
        f"--git-dir={home / 'git' / 'dotfiles'}",
        f"--work-tree={home}",
    ]


def git_worktree(git_cmd: Sequence[str]) -> Path | None:
    try:
        out = subprocess.check_output(
            [*git_cmd, "rev-parse", "--show-toplevel"],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return Path(out) if out else None
    except (OSError, subprocess.CalledProcessError):
        return None


def staged_paths(git_cmd: Sequence[str]) -> list[str]:
    raw = subprocess.check_output(
        [*git_cmd, "diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"],
        stderr=subprocess.DEVNULL,
    )
    return [p.decode("utf-8", "surrogateescape") for p in raw.split(b"\0") if p]


def staged_diff(git_cmd: Sequence[str], path: str) -> str:
    try:
        raw = subprocess.check_output(
            [
                *git_cmd,
                "diff",
                "--cached",
                "--unified=0",
                "--no-ext-diff",
                "--no-color",
                "--",
                path,
            ],
            stderr=subprocess.DEVNULL,
        )
    except subprocess.CalledProcessError:
        return ""
    return raw.decode("utf-8", "replace")


def read_text_file(path: Path) -> list[tuple[int, str]] | None:
    """Read UTF-8 lines for a non-binary file, or return None for binaries/missing."""
    try:
        data = path.read_bytes()
    except OSError:
        return None
    if b"\x00" in data[:8192]:
        return None
    text = data.decode("utf-8", "replace")
    return list(enumerate(text.splitlines(), start=1))


def render_finding(finding: Finding) -> str:
    return (
        f"{finding.path}:{finding.location}: "
        f"matches local blocklist rule (line {finding.rule_line})"
    )


def main(argv: Sequence[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    blocklist_path = resolve_blocklist_path()

    path_failures: list[str] = []
    git_cmd: list[str] | None = None
    paths_to_check: list[str] = []

    if not args:
        git_cmd = git_command()
        worktree = git_worktree(git_cmd)
        try:
            paths_to_check = staged_paths(git_cmd)
        except (OSError, subprocess.CalledProcessError):
            return 0
        for path in paths_to_check:
            if is_denied_staged_path(path, blocklist_path, worktree):
                path_failures.append(f"staged local-only blocklist path: {path}")

    if path_failures:
        print("private-terms: blocked local blocklist path:", file=sys.stderr)
        for failure in path_failures:
            print(f"  - {failure}", file=sys.stderr)
        print(
            "Keep private-terms blocklist files untracked outside git.",
            file=sys.stderr,
        )
        return 1

    if not blocklist_path.is_file():
        print(
            f"private-terms: blocklist absent ({blocklist_path}); skipping",
            file=sys.stderr,
        )
        return 0

    try:
        rules = parse_blocklist(
            blocklist_path.read_text(encoding="utf-8"),
            source=str(blocklist_path),
        )
    except OSError as exc:
        print(f"private-terms: cannot read {blocklist_path}: {exc}", file=sys.stderr)
        return 1
    except BlocklistError as exc:
        print(f"private-terms: {exc}", file=sys.stderr)
        return 1

    if not rules:
        return 0

    findings: list[Finding] = []
    if args:
        for raw_path in args:
            lines = read_text_file(Path(raw_path))
            if lines is None:
                continue
            findings.extend(scan_path_and_lines(raw_path, lines, rules))
    elif git_cmd is not None:
        for path in paths_to_check:
            diff_text = staged_diff(git_cmd, path)
            lines = parse_added_lines(diff_text)
            findings.extend(scan_path_and_lines(path, lines, rules))

    if findings:
        print("private-terms: blocked staged private content:", file=sys.stderr)
        for finding in findings:
            print(f"  - {render_finding(finding)}", file=sys.stderr)
        print(
            f"Inspect {blocklist_path} and replace private identifiers with synthetic fixtures.",
            file=sys.stderr,
        )
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
