#!/usr/bin/env python3
"""Quiet liveness watchdog for enabled BB automations.

Prints nothing and exits 0 when every enabled automation is healthy.
Prints a concise Markdown alert table when an enabled automation fails,
stalls past its schedule, hits a non-archive interruption, or fails an
optional JSON ledger freshness check (--ledger-check name=path:max_hours).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

SELF_ARCHIVE_RE = re.compile(r"^interrupted:\s*thread\s+thr_[a-z0-9]+\s+was archived$")
OVERDUE_MS = 2 * 3600 * 1000


def run_bb_json(args: list[str]) -> object:
    env = dict(os.environ)
    home = Path.home()
    extra = [
        str(home / ".bb" / "bin"),
        str(home / ".local" / "share" / "mise" / "shims"),
        "/opt/homebrew/bin",
    ]
    env["PATH"] = ":".join([*extra, env.get("PATH", "")])
    proc = subprocess.run(
        ["bb", *args, "--json"], capture_output=True, text=True, env=env, check=True
    )
    return json.loads(proc.stdout)


def collect_live_snapshot() -> dict[str, object]:
    raw_projects = run_bb_json(["project", "list", "--include-personal"])
    projects = raw_projects if isinstance(raw_projects, list) else []
    automations: list[dict[str, object]] = []
    for project in projects:
        if not isinstance(project, dict):
            continue
        pid = project.get("id")
        if not isinstance(pid, str) or not pid:
            continue
        raw_items = run_bb_json(["automation", "list", "--project", pid])
        if isinstance(raw_items, list):
            items = raw_items
        elif isinstance(raw_items, dict) and isinstance(raw_items.get("automations"), list):
            items = raw_items["automations"]
        else:
            items = []
        for auto in items:
            if not isinstance(auto, dict) or not auto.get("enabled"):
                continue
            aid = auto.get("id")
            if not isinstance(aid, str) or not aid:
                continue
            runs_raw = run_bb_json(["automation", "runs", aid, "--project", pid, "--limit", "5"])
            if isinstance(runs_raw, dict) and isinstance(runs_raw.get("runs"), list):
                runs: list[object] = runs_raw["runs"]
            elif isinstance(runs_raw, list):
                runs = runs_raw
            else:
                runs = []
            entry: dict[str, object] = dict(auto)
            entry["runs"] = runs
            automations.append(entry)
    return {"automations": automations}


def parse_iso_ms(value: str) -> int | None:
    try:
        parsed = dt.datetime.fromisoformat(value)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.UTC)
        return int(parsed.timestamp() * 1000)
    except ValueError:
        return None


def parse_ledger_checks(specs: list[str]) -> dict[str, tuple[Path, float]]:
    checks: dict[str, tuple[Path, float]] = {}
    for spec in specs:
        if "=" not in spec or ":" not in spec:
            raise ValueError(f"Invalid --ledger-check spec (expected name=path:hours): {spec}")
        name, rest = spec.split("=", 1)
        path_str, hours_str = rest.rsplit(":", 1)
        checks[name.strip().lower()] = (Path(path_str).expanduser(), float(hours_str))
    return checks


def check_ledger_freshness(ledger_path: Path, max_hours: float, now_ms: int) -> str | None:
    if not ledger_path.exists():
        return f"ledger missing at {ledger_path}"
    try:
        data = json.loads(ledger_path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        return f"ledger unreadable: {exc}"
    last_run = data.get("lastRun") if isinstance(data, dict) else None
    until = last_run.get("until") if isinstance(last_run, dict) else None
    if not isinstance(until, str):
        return "ledger missing lastRun.until"
    until_ms = parse_iso_ms(until)
    if until_ms is None:
        return f"ledger unparseable lastRun.until={until}"
    age_hours = (now_ms - until_ms) / 3_600_000.0
    if age_hours > max_hours:
        return f"ledger stale ({age_hours:.1f}h old, lastRun.until={until})"
    return None


def evaluate(
    snapshot: dict[str, object],
    *,
    now_ms: int,
    ledger_checks: dict[str, tuple[Path, float]],
    self_id: str | None = None,
) -> list[dict[str, str]]:
    alerts: list[dict[str, str]] = []
    raw_automations = snapshot.get("automations")
    automations = raw_automations if isinstance(raw_automations, list) else []
    for auto in automations:
        if not isinstance(auto, dict) or not auto.get("enabled"):
            continue
        aid = str(auto.get("id", ""))
        if self_id and aid == self_id:
            continue
        name = str(auto.get("name", aid))
        pid = str(auto.get("projectId", ""))
        raw_runs = auto.get("runs")
        runs = [r for r in raw_runs if isinstance(r, dict)] if isinstance(raw_runs, list) else []
        latest = runs[0] if runs else None

        reasons: list[str] = []
        thread_id = str((latest or {}).get("threadId") or auto.get("lastRunThreadId") or "-")

        if latest:
            status = str(latest.get("status") or "")
            skip_reason = str(latest.get("skipReason") or "")
            error = latest.get("error")
            exit_code = latest.get("exitCode")
            if status == "failed" or error or (exit_code not in (None, 0)):
                fail_count = sum(1 for r in runs if r.get("status") == "failed")
                detail = (
                    str(error)
                    if error
                    else (f"exit={exit_code}" if exit_code not in (None, 0) else status)
                )
                reasons.append(f"failed ({fail_count}/{len(runs)} recent): {detail}")
            elif (
                status == "skipped"
                and skip_reason.startswith("interrupted")
                and not SELF_ARCHIVE_RE.match(skip_reason)
            ):
                reasons.append(f"interrupted: {skip_reason}")

        next_run_at = auto.get("nextRunAt")
        if isinstance(next_run_at, (int, float)) and (now_ms - next_run_at) > OVERDUE_MS:
            overdue_h = (now_ms - next_run_at) / 3_600_000.0
            reasons.append(f"schedule overdue by {overdue_h:.1f}h")

        check = ledger_checks.get(name.lower())
        if check is not None:
            stale = check_ledger_freshness(check[0], check[1], now_ms)
            if stale:
                reasons.append(stale)

        if reasons:
            alerts.append(
                {
                    "id": aid,
                    "project": pid,
                    "name": name,
                    "thread": thread_id,
                    "reason": "; ".join(reasons),
                }
            )
    return alerts


def format_alerts(alerts: list[dict[str, str]]) -> str:
    lines = ["BB automation liveness alert:", ""]
    lines.append("| Automation | ID | Thread | Issue |")
    lines.append("| --- | --- | --- | --- |")
    for a in alerts:
        lines.append(f"| {a['name']} | `{a['id']}` | `{a['thread']}` | {a['reason']} |")
    return "\n".join(lines) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Check liveness of enabled BB automations.")
    parser.add_argument(
        "--snapshot", type=Path, help="Read pre-collected JSON snapshot (for tests)"
    )
    parser.add_argument("--now-ms", type=int, default=int(time.time() * 1000))
    parser.add_argument(
        "--ledger-check",
        action="append",
        default=[],
        help="Optional freshness check in form 'Automation Name=/path/to/ledger.json:max_hours'",
    )
    parser.add_argument("--self-id", default=os.environ.get("BB_AUTOMATION_ID"))
    parser.add_argument(
        "--seed-failure",
        action="store_true",
        help="Emit one synthetic failure to test alerting",
    )
    args = parser.parse_args()

    if args.seed_failure:
        alerts = [
            {
                "id": "auto_seeded_test",
                "project": "proj_test",
                "name": "SEEDED_FAILURE",
                "thread": "-",
                "reason": "synthetic liveness probe",
            }
        ]
        sys.stdout.write(format_alerts(alerts))
        return 0

    ledger_checks = parse_ledger_checks(args.ledger_check)
    snapshot = json.loads(args.snapshot.read_text()) if args.snapshot else collect_live_snapshot()
    alerts = evaluate(
        snapshot, now_ms=args.now_ms, ledger_checks=ledger_checks, self_id=args.self_id
    )
    if alerts:
        sys.stdout.write(format_alerts(alerts))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
