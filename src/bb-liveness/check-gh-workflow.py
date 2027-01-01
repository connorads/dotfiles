#!/usr/bin/env python3
"""Quiet watchdog for failed or cancelled GitHub Actions workflow runs.

Prints nothing and exits 0 when the latest completed run on the target branch
succeeded or was already alerted. Prints a concise alert and optionally sends
a BB push notification once per failed, cancelled, or timed-out run.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

FAIL_CONCLUSIONS = frozenset({"failure", "cancelled", "timed_out", "action_required"})


def augmented_env() -> dict[str, str]:
    env = dict(os.environ)
    home = Path.home()
    extra = [
        str(home / ".bb" / "bin"),
        str(home / ".local" / "share" / "mise" / "shims"),
        "/opt/homebrew/bin",
    ]
    env["PATH"] = ":".join([*extra, env.get("PATH", "")])
    return env


def run_json(cmd: list[str]) -> object:
    proc = subprocess.run(cmd, capture_output=True, text=True, env=augmented_env(), check=True)
    return json.loads(proc.stdout)


def load_state(path: Path) -> dict[str, object]:
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_state(path: Path, data: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def extract_failed_step(jobs_payload: object) -> str | None:
    if not isinstance(jobs_payload, dict):
        return None
    jobs = jobs_payload.get("jobs")
    if not isinstance(jobs, list):
        return None
    for job in jobs:
        if not isinstance(job, dict):
            continue
        steps = job.get("steps")
        if isinstance(steps, list):
            for step in steps:
                if isinstance(step, dict) and step.get("conclusion") in FAIL_CONCLUSIONS:
                    name = step.get("name")
                    if isinstance(name, str) and name:
                        return name
        if job.get("conclusion") in FAIL_CONCLUSIONS:
            jname = job.get("name")
            if isinstance(jname, str) and jname:
                return jname
    return None


def latest_completed_run(runs: object) -> dict[str, object] | None:
    if not isinstance(runs, list):
        return None
    for run in runs:
        if not isinstance(run, dict):
            continue
        if run.get("status") == "completed":
            return run
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Alert once on failed GitHub Actions workflow runs."
    )
    parser.add_argument("--repo", required=True, help="owner/repo")
    parser.add_argument(
        "--workflow", required=True, help="Workflow filename or ID (e.g. deploy.yml)"
    )
    parser.add_argument("--branch", default="main")
    parser.add_argument(
        "--state",
        type=Path,
        required=True,
        help="State file tracking last alerted run ID",
    )
    parser.add_argument("--gh", default="gh")
    parser.add_argument("--bb", default=os.environ.get("BB_CLI") or "bb")
    parser.add_argument(
        "--notify-bb",
        action="store_true",
        help="Send a BB push notification on new failure",
    )
    parser.add_argument(
        "--runs-json", type=Path, default=None, help="Read run list from file (tests)"
    )
    parser.add_argument(
        "--jobs-json",
        type=Path,
        default=None,
        help="Read job details from file (tests)",
    )
    args = parser.parse_args(argv)

    if args.runs_json is not None:
        runs = json.loads(args.runs_json.read_text(encoding="utf-8"))
    else:
        runs = run_json(
            [
                args.gh,
                "run",
                "list",
                "-R",
                args.repo,
                "--workflow",
                args.workflow,
                "--branch",
                args.branch,
                "--limit",
                "10",
                "--json",
                "databaseId,status,conclusion,headSha,createdAt,url,event,displayTitle",
            ]
        )

    latest = latest_completed_run(runs)
    if latest is None:
        return 0

    run_id = latest.get("databaseId")
    conclusion = str(latest.get("conclusion") or "")
    state = load_state(args.state)

    if conclusion not in FAIL_CONCLUSIONS:
        if state.get("lastAlertedRunId") is not None or state.get("lastHealthyRunId") != run_id:
            save_state(args.state, {"lastAlertedRunId": None, "lastHealthyRunId": run_id})
        return 0

    if state.get("lastAlertedRunId") == run_id:
        return 0

    failed_step: str | None = None
    if args.jobs_json is not None:
        failed_step = extract_failed_step(json.loads(args.jobs_json.read_text(encoding="utf-8")))
    elif isinstance(run_id, int):
        try:
            jobs = run_json(
                [args.gh, "run", "view", str(run_id), "-R", args.repo, "--json", "jobs"]
            )
            failed_step = extract_failed_step(jobs)
        except subprocess.CalledProcessError:
            failed_step = None

    sha = str(latest.get("headSha") or "")[:7]
    url = str(latest.get("url") or "")
    event = str(latest.get("event") or "")
    step_note = f" at step `{failed_step}`" if failed_step else ""
    summary = (
        f"{args.repo} {args.workflow} ({args.branch}, {event}) {conclusion}{step_note} "
        f"on `{sha}` (run {run_id}): {url}"
    )

    if args.notify_bb:
        notify = subprocess.run(
            [
                args.bb,
                "push-notifications",
                "send",
                "--title",
                f"{args.repo} {args.workflow} {conclusion}",
                "--body",
                summary,
                "--json",
            ],
            capture_output=True,
            text=True,
            env=augmented_env(),
            check=False,
        )
        if notify.returncode != 0:
            print(
                f"warning: push notification failed: {(notify.stderr or notify.stdout).strip()}",
                file=sys.stderr,
            )

    save_state(
        args.state,
        {
            "lastAlertedRunId": run_id,
            "lastHealthyRunId": state.get("lastHealthyRunId"),
            "conclusion": conclusion,
            "failedStep": failed_step,
        },
    )
    sys.stdout.write(summary + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
