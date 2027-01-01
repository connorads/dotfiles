import json
import subprocess
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-automations.py")


def run_check(
    snapshot: dict[str, object],
    *,
    now_ms: int,
    ledger_spec: tuple[str, str, float] | None = None,
    self_id: str | None = None,
) -> subprocess.CompletedProcess[str]:
    with tempfile.TemporaryDirectory() as tmp:
        snap_path = Path(tmp) / "snapshot.json"
        snap_path.write_text(json.dumps(snapshot))
        cmd = [
            "python3",
            str(SCRIPT),
            "--snapshot",
            str(snap_path),
            "--now-ms",
            str(now_ms),
        ]
        if ledger_spec is not None:
            auto_name, until_val, max_hours = ledger_spec
            ledger_path = Path(tmp) / "ledger.json"
            ledger_path.write_text(
                json.dumps({"lastRun": {"until": until_val, "thread": "thr_test"}})
            )
            cmd.extend(["--ledger-check", f"{auto_name}={ledger_path}:{max_hours}"])
        if self_id:
            cmd.extend(["--self-id", self_id])
        return subprocess.run(cmd, capture_output=True, text=True, check=False)


def test_healthy_self_archived_and_quiet_scripts_emit_nothing() -> None:
    now_ms = 1798826400000
    snapshot: dict[str, object] = {
        "automations": [
            {
                "id": "auto_daily",
                "projectId": "proj_1",
                "name": "Daily capture",
                "enabled": True,
                "nextRunAt": now_ms + 3600_000,
                "runs": [
                    {
                        "id": "arun_1",
                        "status": "skipped",
                        "skipReason": "interrupted: thread thr_abc123 was archived",
                        "threadId": "thr_abc123",
                    }
                ],
            },
            {
                "id": "auto_sync",
                "projectId": "proj_2",
                "name": "Quiet sync",
                "enabled": True,
                "nextRunAt": now_ms + 900_000,
                "runs": [{"id": "arun_2", "status": "skipped", "skipReason": "silent"}],
            },
            {
                "id": "auto_disabled",
                "projectId": "proj_1",
                "name": "Old one-shot",
                "enabled": False,
                "runs": [{"id": "arun_3", "status": "failed", "error": "boom"}],
            },
        ]
    }
    res = run_check(
        snapshot,
        now_ms=now_ms,
        ledger_spec=("Daily capture", "2027-01-01T06:00:00Z", 36),
    )
    assert res.returncode == 0, res.stderr
    assert res.stdout == ""
    assert res.stderr == ""


def test_flags_failed_automation() -> None:
    now_ms = 1798826400000
    snapshot: dict[str, object] = {
        "automations": [
            {
                "id": "auto_review",
                "projectId": "proj_1",
                "name": "Weekly review",
                "enabled": True,
                "nextRunAt": now_ms + 3600_000,
                "runs": [
                    {
                        "id": "arun_fail",
                        "status": "failed",
                        "error": "expired login",
                        "threadId": "thr_bad1",
                    }
                ],
            }
        ]
    }
    res = run_check(snapshot, now_ms=now_ms)
    assert res.returncode == 0
    assert "Weekly review" in res.stdout
    assert "expired login" in res.stdout
    assert "thr_bad1" in res.stdout


def test_flags_stale_ledger_even_when_archived() -> None:
    now_ms = 1798826400000
    snapshot: dict[str, object] = {
        "automations": [
            {
                "id": "auto_daily",
                "projectId": "proj_1",
                "name": "Daily capture",
                "enabled": True,
                "nextRunAt": now_ms + 3600_000,
                "runs": [
                    {
                        "id": "arun_1",
                        "status": "skipped",
                        "skipReason": "interrupted: thread thr_abc123 was archived",
                        "threadId": "thr_abc123",
                    }
                ],
            }
        ]
    }
    res = run_check(
        snapshot,
        now_ms=now_ms,
        ledger_spec=("Daily capture", "2026-12-30T05:00:00Z", 36),
    )
    assert res.returncode == 0
    assert "Daily capture" in res.stdout
    assert "stale" in res.stdout.lower()


def test_flags_overdue_schedule_and_non_archive_interruption() -> None:
    now_ms = 1798826400000
    snapshot: dict[str, object] = {
        "automations": [
            {
                "id": "auto_stuck",
                "projectId": "proj_1",
                "name": "Stuck job",
                "enabled": True,
                "nextRunAt": now_ms - 3 * 3600_000,
                "runs": [{"id": "arun_ok", "status": "succeeded"}],
            },
            {
                "id": "auto_crash",
                "projectId": "proj_1",
                "name": "Crashed job",
                "enabled": True,
                "nextRunAt": now_ms + 3600_000,
                "runs": [
                    {
                        "id": "arun_int",
                        "status": "skipped",
                        "skipReason": "interrupted: provider timeout",
                        "threadId": "thr_crash",
                    }
                ],
            },
        ]
    }
    res = run_check(snapshot, now_ms=now_ms)
    assert res.returncode == 0
    assert "Stuck job" in res.stdout
    assert "Crashed job" in res.stdout
    assert "provider timeout" in res.stdout


def test_skips_self_automation_id() -> None:
    now_ms = 1798826400000
    snapshot: dict[str, object] = {
        "automations": [
            {
                "id": "auto_self",
                "projectId": "proj_1",
                "name": "Automation liveness watchdog",
                "enabled": True,
                "nextRunAt": now_ms - 5 * 3600_000,
                "runs": [{"id": "arun_self", "status": "failed", "error": "previous timeout"}],
            }
        ]
    }
    res = run_check(snapshot, now_ms=now_ms, self_id="auto_self")
    assert res.returncode == 0
    assert res.stdout == ""


def test_seed_failure_mode_proves_alert_path() -> None:
    res = subprocess.run(
        ["python3", str(SCRIPT), "--seed-failure"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert res.returncode == 0
    assert "SEEDED_FAILURE" in res.stdout
