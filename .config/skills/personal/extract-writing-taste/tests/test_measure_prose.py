#!/usr/bin/env python3
"""Self-test suite for scripts/measure_prose.py."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

SKILL_DIR = Path(__file__).resolve().parent.parent
SCRIPT = SKILL_DIR / "scripts" / "measure_prose.py"


def run_measure(path: Path, *extra: str) -> dict:
    proc = subprocess.run(
        [sys.executable, "-B", str(SCRIPT), str(path), *extra],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def test_synthetic_markdown() -> None:
    sample = """---
title: Test Essay
tags: [writing]
---

# Synthetic Voice Test

> Epigraph quote that should not distort author sentence metrics.

First sentence builds momentum with concrete details and crisp observations across twenty-two words so the rhythm shift lands sharply later on. But it hits hard.

## Section Two

```python
def ignored_code_block():
    return "never count code tokens as prose sentences."
```

Second paragraph tests [multiline
markdown links](https://example.com/a) and quoted speech: "Why stop here? Keep moving." And it works.
"""
    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False, encoding="utf-8") as fh:
        fh.write(sample)
        tmp_path = Path(fh.name)
    try:
        data = run_measure(tmp_path, "--thesis-match", "hits hard")
        assert data["title"] == "Synthetic Voice Test"
        assert data["openingToThesis"]["hasEpigraph"] is True
        assert data["openingToThesis"]["epigraphWords"] == 9
        assert data["sentenceCount"] == 4, f"expected 4 sentences, got {data['sentenceCount']}"
        assert data["punchlines"]["count"] == 2
        assert data["conjunctionStarts"]["count"] == 2
        assert data["openingToThesis"]["thesisMatch"]["matchedIndex"] == 2
        assert len(data["sections"]) == 2
        assert "ignored_code_block" not in json.dumps(data)
    finally:
        tmp_path.unlink(missing_ok=True)


def test_agent_psychosis_fixture() -> None:
    essay = Path.home() / "git" / "kb" / "raw" / "agent-psychosis-armin-ronacher" / "source.md"
    if not essay.is_file():
        print(f"SKIP: optional KB fixture not present at {essay}")
        return
    data = run_measure(essay, "--thesis-match", "way worse than that")
    assert data["title"] == "Agent Psychosis: Are We Going Insane?"
    assert data["sentenceCount"] == 118
    assert data["wordCount"] == 1977
    assert data["punchlines"]["count"] == 21
    assert data["punctuation"]["semicolons"] == 0
    assert data["openingToThesis"]["hasEpigraph"] is True
    assert data["openingToThesis"]["wordsBeforeFirstPunchline"] == 105
    assert data["openingToThesis"]["thesisMatch"]["matchedIndex"] == 7
    assert data["paragraphs"]["compressionRatio"] >= 2.0
    assert any(w["wordSequence"] == [28, 14, 6] for w in data["cadenceWhiplash"])
    print(
        f"OK: Agent Psychosis verified ({data['wordCount']}w, {data['sentenceCount']} sentences, "
        f"mean {data['sentenceStats']['mean']}w, stdev {data['sentenceStats']['stdev']}w, "
        f"{data['punchlines']['count']} punchlines <=8w)"
    )


if __name__ == "__main__":
    test_synthetic_markdown()
    test_agent_psychosis_fixture()
    print("ALL TESTS PASSED")
