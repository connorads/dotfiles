import datetime as dt
import json
import sqlite3
import subprocess
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).with_name("loop-scorecard.py")


def build_fake_db(db_path: Path, prompt_times_ms: list[int]) -> None:
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            parent_thread_id TEXT,
            origin_plugin_id TEXT,
            visibility TEXT NOT NULL
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE prompt_history_entries (
            id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            input TEXT NOT NULL,
            created_at INTEGER NOT NULL
        )
        """
    )
    conn.execute("INSERT INTO threads VALUES ('thr_1', NULL, NULL, 'visible')")
    conn.execute("INSERT INTO threads VALUES ('thr_auto', NULL, 'plugin:auto', 'visible')")
    for idx, ts in enumerate(prompt_times_ms):
        payload = json.dumps([{"type": "text", "text": f"normal prompt {idx}"}])
        conn.execute(
            "INSERT INTO prompt_history_entries VALUES (?, 'thr_1', ?, ?)",
            (f"p{idx}", payload, ts),
        )
    # Automation-originated prompt should be ignored
    conn.execute(
        "INSERT INTO prompt_history_entries VALUES ('p_auto', 'thr_auto', ?, ?)",
        (json.dumps([{"type": "text", "text": "cron prompt"}]), prompt_times_ms[0]),
    )
    conn.commit()
    conn.close()


def test_scorecard_generates_snapshot_and_compares_delta() -> None:
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        ledger = tmp / "ledger.json"
        ledger.write_text(
            json.dumps(
                {
                    "observations": [
                        {
                            "id": "obs_1",
                            "status": "applied",
                            "decision": {"at": "2026-11-01T00:00:00Z"},
                            "scope": "Follow-up: recurred twice",
                            "evidence": [
                                {
                                    "thread": "thr_a",
                                    "at": "2026-12-01T00:00:00Z",
                                    "summary": "failed",
                                },
                                {
                                    "thread": "thr_b",
                                    "at": "2026-12-10T00:00:00Z",
                                    "summary": "failed again",
                                },
                            ],
                        },
                        {
                            "id": "obs_2",
                            "status": "applied",
                            "decision": {"at": "2026-11-01T00:00:00Z"},
                            "scope": "Follow-up: improved",
                            "evidence": [],
                        },
                        {"id": "obs_3", "status": "watching"},
                        {"id": "obs_4", "status": "rejected"},
                    ]
                }
            )
        )

        # Two prompts: one at 14:00 local, one at 02:00 local (50% late-night)
        local_tz = dt.datetime.now().astimezone().tzinfo
        day_ts = int(dt.datetime(2026, 12, 20, 14, 0, tzinfo=local_tz).timestamp() * 1000)
        night_ts = int(dt.datetime(2026, 12, 21, 2, 0, tzinfo=local_tz).timestamp() * 1000)
        now_ms = int(dt.datetime(2027, 1, 1, 12, 0, tzinfo=local_tz).timestamp() * 1000)

        db_path = tmp / "bb.db"
        build_fake_db(db_path, [day_ts, night_ts])

        prev_path = tmp / "prev.json"
        prev_path.write_text(
            json.dumps(
                {
                    "generatedDate": "2026-12-01",
                    "dream": {"twoStrike": 3},
                    "attention": {
                        "prompts": 4,
                        "lateNightPct": 25.0,
                        "activeNightsAfter01": 2,
                    },
                }
            )
        )
        out_snap = tmp / "snap.json"

        proc = subprocess.run(
            [
                "python3",
                str(SCRIPT),
                "--now-ms",
                str(now_ms),
                "--bb-db",
                str(db_path),
                "--dream-ledger",
                str(ledger),
                "--skip-live-bb",
                "--compare",
                str(prev_path),
                "--write-snapshot",
                str(out_snap),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, proc.stderr
        assert "Monthly Loop Health Scorecard" in proc.stdout
        assert "1 (-2)" in proc.stdout
        assert "50.0% (+25.0%)" in proc.stdout
        saved = json.loads(out_snap.read_text())
        assert saved["dream"]["twoStrike"] == 1
        assert saved["dream"]["improved"] == 1
        assert saved["attention"]["prompts"] == 2
        assert saved["attention"]["activeNightsAfter01"] == 1


def test_voice_when_dates_and_hex_timestamp_ms() -> None:
    with tempfile.TemporaryDirectory() as tmp_str:
        tmp = Path(tmp_str)
        voice_repo = tmp / "voice"
        log_dir = voice_repo / "feedback" / "log"
        log_dir.mkdir(parents=True)
        (log_dir / "chat.md").write_text(
            "### F1\n\n- **When.** 2026-10-01.\n\n### F2\n\n- **When.** 2026-12-20.\n"
        )
        lex_repo = tmp / "lex"
        lex_repo.mkdir()
        (lex_repo / "vocabulary.json").write_text(
            json.dumps({"terms": [{"term": "a"}], "replacements": []})
        )
        (lex_repo / "rejected.json").write_text(json.dumps({"entries": [{"heard": "x"}]}))
        now_ms = 1798804800000
        hex_path = tmp / "history.json"
        hex_path.write_text(
            json.dumps(
                {
                    "entries": [
                        {"timestamp_ms": now_ms - 86_400_000},
                        {"timestamp_ms": now_ms - 40 * 86_400_000},
                    ]
                }
            )
        )
        proc = subprocess.run(
            [
                "python3",
                str(SCRIPT),
                "--now-ms",
                str(now_ms),
                "--voice-repo",
                str(voice_repo),
                "--lexicon-repo",
                str(lex_repo),
                "--hex-history",
                str(hex_path),
                "--skip-live-bb",
                "--json",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert proc.returncode == 0, proc.stderr
        data = json.loads(proc.stdout)
        assert data["voice"]["totalLogged"] == 2
        assert data["voice"]["recentLogged"] == 1
        assert data["lexicon"]["dictations30d"] == 1
        assert data["lexicon"]["rejected"] == 1
