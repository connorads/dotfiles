#!/usr/bin/env python3
"""Deterministic prose rhythm and structure analyser for extract-writing-taste.

Reads a Markdown or plain-text essay, strips YAML frontmatter and fenced code
blocks, and outputs measured cadence, paragraph compression, opening-to-thesis,
punctuation, and section-proportion metrics as JSON. Python standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import sys
from collections import Counter
from pathlib import Path

WORD_RE = re.compile(
    r"[A-Za-z0-9\u00C0-\u024F]+(?:[.,][0-9]+)*(?:['\u2019-][A-Za-z0-9\u00C0-\u024F]+)*"
)

ABBREVIATIONS = {
    "mr.",
    "mrs.",
    "ms.",
    "dr.",
    "prof.",
    "sr.",
    "jr.",
    "st.",
    "vs.",
    "etc.",
    "e.g.",
    "i.e.",
    "cf.",
    "al.",
    "fig.",
    "no.",
    "vol.",
    "p.",
    "pp.",
    "u.s.",
    "u.k.",
}

CONJUNCTION_STARTERS = {
    "and",
    "but",
    "or",
    "so",
    "yet",
    "nor",
    "because",
    "except",
}


def strip_frontmatter(text: str) -> str:
    if text.startswith("---\n") or text.startswith("---\r\n"):
        m = re.match(r"^---\r?\n.*?\r?\n---\r?\n?", text, flags=re.DOTALL)
        if m:
            return text[m.end() :]
    return text


def strip_fenced_code_and_comments(text: str) -> str:
    text = re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)
    lines = text.splitlines()
    out: list[str] = []
    fence: str | None = None
    for line in lines:
        stripped = line.lstrip()
        m = re.match(r"^(`{3,}|~{3,})", stripped)
        if m:
            marker = m.group(1)[0]
            if fence is None:
                fence = marker
            elif fence == marker:
                fence = None
            continue
        if fence is None:
            out.append(line)
    return "\n".join(out)


def clean_inline_markdown(text: str) -> str:
    # Join wrapped lines before stripping links so multiline [label\nwrap](url) works.
    text = re.sub(r"\s*\n\s*", " ", text)
    # Remove standalone Markdown images ![alt](url)
    text = re.sub(r"!\[[^\]]*\]\([^)]+\)", "", text)
    # Replace Markdown links [label](url) and [label][ref] with label
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    text = re.sub(r"\[([^\]]+)\]\[[^\]]*\]", r"\1", text)
    # Unwrap inline code and emphasis markers
    text = re.sub(r"`([^`]+)`", r"\1", text)
    text = re.sub(r"(\*\*|__|~~)(.*?)\1", r"\2", text)
    text = re.sub(r"(?<!\w)(\*|_)(.+?)\1(?!\w)", r"\2", text)
    # Strip any residual inline HTML tags
    text = re.sub(r"</?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*)?/?>", "", text)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def count_words(text: str) -> list[str]:
    return WORD_RE.findall(text)


def is_abbreviation_ending(segment: str) -> bool:
    tokens = segment.rstrip().split()
    if not tokens:
        return False
    last = tokens[-1].strip("\"'()\u201c\u201d\u2018\u2019[]").lower()
    if last in ABBREVIATIONS:
        return True
    # Single-letter initial like "J."
    return bool(re.fullmatch(r"[a-z]\.", last))


def split_sentences(paragraph: str) -> list[str]:
    """Split a paragraph into sentences without breaking inside quotes or abbreviations."""
    sentences: list[str] = []
    buf: list[str] = []
    in_double_quote = False
    n = len(paragraph)
    i = 0

    while i < n:
        ch = paragraph[i]
        buf.append(ch)

        if ch == '"':
            in_double_quote = not in_double_quote
        elif ch == "\u201c":
            in_double_quote = True
        elif ch == "\u201d":
            in_double_quote = False

        if ch in ".!?":
            # Consume consecutive terminators (e.g., "?!" or "...")
            while i + 1 < n and paragraph[i + 1] in ".!?":
                i += 1
                buf.append(paragraph[i])

            # Check if this is a decimal number like 2.2
            prev_char = buf[-2] if len(buf) >= 2 else ""
            next_char = paragraph[i + 1] if i + 1 < n else ""
            if ch == "." and prev_char.isdigit() and next_char.isdigit():
                i += 1
                continue

            # Consume any closing quotes/brackets directly after terminator
            while i + 1 < n and paragraph[i + 1] in '"\u201d\u2019)]':
                i += 1
                closing = paragraph[i]
                buf.append(closing)
                if closing == '"':
                    in_double_quote = not in_double_quote
                elif closing == "\u201d":
                    in_double_quote = False

            # Look ahead past whitespace for the next sentence start
            j = i + 1
            while j < n and paragraph[j].isspace():
                j += 1

            current = "".join(buf).strip()
            is_ellipsis_only = current.endswith("...") or current.endswith("\u2026")

            if j >= n:
                if current:
                    sentences.append(current)
                buf = []
                break

            if not in_double_quote and j > i + 1:
                next_non_space = paragraph[j]
                # Ellipsis followed by lowercase stays inside the same sentence
                if is_ellipsis_only and next_non_space.islower():
                    i += 1
                    continue
                if not is_abbreviation_ending(current) and (
                    next_non_space.isupper()
                    or next_non_space.isdigit()
                    or next_non_space in '"\u201c\u2018(['
                ):
                    if current:
                        sentences.append(current)
                    buf = []
                    i = j - 1
        i += 1

    tail = "".join(buf).strip()
    if tail:
        sentences.append(tail)
    return sentences


def parse_document(raw_text: str, include_blockquotes: bool = False) -> dict:
    cleaned = strip_fenced_code_and_comments(strip_frontmatter(raw_text))
    # Split into blank-line separated blocks
    raw_blocks = re.split(r"\n\s*\n+", cleaned.strip())

    title: str | None = None
    epigraph_blocks: list[str] = []
    other_blockquotes: list[str] = []
    paragraphs: list[dict] = []
    current_section = "Opening"
    seen_prose = False

    for block in raw_blocks:
        lines = [ln.rstrip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue

        # Reference link definitions: [id]: https://...
        if all(re.match(r"^\[[^\]]+\]:\s+\S+", ln.strip()) for ln in lines):
            continue

        # Horizontal rule
        if len(lines) == 1 and re.fullmatch(r"[-*_]{3,}", lines[0].strip()):
            continue

        # ATX Heading
        if len(lines) == 1 and re.match(r"^#{1,6}\s+", lines[0].strip()):
            m = re.match(r"^(#{1,6})\s+(.*)$", lines[0].strip())
            assert m is not None
            level = len(m.group(1))
            heading_text = clean_inline_markdown(m.group(2))
            if level == 1 and title is None and not seen_prose:
                title = heading_text
            else:
                current_section = heading_text
            continue

        # Blockquote block
        if all(ln.lstrip().startswith(">") for ln in lines):
            quote_text = clean_inline_markdown(
                "\n".join(re.sub(r"^\s*>\s?", "", ln) for ln in lines)
            )
            if not quote_text:
                continue
            if not seen_prose:
                epigraph_blocks.append(quote_text)
            else:
                other_blockquotes.append(quote_text)
            if not include_blockquotes:
                continue
            paragraphs.append({"section": current_section, "text": quote_text})
            seen_prose = True
            continue

        # Bullet / numbered list items: flatten as prose items if substantive
        if all(re.match(r"^\s*(?:[-*+]|\d+[.)])\s+", ln) for ln in lines):
            for ln in lines:
                item_text = clean_inline_markdown(re.sub(r"^\s*(?:[-*+]|\d+[.)])\s+", "", ln))
                if item_text and count_words(item_text):
                    paragraphs.append({"section": current_section, "text": item_text})
                    seen_prose = True
            continue

        para_text = clean_inline_markdown("\n".join(lines))
        if para_text and count_words(para_text):
            paragraphs.append({"section": current_section, "text": para_text})
            seen_prose = True

    return {
        "title": title,
        "epigraphBlocks": epigraph_blocks,
        "otherBlockquotes": other_blockquotes,
        "paragraphs": paragraphs,
    }


def first_word_lower(sentence: str) -> str:
    m = WORD_RE.search(sentence)
    return m.group(0).lower() if m else ""


def analyse_prose(
    path: Path,
    punchline_max: int = 8,
    thesis_match: str | None = None,
    include_blockquotes: bool = False,
    summary_only: bool = False,
) -> dict:
    raw_text = path.read_text(encoding="utf-8")
    doc = parse_document(raw_text, include_blockquotes=include_blockquotes)
    paragraphs = doc["paragraphs"]

    sentences: list[dict] = []
    para_word_counts: list[int] = []
    section_order: list[str] = []
    section_stats: dict[str, dict] = {}
    conjunction_counts: Counter[str] = Counter()

    prose_chunks: list[str] = []

    for p_idx, para in enumerate(paragraphs, start=1):
        sec = para["section"]
        if sec not in section_stats:
            section_order.append(sec)
            section_stats[sec] = {
                "heading": sec,
                "paragraphs": 0,
                "sentences": 0,
                "words": 0,
            }
        text = para["text"]
        prose_chunks.append(text)
        p_words = len(count_words(text))
        para_word_counts.append(p_words)
        section_stats[sec]["paragraphs"] += 1

        for sent in split_sentences(text):
            w_list = count_words(sent)
            wc = len(w_list)
            if wc == 0:
                continue
            lead = first_word_lower(sent)
            is_conj = lead in CONJUNCTION_STARTERS
            if is_conj:
                conjunction_counts[lead.capitalize()] += 1
            is_punch = wc <= punchline_max
            s_idx = len(sentences) + 1
            sentences.append(
                {
                    "index": s_idx,
                    "paragraph": p_idx,
                    "section": sec,
                    "words": wc,
                    "isPunchline": is_punch,
                    "startsWithConjunction": is_conj,
                    "text": sent,
                }
            )
            section_stats[sec]["sentences"] += 1
            section_stats[sec]["words"] += wc

    sent_counts = [s["words"] for s in sentences]
    total_words = sum(sent_counts)
    total_sentences = len(sentences)

    if total_sentences > 0:
        mean_w = round(statistics.mean(sent_counts), 2)
        stdev_pop = round(statistics.pstdev(sent_counts), 2)
        stdev_sample = round(statistics.stdev(sent_counts), 2) if total_sentences > 1 else 0.0
        median_w = round(statistics.median(sent_counts), 2)
        min_w = min(sent_counts)
        max_w = max(sent_counts)
    else:
        mean_w = stdev_pop = stdev_sample = median_w = 0.0
        min_w = max_w = 0

    punchline_items = [s for s in sentences if s["isPunchline"]]
    conj_total = sum(conjunction_counts.values())

    # Paragraph compression: compare first third vs last third of paragraphs
    p_count = len(para_word_counts)
    if p_count >= 3:
        third = max(1, p_count // 3)
        first_third_mean = round(statistics.mean(para_word_counts[:third]), 1)
        last_third_mean = round(statistics.mean(para_word_counts[-third:]), 1)
        compression = round(first_third_mean / last_third_mean, 2) if last_third_mean > 0 else None
    elif p_count > 0:
        first_third_mean = round(statistics.mean(para_word_counts), 1)
        last_third_mean = first_third_mean
        compression = 1.0
    else:
        first_third_mean = last_third_mean = 0.0
        compression = None

    # Cadence whiplash: sharpest long (>=20w) -> punchline (<=punchline_max) pairs
    # and 3-sentence waterfalls (a -> b -> c where a >= 20, c <= punchline_max)
    whiplash_pairs: list[dict] = []
    for i in range(1, total_sentences):
        prev_s = sentences[i - 1]
        cur_s = sentences[i]
        if prev_s["words"] >= 20 and cur_s["words"] <= punchline_max:
            whiplash_pairs.append(
                {
                    "type": "direct-drop",
                    "indices": [prev_s["index"], cur_s["index"]],
                    "wordSequence": [prev_s["words"], cur_s["words"]],
                    "delta": prev_s["words"] - cur_s["words"],
                    "punchline": cur_s["text"],
                }
            )
        elif (
            i >= 2
            and sentences[i - 2]["words"] >= 20
            and cur_s["words"] <= punchline_max
            and sentences[i - 2]["words"] > prev_s["words"] > cur_s["words"]
        ):
            whiplash_pairs.append(
                {
                    "type": "3-step-waterfall",
                    "indices": [
                        sentences[i - 2]["index"],
                        prev_s["index"],
                        cur_s["index"],
                    ],
                    "wordSequence": [
                        sentences[i - 2]["words"],
                        prev_s["words"],
                        cur_s["words"],
                    ],
                    "delta": sentences[i - 2]["words"] - cur_s["words"],
                    "punchline": cur_s["text"],
                }
            )
    whiplash_pairs.sort(key=lambda item: item["delta"], reverse=True)

    # Opening-to-thesis stats
    epigraph_words = sum(len(count_words(b)) for b in doc["epigraphBlocks"])
    first_para_sents = [s for s in sentences if s["paragraph"] == 1]
    cum = 0
    opening_cumulative: list[dict] = []
    words_before_first_punch: int | None = None
    first_punch_idx: int | None = None
    first_punch_text: str | None = None
    thesis_hit: dict | None = None

    for s in sentences:
        if first_punch_idx is None and s["isPunchline"]:
            words_before_first_punch = cum
            first_punch_idx = s["index"]
            first_punch_text = s["text"]
        if thesis_match and thesis_hit is None and thesis_match.lower() in s["text"].lower():
            thesis_hit = {
                "matchedIndex": s["index"],
                "wordsBeforeThesis": cum,
                "cumulativeThroughThesis": cum + s["words"],
                "pctOfEssay": round((cum / total_words) * 100, 1) if total_words else 0.0,
                "text": s["text"],
            }
        cum += s["words"]
        if s["index"] <= 12:
            opening_cumulative.append(
                {
                    "index": s["index"],
                    "words": s["words"],
                    "cumulativeWords": cum,
                    "text": s["text"],
                }
            )

    # Punctuation profile on author prose
    full_prose = "\n\n".join(prose_chunks)
    punctuation = {
        "semicolons": full_prose.count(";"),
        "emDashes": full_prose.count("\u2014") + len(re.findall(r"(?<!-)--(?!-)", full_prose)),
        "enDashes": full_prose.count("\u2013"),
        "colons": full_prose.count(":"),
        "questions": full_prose.count("?"),
        "exclamations": full_prose.count("!"),
        "ellipses": full_prose.count("\u2026") + len(re.findall(r"\.\.\.", full_prose)),
        "parentheses": full_prose.count("("),
    }

    sections_out = []
    for sec_name in section_order:
        st = section_stats[sec_name]
        st["pct"] = round((st["words"] / total_words) * 100, 1) if total_words else 0.0
        st["meanParagraphWords"] = (
            round(st["words"] / st["paragraphs"], 1) if st["paragraphs"] else 0.0
        )
        sections_out.append(st)

    result: dict = {
        "source": str(path),
        "title": doc["title"],
        "wordCount": total_words,
        "sentenceCount": total_sentences,
        "sentenceStats": {
            "mean": mean_w,
            "stdev": stdev_pop,
            "sampleStdev": stdev_sample,
            "median": median_w,
            "min": min_w,
            "max": max_w,
        },
        "punchlines": {
            "maxWords": punchline_max,
            "count": len(punchline_items),
            "pct": round((len(punchline_items) / total_sentences) * 100, 1)
            if total_sentences
            else 0.0,
            "examples": [
                {"index": s["index"], "words": s["words"], "text": s["text"]}
                for s in punchline_items[:15]
            ],
        },
        "conjunctionStarts": {
            "count": conj_total,
            "pct": round((conj_total / total_sentences) * 100, 1) if total_sentences else 0.0,
            "breakdown": dict(conjunction_counts.most_common()),
        },
        "paragraphs": {
            "count": p_count,
            "wordCounts": para_word_counts,
            "meanWords": round(statistics.mean(para_word_counts), 1) if p_count else 0.0,
            "firstThirdMean": first_third_mean,
            "lastThirdMean": last_third_mean,
            "compressionRatio": compression,
        },
        "openingToThesis": {
            "hasEpigraph": bool(doc["epigraphBlocks"]),
            "epigraphWords": epigraph_words,
            "firstParagraphWords": para_word_counts[0] if para_word_counts else 0,
            "firstParagraphSentences": len(first_para_sents),
            "wordsBeforeFirstPunchline": words_before_first_punch,
            "firstPunchlineIndex": first_punch_idx,
            "firstPunchlineText": first_punch_text,
            "thesisMatch": thesis_hit,
            "openingCumulative": opening_cumulative,
        },
        "punctuation": punctuation,
        "cadenceWhiplash": whiplash_pairs[:8],
        "sections": sections_out,
        "sentenceWordCounts": sent_counts,
    }
    if not summary_only:
        result["sentences"] = sentences
    return result


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Measure prose cadence, paragraph compression, and structure from Markdown/text."
    )
    parser.add_argument("input", help="Path to Markdown or plain-text essay")
    parser.add_argument(
        "--punchline-max",
        type=int,
        default=8,
        help="Maximum word count for a sentence to count as a punchline (default: 8)",
    )
    parser.add_argument(
        "--thesis-match",
        default=None,
        help="Optional substring to locate exact word offset to the thesis pivot sentence",
    )
    parser.add_argument(
        "--include-blockquotes",
        action="store_true",
        help="Include blockquotes in author prose metrics (excluded by default)",
    )
    parser.add_argument(
        "--summary",
        action="store_true",
        help="Omit the full per-sentence text array for compact stdout",
    )
    parser.add_argument(
        "--out",
        default=None,
        help="Optional path to write full JSON output (still prints summary or JSON to stdout)",
    )
    args = parser.parse_args()

    src = Path(args.input)
    if not src.is_file():
        sys.stderr.write(f"error: file not found: {src}\n")
        sys.exit(2)

    data = analyse_prose(
        src,
        punchline_max=args.punchline_max,
        thesis_match=args.thesis_match,
        include_blockquotes=args.include_blockquotes,
        summary_only=args.summary,
    )

    encoded = json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(encoded, encoding="utf-8")
        brief = {k: v for k, v in data.items() if k not in ("sentences", "sentenceWordCounts")}
        brief["writtenTo"] = str(out_path)
        print(json.dumps(brief, indent=2, ensure_ascii=False))
    else:
        print(encoded, end="")


if __name__ == "__main__":
    main()
