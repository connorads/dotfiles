#!/usr/bin/env python3
"""Layer 3 monthly loop health scorecard.

Reads local git repos, JSON ledgers, and BB's SQLite database (read-only) to
summarise 30-day loop effectiveness, Tier 1 cleanliness, human attention hours,
and candidate loops to prune. Optionally saves a JSON snapshot and compares
against a prior baseline snapshot.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

MS_PER_DAY = 86_400_000
ENTRY_DATE_RE = re.compile(
    r"\*\*When\.\*\*\s*(\d{4}-\d{2}-\d{2})|\*\*Date:\*\*\s*(\d{4}-\d{2}-\d{2})|date:\s*(\d{4}-\d{2}-\d{2})|\((\d{4}-\d{2}-\d{2})\)"
)
AUTOMATION_PREFIXES = ("[bb automation due:", "[bb message from ", "Code Mode run ")


def parse_iso_ms(value: str) -> int | None:
    try:
        parsed = dt.datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.UTC)
        return int(parsed.timestamp() * 1000)
    except ValueError:
        return None


def parse_repo_specs(specs: list[str]) -> list[tuple[str, Path]]:
    out: list[tuple[str, Path]] = []
    for spec in specs:
        if "=" not in spec:
            raise ValueError(f"Expected label=/path for --git-repo, got: {spec}")
        label, raw_path = spec.split("=", 1)
        out.append((label.strip(), Path(raw_path).expanduser()))
    return out


def collect_git_metrics(label: str, repo: Path, since_iso: str) -> dict[str, object]:
    if not (repo / ".git").exists() and not (repo / "HEAD").exists():
        return {"label": label, "present": False, "commits": 0, "reverts": 0}
    proc = subprocess.run(
        ["git", "-C", str(repo), "log", f"--since={since_iso}", "--format=%s"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return {"label": label, "present": False, "commits": 0, "reverts": 0}
    subjects = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    reverts = sum(1 for s in subjects if re.search(r"\brevert\b", s, re.IGNORECASE))
    return {
        "label": label,
        "present": True,
        "commits": len(subjects),
        "reverts": reverts,
    }


def collect_dream_metrics(ledger_path: Path | None) -> dict[str, object]:
    if ledger_path is None or not ledger_path.is_file():
        return {"present": False}
    audit_bin = ledger_path.parent / "dream-audit"
    if audit_bin.is_file() and os.access(audit_bin, os.X_OK):
        proc = subprocess.run(
            [str(audit_bin), "--ledger", str(ledger_path), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode == 0:
            try:
                audited = json.loads(proc.stdout)
                if isinstance(audited, dict):
                    outcomes = (
                        audited.get("outcomes") if isinstance(audited.get("outcomes"), dict) else {}
                    )
                    return {
                        "present": True,
                        "applied": len(audited.get("applied") or []),
                        "improved": int(outcomes.get("improved") or 0),
                        "recurred": int(outcomes.get("recurred") or 0),
                        "twoStrike": len(audited.get("escalate_from_prose") or []),
                        "watching": len(audited.get("watching") or []),
                        "rejected": len(audited.get("rejected") or []),
                    }
            except json.JSONDecodeError:
                pass
    data = json.loads(ledger_path.read_text(encoding="utf-8"))
    obs = data.get("observations") if isinstance(data, dict) else []
    if not isinstance(obs, list):
        obs = []
    applied = [o for o in obs if isinstance(o, dict) and o.get("status") == "applied"]
    watching = [o for o in obs if isinstance(o, dict) and o.get("status") == "watching"]
    rejected = [o for o in obs if isinstance(o, dict) and o.get("status") == "rejected"]

    two_strike = 0
    recurred = 0
    improved = 0
    for item in applied:
        scope = str(item.get("scope") or "")
        decision = item.get("decision") if isinstance(item.get("decision"), dict) else {}
        dec_ms = parse_iso_ms(str(decision.get("at") or ""))
        post_threads: set[str] = set()
        ev_list = item.get("evidence")
        if isinstance(ev_list, list) and dec_ms is not None:
            for ev in ev_list:
                if not isinstance(ev, dict):
                    continue
                ev_ms = parse_iso_ms(str(ev.get("at") or ""))
                thread = str(ev.get("thread") or "")
                summary = str(ev.get("summary") or "").lower()
                if ev_ms is not None and ev_ms > dec_ms and thread and "succeed" not in summary:
                    post_threads.add(thread)
        has_recur = bool(re.search(r"\brecur", scope, re.IGNORECASE)) or bool(post_threads)
        if has_recur:
            recurred += 1
        elif re.search(r"\b(improved|closed)\b", scope, re.IGNORECASE):
            improved += 1
        if len(post_threads) >= 2 or len(re.findall(r"\brecur", scope, re.IGNORECASE)) >= 2:
            two_strike += 1

    return {
        "present": True,
        "applied": len(applied),
        "improved": improved,
        "recurred": recurred,
        "twoStrike": two_strike,
        "watching": len(watching),
        "rejected": len(rejected),
    }


def collect_voice_metrics(voice_repo: Path | None, cutoff_date: str) -> dict[str, object]:
    if voice_repo is None or not voice_repo.is_dir():
        return {"present": False}
    core_path = voice_repo / "plugins" / "voice" / "skills" / "voice" / "references" / "core.md"
    core_bytes = core_path.stat().st_size if core_path.is_file() else 0
    inbox_dir = voice_repo / "feedback" / "inbox"
    inbox_waiting = (
        sum(1 for p in inbox_dir.iterdir() if p.is_file() and p.suffix == ".md")
        if inbox_dir.is_dir()
        else 0
    )
    log_dir = voice_repo / "feedback" / "log"
    total_logged = 0
    recent_logged = 0
    if log_dir.is_dir():
        for md in sorted(log_dir.glob("*.md")):
            text = md.read_text(encoding="utf-8")
            sections = re.split(r"(?m)^(?=###\s+F\d+\b)", text)
            for section in sections:
                if not re.match(r"^###\s+F\d+\b", section):
                    continue
                total_logged += 1
                m = ENTRY_DATE_RE.search(section[:400])
                date_str = next((g for g in m.groups() if g), "") if m else ""
                if date_str and date_str >= cutoff_date:
                    recent_logged += 1
    return {
        "present": True,
        "coreBytes": core_bytes,
        "inboxWaiting": inbox_waiting,
        "totalLogged": total_logged,
        "recentLogged": recent_logged,
    }


def collect_lexicon_metrics(
    lexicon_repo: Path | None, hex_history: Path | None, cutoff_ms: int
) -> dict[str, object]:
    if lexicon_repo is None or not lexicon_repo.is_dir():
        return {"present": False}
    vocab_path = lexicon_repo / "vocabulary.json"
    terms = 0
    replacements = 0
    if vocab_path.is_file():
        vdata = json.loads(vocab_path.read_text(encoding="utf-8"))
        terms = len(vdata.get("terms") or []) if isinstance(vdata, dict) else 0
        replacements = len(vdata.get("replacements") or []) if isinstance(vdata, dict) else 0
    rejected_path = lexicon_repo / "rejected.json"
    rejected_count = 0
    if rejected_path.is_file():
        rdata = json.loads(rejected_path.read_text(encoding="utf-8"))
        if isinstance(rdata, dict) and isinstance(rdata.get("entries"), list):
            rejected_count = len(rdata["entries"])
    dictations = None
    if hex_history is not None and hex_history.is_file():
        try:
            hdata = json.loads(hex_history.read_text(encoding="utf-8"))
            entries = hdata.get("entries") if isinstance(hdata, dict) else []
            if isinstance(entries, list):
                count = 0
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    ts = entry.get("timestamp_ms")
                    if ts is None:
                        ts = entry.get("timestamp")
                    ts_ms: int | None = None
                    if isinstance(ts, (int, float)):
                        ts_ms = int(ts * 1000) if ts < 10_000_000_000 else int(ts)
                    elif isinstance(ts, str):
                        ts_ms = parse_iso_ms(ts)
                    if ts_ms is not None and ts_ms >= cutoff_ms:
                        count += 1
                dictations = count
        except (OSError, json.JSONDecodeError):
            dictations = None
    return {
        "present": True,
        "terms": terms,
        "replacements": replacements,
        "rejected": rejected_count,
        "dictations30d": dictations,
    }


def extract_prompt_text(raw_input: str) -> str:
    try:
        parsed = json.loads(raw_input)
    except json.JSONDecodeError:
        return raw_input
    if isinstance(parsed, list):
        parts = [str(item.get("text", "")) for item in parsed if isinstance(item, dict)]
        return " ".join(parts).strip()
    return str(parsed)


def collect_attention_metrics(bb_db: Path | None, cutoff_ms: int, now_ms: int) -> dict[str, object]:
    if bb_db is None or not bb_db.is_file():
        return {"present": False}
    conn = sqlite3.connect(f"file:{bb_db}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            """
            SELECT p.created_at, p.input
            FROM prompt_history_entries p
            JOIN threads t ON t.id = p.thread_id
            WHERE p.created_at >= ? AND p.created_at <= ?
              AND t.parent_thread_id IS NULL
              AND t.origin_plugin_id IS NULL
              AND t.visibility = 'visible'
            """,
            (cutoff_ms, now_ms),
        ).fetchall()
    finally:
        conn.close()

    total = 0
    late_night = 0
    after_one_days: set[str] = set()
    for created_at, raw_input in rows:
        text = extract_prompt_text(str(raw_input or ""))
        if any(text.startswith(prefix) for prefix in AUTOMATION_PREFIXES):
            continue
        total += 1
        local_dt = dt.datetime.fromtimestamp(int(created_at) / 1000.0).astimezone()
        if 0 <= local_dt.hour < 4:
            late_night += 1
        if 1 <= local_dt.hour < 5:
            after_one_days.add(local_dt.strftime("%Y-%m-%d"))

    late_pct = round((late_night / total) * 100.0, 1) if total else 0.0
    return {
        "present": True,
        "prompts": total,
        "lateNightPrompts": late_night,
        "lateNightPct": late_pct,
        "activeNightsAfter01": len(after_one_days),
    }


def collect_automation_pruning(
    bb_bin: str | None, cutoff_ms: int, skip_live: bool
) -> dict[str, object]:
    if skip_live or not bb_bin:
        return {"present": False, "enabled": 0, "zeroRun": []}
    env = dict(os.environ)
    home = Path.home()
    extra = [
        str(home / ".bb" / "bin"),
        str(home / ".local" / "share" / "mise" / "shims"),
        "/opt/homebrew/bin",
    ]
    env["PATH"] = ":".join([*extra, env.get("PATH", "")])
    proc = subprocess.run(
        [bb_bin, "project", "list", "--include-personal", "--json"],
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        return {"present": False, "enabled": 0, "zeroRun": []}
    projects = json.loads(proc.stdout)
    enabled = 0
    zero_run: list[str] = []
    for proj in projects if isinstance(projects, list) else []:
        pid = proj.get("id") if isinstance(proj, dict) else None
        if not pid:
            continue
        aproc = subprocess.run(
            [bb_bin, "automation", "list", "--project", pid, "--json"],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        if aproc.returncode != 0:
            continue
        raw = json.loads(aproc.stdout)
        items = raw if isinstance(raw, list) else (raw.get("automations") or [])
        for auto in items:
            if not isinstance(auto, dict) or not auto.get("enabled"):
                continue
            enabled += 1
            created_at = auto.get("createdAt")
            last_run_at = auto.get("lastRunAt")
            # Only nominate automations older than 7 days that never ran in the window.
            if (
                isinstance(created_at, (int, float))
                and created_at < (cutoff_ms + 23 * MS_PER_DAY)
                and (not isinstance(last_run_at, (int, float)) or last_run_at < cutoff_ms)
            ):
                zero_run.append(f"{auto.get('name')} ({auto.get('id')})")
    return {"present": True, "enabled": enabled, "zeroRun": zero_run}


def fmt_delta(current: object, prev: object, suffix: str = "") -> str:
    if not isinstance(current, (int, float)):
        return "-"
    if not isinstance(prev, (int, float)):
        return f"{current}{suffix}"
    diff: float | int = (
        round(current - prev, 1)
        if isinstance(current, float) or isinstance(prev, float)
        else current - prev
    )
    sign = "+" if diff > 0 else ""
    return f"{current}{suffix} ({sign}{diff}{suffix})"


def render_markdown(snap: dict[str, object], prev: dict[str, object] | None) -> str:
    date_label = str(snap.get("generatedDate", ""))
    window_days = int(snap.get("windowDays", 30))
    prev_date = str(prev.get("generatedDate", "")) if isinstance(prev, dict) else None
    header = f"# Monthly Loop Health Scorecard ({date_label})"
    subtitle = (
        f"Rolling {window_days}-day window compared against {prev_date}."
        if prev_date
        else f"Rolling {window_days}-day baseline captured on {date_label}."
    )
    lines = [header, "", subtitle, ""]

    dream = snap.get("dream") if isinstance(snap.get("dream"), dict) else {}
    p_dream = (
        prev.get("dream") if isinstance(prev, dict) and isinstance(prev.get("dream"), dict) else {}
    )
    voice = snap.get("voice") if isinstance(snap.get("voice"), dict) else {}
    p_voice = (
        prev.get("voice") if isinstance(prev, dict) and isinstance(prev.get("voice"), dict) else {}
    )
    lex = snap.get("lexicon") if isinstance(snap.get("lexicon"), dict) else {}
    p_lex = (
        prev.get("lexicon")
        if isinstance(prev, dict) and isinstance(prev.get("lexicon"), dict)
        else {}
    )
    attn = snap.get("attention") if isinstance(snap.get("attention"), dict) else {}
    p_attn = (
        prev.get("attention")
        if isinstance(prev, dict) and isinstance(prev.get("attention"), dict)
        else {}
    )

    lines.append("## 1. Repeat mistakes and loop state")
    lines.append("")
    lines.append("| Signal | Value |")
    lines.append("| --- | --- |")
    if dream.get("present"):
        lines.append(
            f"| Dream 2-strike escalations | {fmt_delta(dream.get('twoStrike'), p_dream.get('twoStrike'))} |"
        )
        lines.append(
            f"| Dream applied (improved / recurred) | {dream.get('applied')} ({dream.get('improved')} / {dream.get('recurred')}) |"
        )
        lines.append(
            f"| Dream watching / rejected | {dream.get('watching')} / {dream.get('rejected')} |"
        )
    if voice.get("present"):
        lines.append(
            f"| Voice logged entries (30d / total) | {fmt_delta(voice.get('recentLogged'), p_voice.get('recentLogged'))} / {voice.get('totalLogged')} |"
        )
        lines.append(
            f"| Voice core.md bytes (cap 36,206) | {fmt_delta(voice.get('coreBytes'), p_voice.get('coreBytes'))} |"
        )
    if lex.get("present"):
        lines.append(
            f"| Lexicon slots / rejections | {lex.get('terms')}/64 / {fmt_delta(lex.get('rejected'), p_lex.get('rejected'))} |"
        )
        if lex.get("dictations30d") is not None:
            lines.append(f"| Hex dictations (30d) | {lex.get('dictations30d')} |")

    repos = snap.get("repos") if isinstance(snap.get("repos"), list) else []
    if repos:
        lines.extend(["", "## 2. Tier 1 cleanliness (commits vs reverts)", ""])
        lines.append("| Repo | Commits (30d) | Reverts (30d) |")
        lines.append("| --- | ---: | ---: |")
        for r in repos:
            if isinstance(r, dict) and r.get("present"):
                lines.append(f"| {r['label']} | {r['commits']} | {r['reverts']} |")

    if attn.get("present"):
        lines.extend(["", "## 3. Human attention and stopping difficulty", ""])
        lines.append("| Measure | Value |")
        lines.append("| --- | --- |")
        lines.append(
            f"| User prompts (30d) | {fmt_delta(attn.get('prompts'), p_attn.get('prompts'))} |"
        )
        lines.append(
            f"| Prompts 00:00-04:00 local | {fmt_delta(attn.get('lateNightPct'), p_attn.get('lateNightPct'), '%')} |"
        )
        lines.append(
            f"| Active nights after 01:00 | {fmt_delta(attn.get('activeNightsAfter01'), p_attn.get('activeNightsAfter01'))} |"
        )

    autos = snap.get("automations") if isinstance(snap.get("automations"), dict) else {}
    if autos.get("present"):
        lines.extend(["", "## 4. Prune candidates", ""])
        lines.append(f"Enabled automations checked: {autos.get('enabled')}.")
        zero = autos.get("zeroRun") if isinstance(autos.get("zeroRun"), list) else []
        if zero:
            for item in zero:
                lines.append(f"- Zero runs in {window_days}d: {item}")
        else:
            lines.append("- None stalled with zero runs.")

    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Generate monthly Layer 3 loop health scorecard.")
    p.add_argument("--window-days", type=int, default=30)
    p.add_argument("--now-ms", type=int, default=int(time.time() * 1000))
    p.add_argument("--bb-db", type=Path, default=None)
    p.add_argument("--dream-ledger", type=Path, default=None)
    p.add_argument("--voice-repo", type=Path, default=None)
    p.add_argument("--lexicon-repo", type=Path, default=None)
    p.add_argument("--hex-history", type=Path, default=None)
    p.add_argument("--git-repo", action="append", default=[], help="label=/path (repeatable)")
    p.add_argument("--bb-bin", default="bb")
    p.add_argument("--skip-live-bb", action="store_true")
    p.add_argument("--compare", type=Path, default=None)
    p.add_argument("--write-snapshot", type=Path, default=None)
    p.add_argument("--json", action="store_true", dest="as_json")
    args = p.parse_args(argv)

    now_ms = args.now_ms
    cutoff_ms = now_ms - args.window_days * MS_PER_DAY
    now_dt = dt.datetime.fromtimestamp(now_ms / 1000.0, tz=dt.UTC)
    cutoff_dt = dt.datetime.fromtimestamp(cutoff_ms / 1000.0, tz=dt.UTC)

    repo_specs = parse_repo_specs(args.git_repo)
    repos = [
        collect_git_metrics(label, path, cutoff_dt.strftime("%Y-%m-%d"))
        for label, path in repo_specs
    ]

    snapshot: dict[str, object] = {
        "schemaVersion": 1,
        "generatedAtMs": now_ms,
        "generatedDate": now_dt.strftime("%Y-%m-%d"),
        "windowDays": args.window_days,
        "dream": collect_dream_metrics(args.dream_ledger),
        "voice": collect_voice_metrics(args.voice_repo, cutoff_dt.strftime("%Y-%m-%d")),
        "lexicon": collect_lexicon_metrics(args.lexicon_repo, args.hex_history, cutoff_ms),
        "repos": repos,
        "attention": collect_attention_metrics(args.bb_db, cutoff_ms, now_ms),
        "automations": collect_automation_pruning(args.bb_bin, cutoff_ms, args.skip_live_bb),
    }

    prev: dict[str, object] | None = None
    if args.compare and args.compare.is_file():
        loaded = json.loads(args.compare.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            prev = loaded

    if args.write_snapshot:
        args.write_snapshot.parent.mkdir(parents=True, exist_ok=True)
        args.write_snapshot.write_text(json.dumps(snapshot, indent=2) + "\n", encoding="utf-8")

    if args.as_json:
        sys.stdout.write(json.dumps(snapshot, indent=2) + "\n")
    else:
        sys.stdout.write(render_markdown(snapshot, prev))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
