#!/usr/bin/env python3
"""Priority queue and run-outcome ledger for authored agent skills.

Selects the next due skill for freshness verification based on per-skill
cadence, `mise.lock` tool version bumps, and optional dream-ledger friction,
and records outcomes with adaptive backoff after repeated quiet runs.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import tempfile
import tomllib
from dataclasses import dataclass
from pathlib import Path

SCHEMA_VERSION = 1
FAST_CADENCE_DAYS = 45
STANDARD_CADENCE_DAYS = 90
SLOW_CADENCE_DAYS = 180
MAX_CADENCE_DAYS = 365
BACKOFF_STREAK = 3
HISTORY_LIMIT = 20

TIER_RANK: dict[str, int] = {
    "public": 0,
    "personal": 1,
    "private": 2,
}

VALID_OUTCOMES = ("no_change", "auto_fixed", "proposed", "skipped")

# Short or common English words that also appear as binary names in mise.lock.
TOOL_STOPWORDS: frozenset[str] = frozenset(
    {
        "act",
        "age",
        "bat",
        "bit",
        "bun",
        "cat",
        "delta",
        "dust",
        "fd",
        "fx",
        "go",
        "just",
        "make",
        "node",
        "sd",
        "wat",
    }
)

SNAPSHOT_BANNER_RE = re.compile(
    r"\b(current as of|as of|last verified|verified against)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class SkillInfo:
    key: str
    tier: str
    name: str
    path: Path
    base_cadence_days: int
    referenced_tools: tuple[str, ...]
    has_executable_surface: bool


@dataclass(frozen=True)
class Candidate:
    skill: SkillInfo
    due: bool
    priority_bucket: int
    overdue_ratio: float
    days_since_check: int | None
    effective_cadence_days: int
    last_checked_at: str | None
    last_outcome: str | None
    consecutive_no_change: int
    reasons: tuple[str, ...]

    def to_dict(self) -> dict[str, object]:
        return {
            "key": self.skill.key,
            "tier": self.skill.tier,
            "name": self.skill.name,
            "path": str(self.skill.path),
            "due": self.due,
            "baseCadenceDays": self.skill.base_cadence_days,
            "effectiveCadenceDays": self.effective_cadence_days,
            "daysSinceCheck": self.days_since_check,
            "lastCheckedAt": self.last_checked_at,
            "lastOutcome": self.last_outcome,
            "consecutiveNoChange": self.consecutive_no_change,
            "referencedTools": list(self.skill.referenced_tools),
            "reasons": list(self.reasons),
        }


def default_roots() -> list[tuple[str, Path]]:
    home = Path.home()
    return [
        ("public", home / "skills"),
        ("personal", home / ".config" / "skills" / "personal"),
        ("private", home / ".config" / "skills" / "private"),
    ]


def default_state_path() -> Path:
    xdg = os.environ.get("XDG_STATE_HOME")
    base = Path(xdg).expanduser() if xdg else Path.home() / ".local" / "state"
    return base / "skill-freshness" / "ledger.json"


def default_mise_lock_path() -> Path:
    return Path.home() / ".config" / "mise" / "mise.lock"


def parse_iso_utc(raw: str) -> dt.datetime:
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    parsed = dt.datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=dt.UTC)
    return parsed.astimezone(dt.UTC)


def format_iso_utc(value: dt.datetime) -> str:
    return value.astimezone(dt.UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def parse_root_specs(specs: list[str] | None) -> list[tuple[str, Path]]:
    if not specs:
        return default_roots()
    out: list[tuple[str, Path]] = []
    for spec in specs:
        if "=" not in spec:
            raise ValueError(f"Expected tier=path for --root, got: {spec}")
        tier, raw_path = spec.split("=", 1)
        clean_tier = tier.strip()
        if not clean_tier:
            raise ValueError(f"Empty tier name in --root: {spec}")
        out.append((clean_tier, Path(raw_path).expanduser()))
    return out


def parse_mise_lock(path: Path | None) -> dict[str, str]:
    if path is None or not path.is_file():
        return {}
    try:
        data = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError):
        return {}
    tools_raw = data.get("tools")
    if not isinstance(tools_raw, dict):
        return {}
    versions: dict[str, str] = {}
    for raw_name, entry in tools_raw.items():
        if not isinstance(raw_name, str):
            continue
        short_name = raw_name.rsplit(":", 1)[-1].rsplit("/", 1)[-1].strip()
        if not short_name or short_name in TOOL_STOPWORDS or len(short_name) < 2:
            continue
        version = _extract_tool_version(entry)
        if version:
            versions[short_name] = version
    return versions


def _extract_tool_version(entry: object) -> str | None:
    if isinstance(entry, dict):
        v = entry.get("version")
        return v if isinstance(v, str) and v else None
    if isinstance(entry, list):
        found = [
            item["version"]
            for item in entry
            if isinstance(item, dict) and isinstance(item.get("version"), str) and item["version"]
        ]
        if found:
            return ",".join(sorted(set(found)))
    return None


def _read_skill_text(skill_dir: Path) -> str:
    chunks: list[str] = []
    skill_md = skill_dir / "SKILL.md"
    if skill_md.is_file():
        chunks.append(skill_md.read_text(encoding="utf-8", errors="replace"))
    refs_dir = skill_dir / "references"
    if refs_dir.is_dir():
        for ref in sorted(refs_dir.glob("*.md")):
            chunks.append(ref.read_text(encoding="utf-8", errors="replace"))
    return "\n".join(chunks)


def _match_tools(text: str, tool_names: list[str]) -> tuple[str, ...]:
    if not tool_names:
        return ()
    matched: list[str] = []
    for name in tool_names:
        pattern = rf"(?<![A-Za-z0-9_-]){re.escape(name)}(?![A-Za-z0-9_-])"
        if re.search(pattern, text):
            matched.append(name)
    return tuple(sorted(matched))


def discover_skills(
    roots: list[tuple[str, Path]],
    mise_tools: dict[str, str],
    tier_filter: str | None = None,
) -> list[SkillInfo]:
    tool_names = sorted(mise_tools.keys())
    found: list[SkillInfo] = []
    seen_keys: set[str] = set()
    for tier, root in roots:
        if tier_filter and tier != tier_filter:
            continue
        if not root.is_dir():
            continue
        for child in sorted(root.iterdir(), key=lambda p: p.name):
            if child.name.startswith(".") or not child.is_dir():
                continue
            if not (child / "SKILL.md").is_file():
                continue
            key = f"{tier}/{child.name}"
            if key in seen_keys:
                continue
            seen_keys.add(key)
            text = _read_skill_text(child)
            refs_tools = _match_tools(text, tool_names)
            has_exec = any((child / sub).is_dir() for sub in ("scripts", "assets"))
            has_refs = (child / "references").is_dir()
            has_banner = bool(SNAPSHOT_BANNER_RE.search(text))
            if has_exec or len(refs_tools) >= 2 or has_banner:
                base_cadence = FAST_CADENCE_DAYS
            elif len(refs_tools) == 1 or has_refs:
                base_cadence = STANDARD_CADENCE_DAYS
            else:
                base_cadence = SLOW_CADENCE_DAYS
            found.append(
                SkillInfo(
                    key=key,
                    tier=tier,
                    name=child.name,
                    path=child,
                    base_cadence_days=base_cadence,
                    referenced_tools=refs_tools,
                    has_executable_surface=has_exec,
                )
            )
    return found


def load_ledger(path: Path) -> dict[str, object]:
    if not path.is_file():
        return {"schemaVersion": SCHEMA_VERSION, "skills": {}}
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Ledger root must be a JSON object: {path}")
    skills = raw.get("skills")
    if not isinstance(skills, dict):
        empty_skills: dict[str, object] = {}
        raw["skills"] = empty_skills
    return raw


def save_ledger(path: Path, ledger: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(ledger, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=".ledger-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.replace(tmp_name, path)
    except BaseException:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def compute_effective_cadence(base_days: int, consecutive_no_change: int) -> int:
    multiplier = 2 ** (max(0, consecutive_no_change) // BACKOFF_STREAK)
    return min(MAX_CADENCE_DAYS, base_days * multiplier)


def load_dream_friction(path: Path | None) -> list[tuple[str, str, dt.datetime | None]]:
    if path is None or not path.is_file():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return []
    obs_list = raw.get("observations") if isinstance(raw, dict) else None
    if not isinstance(obs_list, list):
        return []
    active: list[tuple[str, str, dt.datetime | None]] = []
    for item in obs_list:
        if not isinstance(item, dict):
            continue
        status = str(item.get("status") or "").lower()
        if status not in {"watching", "open", "pending"}:
            continue
        obs_id = str(item.get("id") or "unknown")[:12]
        text = f"{item.get('mechanism') or ''} {item.get('scope') or ''}"
        latest_ts = _latest_evidence_timestamp(item)
        active.append((obs_id, text, latest_ts))
    return active


def _latest_evidence_timestamp(item: dict[str, object]) -> dt.datetime | None:
    evidence = item.get("evidence")
    latest: dt.datetime | None = None
    if isinstance(evidence, list):
        for ev in evidence:
            if not isinstance(ev, dict):
                continue
            raw_ts = ev.get("timestamp")
            if isinstance(raw_ts, str):
                try:
                    parsed = parse_iso_utc(raw_ts)
                except ValueError:
                    continue
                if latest is None or parsed > latest:
                    latest = parsed
    return latest


def _dream_matches_skill(skill: SkillInfo, text: str) -> bool:
    escaped = re.escape(skill.name)
    if "-" in skill.name:
        return bool(re.search(rf"(?<![A-Za-z0-9_-]){escaped}(?![A-Za-z0-9_-])", text))
    # Single-word skill names (architecture, testing, hk, python) collide with
    # everyday prose unless anchored to a path or explicit skill mention.
    anchored = (
        rf"(?:skills/|personal/|private/|public/|@public/|@personal/|@private/){escaped}(?![A-Za-z0-9_-])"
        rf"|(?<![A-Za-z0-9_-]){escaped}/(?:SKILL\.md|references/|scripts/|assets/)"
        rf"|(?<![A-Za-z0-9_-])`?{escaped}`?\s+skill\b"
    )
    return bool(re.search(anchored, text, re.IGNORECASE))


def evaluate_candidates(
    skills: list[SkillInfo],
    ledger: dict[str, object],
    mise_tools: dict[str, str],
    dream_items: list[tuple[str, str, dt.datetime | None]],
    now: dt.datetime,
) -> list[Candidate]:
    ledger_skills_obj = ledger.get("skills")
    ledger_skills = ledger_skills_obj if isinstance(ledger_skills_obj, dict) else {}

    candidates: list[Candidate] = []
    for skill in skills:
        entry_obj = ledger_skills.get(skill.key)
        entry = entry_obj if isinstance(entry_obj, dict) else {}

        raw_checked = entry.get("lastCheckedAt")
        last_checked_str = raw_checked if isinstance(raw_checked, str) else None
        last_checked_dt = parse_iso_utc(last_checked_str) if last_checked_str else None
        last_outcome_raw = entry.get("lastOutcome")
        last_outcome = last_outcome_raw if isinstance(last_outcome_raw, str) else None

        streak_raw = entry.get("consecutiveNoChange")
        streak = streak_raw if isinstance(streak_raw, int) else 0
        effective_cadence = compute_effective_cadence(skill.base_cadence_days, streak)

        reasons: list[str] = []

        # 1. Dream-ledger friction targeting this skill since last check.
        for obs_id, text, ts in dream_items:
            if not _dream_matches_skill(skill, text):
                continue
            if last_checked_dt is not None and ts is not None and ts <= last_checked_dt:
                continue
            reasons.append(f"dream_friction:{obs_id}")

        # 2. mise.lock tool version bumps relative to this skill's recorded tool snapshot.
        recorded_tools_obj = entry.get("lastToolVersions")
        recorded_tools = recorded_tools_obj if isinstance(recorded_tools_obj, dict) else {}
        if last_checked_dt is not None:
            for tool in skill.referenced_tools:
                curr_ver = mise_tools.get(tool)
                prev_ver = recorded_tools.get(tool)
                if curr_ver and isinstance(prev_ver, str) and prev_ver and curr_ver != prev_ver:
                    reasons.append(f"tool_bump:{tool} {prev_ver}->{curr_ver}")

        # 3. Cadence evaluation.
        days_since: int | None
        overdue_ratio: float
        if last_checked_dt is None:
            days_since = None
            overdue_ratio = 1.0
            reasons.append("never_checked")
        else:
            delta_days = max(0, (now - last_checked_dt).days)
            days_since = delta_days
            overdue_ratio = delta_days / max(1, effective_cadence)
            if delta_days >= effective_cadence:
                reasons.append(f"overdue:{delta_days}d/{effective_cadence}d")

        has_event = any(r.startswith(("dream_friction:", "tool_bump:")) for r in reasons)
        is_overdue = any(r.startswith("overdue:") for r in reasons)
        is_never = last_checked_dt is None
        due = has_event or is_overdue or is_never

        # Priority buckets (lower runs first):
        # 0: live event (dream friction or tool bump)
        # 1: overdue checked skill
        # 2: never checked skill
        # 3: not yet due
        if has_event:
            bucket = 0
        elif is_overdue:
            bucket = 1
        elif is_never:
            bucket = 2
        else:
            bucket = 3

        candidates.append(
            Candidate(
                skill=skill,
                due=due,
                priority_bucket=bucket,
                overdue_ratio=overdue_ratio,
                days_since_check=days_since,
                effective_cadence_days=effective_cadence,
                last_checked_at=last_checked_str,
                last_outcome=last_outcome,
                consecutive_no_change=streak,
                reasons=tuple(reasons),
            )
        )

    candidates.sort(
        key=lambda c: (
            c.priority_bucket,
            -sum(1 for r in c.reasons if r.startswith(("dream_friction:", "tool_bump:"))),
            -c.overdue_ratio,
            TIER_RANK.get(c.skill.tier, 99),
            c.skill.base_cadence_days,
            c.skill.key,
        )
    )
    return candidates


def cmd_next(args: argparse.Namespace) -> int:
    roots = parse_root_specs(args.root)
    now = parse_iso_utc(args.now) if args.now else dt.datetime.now(dt.UTC)
    mise_tools = parse_mise_lock(Path(args.mise_lock).expanduser() if args.mise_lock else None)
    dream_items = load_dream_friction(
        Path(args.dream_ledger).expanduser() if args.dream_ledger else None
    )
    skills = discover_skills(roots, mise_tools, tier_filter=args.tier)
    ledger = load_ledger(Path(args.state).expanduser())
    ranked = evaluate_candidates(skills, ledger, mise_tools, dream_items, now)

    selected = [c for c in ranked if (c.due or not args.only_due)][: max(1, args.limit)]

    if args.json:
        payload = {
            "now": format_iso_utc(now),
            "totalSkills": len(skills),
            "totalDue": sum(1 for c in ranked if c.due),
            "due": [c.to_dict() for c in selected],
        }
        print(json.dumps(payload, indent=2))
        return 0

    if not selected:
        print("NONE_DUE")
        return 0

    for item in selected:
        reason_str = ", ".join(item.reasons) if item.reasons else "scheduled_preview"
        print(
            f"{item.skill.key}\t{item.skill.path}\tcadence={item.effective_cadence_days}d\t"
            f"reasons={reason_str}"
        )
    return 0


def cmd_record(args: argparse.Namespace) -> int:
    roots = parse_root_specs(args.root)
    now = parse_iso_utc(args.now) if args.now else dt.datetime.now(dt.UTC)
    now_iso = format_iso_utc(now)
    mise_tools = parse_mise_lock(Path(args.mise_lock).expanduser() if args.mise_lock else None)
    skills_by_key = {s.key: s for s in discover_skills(roots, mise_tools)}

    unknown = [k for k in args.skills if k not in skills_by_key]
    if unknown:
        print(
            f"queue.py record: unknown skill key(s): {', '.join(unknown)}",
            file=sys.stderr,
        )
        return 2

    state_path = Path(args.state).expanduser()
    ledger = load_ledger(state_path)
    ledger["schemaVersion"] = SCHEMA_VERSION
    ledger_skills_obj = ledger.get("skills")
    if not isinstance(ledger_skills_obj, dict):
        empty_skills: dict[str, object] = {}
        ledger_skills_obj = empty_skills
        ledger["skills"] = ledger_skills_obj

    for key in args.skills:
        skill = skills_by_key[key]
        prev_obj = ledger_skills_obj.get(key)
        prev = prev_obj if isinstance(prev_obj, dict) else {}
        prev_streak = prev.get("consecutiveNoChange")
        streak = prev_streak if isinstance(prev_streak, int) else 0
        if args.outcome == "no_change":
            streak += 1
        elif args.outcome in {"auto_fixed", "proposed"}:
            streak = 0

        effective = compute_effective_cadence(skill.base_cadence_days, streak)
        history_obj = prev.get("history")
        history: list[dict[str, str]] = (
            [h for h in history_obj if isinstance(h, dict)] if isinstance(history_obj, list) else []
        )
        entry_record: dict[str, str] = {"at": now_iso, "outcome": args.outcome}
        if args.summary:
            entry_record["summary"] = args.summary
        history.append(entry_record)
        history = history[-HISTORY_LIMIT:]

        tool_snapshot = {
            tool: mise_tools[tool] for tool in skill.referenced_tools if tool in mise_tools
        }
        ledger_skills_obj[key] = {
            "lastCheckedAt": now_iso,
            "lastOutcome": args.outcome,
            "consecutiveNoChange": streak,
            "baseCadenceDays": skill.base_cadence_days,
            "effectiveCadenceDays": effective,
            "lastToolVersions": tool_snapshot,
            "history": history,
        }

    save_ledger(state_path, ledger)
    print(f"Recorded {len(args.skills)} skill(s) as {args.outcome} at {now_iso}")
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    roots = parse_root_specs(args.root)
    now = parse_iso_utc(args.now) if args.now else dt.datetime.now(dt.UTC)
    mise_tools = parse_mise_lock(Path(args.mise_lock).expanduser() if args.mise_lock else None)
    dream_items = load_dream_friction(
        Path(args.dream_ledger).expanduser() if args.dream_ledger else None
    )
    skills = discover_skills(roots, mise_tools, tier_filter=args.tier)
    ledger = load_ledger(Path(args.state).expanduser())
    ranked = evaluate_candidates(skills, ledger, mise_tools, dream_items, now)

    outcome_counts: dict[str, int] = {k: 0 for k in VALID_OUTCOMES}
    never_checked = 0
    for c in ranked:
        if c.last_outcome is None:
            never_checked += 1
        elif c.last_outcome in outcome_counts:
            outcome_counts[c.last_outcome] += 1

    due_list = [c for c in ranked if c.due]
    top_items = due_list[: max(1, args.top)]

    if args.json:
        print(
            json.dumps(
                {
                    "now": format_iso_utc(now),
                    "totalSkills": len(skills),
                    "totalDue": len(due_list),
                    "neverChecked": never_checked,
                    "outcomes": outcome_counts,
                    "nextUp": [c.to_dict() for c in top_items],
                },
                indent=2,
            )
        )
        return 0

    print(
        f"skills={len(skills)} due={len(due_list)} never_checked={never_checked} "
        f"outcomes={json.dumps(outcome_counts, sort_keys=True)}"
    )
    for item in top_items:
        reasons = ", ".join(item.reasons)
        print(f"  - {item.skill.key} ({item.effective_cadence_days}d): {reasons}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="queue.py",
        description="Deterministic priority queue and ledger for skill-freshness runs.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    def add_common(p: argparse.ArgumentParser) -> None:
        p.add_argument(
            "--root",
            action="append",
            help="Override skill root as tier=path (repeatable).",
        )
        p.add_argument(
            "--state",
            default=str(default_state_path()),
            help="Path to the freshness ledger JSON.",
        )
        p.add_argument(
            "--mise-lock",
            default=str(default_mise_lock_path()),
            help="Path to mise.lock for tool-bump detection.",
        )
        p.add_argument(
            "--now",
            help="Override current UTC time (ISO 8601) for deterministic runs.",
        )

    p_next = sub.add_parser("next", help="Select the next skill(s) due for freshness checks.")
    add_common(p_next)
    p_next.add_argument("--limit", type=int, default=1, help="Maximum skills to print.")
    p_next.add_argument(
        "--only-due",
        action="store_true",
        help="Return only skills that are actually due (empty / NONE_DUE otherwise).",
    )
    p_next.add_argument("--tier", choices=tuple(TIER_RANK.keys()), help="Filter to one tier.")
    p_next.add_argument("--dream-ledger", help="Optional dream ledger JSON path.")
    p_next.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_next.set_defaults(func=cmd_next)

    p_rec = sub.add_parser("record", help="Record outcome(s) for one or more skills.")
    add_common(p_rec)
    p_rec.add_argument("skills", nargs="+", help="Skill key(s) as tier/name.")
    p_rec.add_argument(
        "--outcome",
        required=True,
        choices=VALID_OUTCOMES,
        help="Verification outcome.",
    )
    p_rec.add_argument("--summary", help="Short one-line summary of the run.")
    p_rec.set_defaults(func=cmd_record)

    p_stat = sub.add_parser("status", help="Show bounded summary of the freshness queue.")
    add_common(p_stat)
    p_stat.add_argument("--top", type=int, default=10, help="Number of next-up skills to list.")
    p_stat.add_argument("--tier", choices=tuple(TIER_RANK.keys()), help="Filter to one tier.")
    p_stat.add_argument("--dream-ledger", help="Optional dream ledger JSON path.")
    p_stat.add_argument("--json", action="store_true", help="Emit JSON output.")
    p_stat.set_defaults(func=cmd_status)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except ValueError as exc:
        print(f"queue.py: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
