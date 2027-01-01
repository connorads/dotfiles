#!/usr/bin/env python3
"""Enforce word budgets on always-loaded AGENTS.md files.

Each new rule must shorten or retire an older rule rather than letting
always-loaded instruction files grow monotonically.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

DEFAULT_BUDGETS: dict[str, int] = {
    ".agents/AGENTS.md": 1413,
    ".bb/AGENTS.md": 846,
}


def load_budgets() -> dict[str, int]:
    raw = os.environ.get("HK_AGENTS_WORD_BUDGET")
    if not raw:
        return DEFAULT_BUDGETS
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("HK_AGENTS_WORD_BUDGET must be a JSON object")
    return {str(k): int(v) for k, v in parsed.items()}


def count_words(path: Path) -> int:
    return len(path.read_text(encoding="utf-8").split())


def main(argv: list[str]) -> int:
    budgets = load_budgets()
    targets = argv if argv else list(budgets.keys())
    failed = False
    for raw_target in targets:
        key = raw_target.removeprefix("./")
        limit = budgets.get(key)
        if limit is None:
            continue
        path = Path(raw_target)
        if not path.is_file():
            continue
        words = count_words(path)
        if words > limit:
            print(
                f"{key}: {words} words exceeds budget {limit} (+{words - limit}); "
                "shorten or retire an existing rule before adding.",
                file=sys.stderr,
            )
            failed = True
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
