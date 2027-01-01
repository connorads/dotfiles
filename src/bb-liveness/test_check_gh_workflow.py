import json
import stat
import subprocess
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).with_name("check-gh-workflow.py")


def make_fake_bb(bin_path: Path, log_path: Path) -> None:
    bin_path.write_text(
        f"#!/usr/bin/env python3\nimport json, sys\n"
        f"with open({str(log_path)!r}, 'a') as f: f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
        f"print(json.dumps({{'ok': True}}))\n",
        encoding="utf-8",
    )
    bin_path.chmod(bin_path.stat().st_mode | stat.S_IEXEC)


def test_healthy_run_is_silent_and_clears_alert_state() -> None:
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        runs = tmp / "runs.json"
        runs.write_text(
            json.dumps(
                [
                    {
                        "databaseId": 200,
                        "status": "completed",
                        "conclusion": "success",
                        "headSha": "abcdef1234567",
                        "event": "workflow_dispatch",
                        "url": "https://example.com/runs/200",
                    }
                ]
            )
        )
        state = tmp / "state.json"
        state.write_text(json.dumps({"lastAlertedRunId": 199}))
        proc = subprocess.run(
            [
                "python3",
                str(SCRIPT),
                "--repo",
                "org/app",
                "--workflow",
                "deploy.yml",
                "--state",
                str(state),
                "--runs-json",
                str(runs),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout == ""
        saved = json.loads(state.read_text())
        assert saved["lastAlertedRunId"] is None
        assert saved["lastHealthyRunId"] == 200


def test_failed_run_alerts_once_notifies_and_deduplicates() -> None:
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        runs = tmp / "runs.json"
        runs.write_text(
            json.dumps(
                [
                    {
                        "databaseId": 202,
                        "status": "in_progress",
                        "conclusion": None,
                        "headSha": "9999999999999",
                        "event": "push",
                        "url": "https://example.com/runs/202",
                    },
                    {
                        "databaseId": 201,
                        "status": "completed",
                        "conclusion": "failure",
                        "headSha": "1234567890abc",
                        "event": "workflow_dispatch",
                        "url": "https://example.com/runs/201",
                    },
                ]
            )
        )
        jobs = tmp / "jobs.json"
        jobs.write_text(
            json.dumps(
                {
                    "jobs": [
                        {
                            "name": "deploy",
                            "conclusion": "failure",
                            "steps": [
                                {"name": "Plan", "conclusion": "success"},
                                {"name": "Deploy", "conclusion": "failure"},
                            ],
                        }
                    ]
                }
            )
        )
        state = tmp / "state.json"
        fake_bb = tmp / "fake-bb"
        bb_log = tmp / "bb.log"
        make_fake_bb(fake_bb, bb_log)

        cmd = [
            "python3",
            str(SCRIPT),
            "--repo",
            "org/app",
            "--workflow",
            "deploy.yml",
            "--state",
            str(state),
            "--runs-json",
            str(runs),
            "--jobs-json",
            str(jobs),
            "--bb",
            str(fake_bb),
            "--notify-bb",
        ]
        first = subprocess.run(cmd, capture_output=True, text=True, check=False)
        assert first.returncode == 0, first.stderr
        assert "failure at step `Deploy`" in first.stdout
        assert "1234567" in first.stdout
        assert len(bb_log.read_text().splitlines()) == 1

        second = subprocess.run(cmd, capture_output=True, text=True, check=False)
        assert second.returncode == 0, second.stderr
        assert second.stdout == ""
        assert len(bb_log.read_text().splitlines()) == 1
