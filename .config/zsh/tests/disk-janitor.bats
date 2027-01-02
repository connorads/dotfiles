#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

JANITOR="$FUNCTIONS_DIR/disk-janitor"

setup() {
  setup_test_home
  export DISK_JANITOR_LOG="$HOME/.cache/disk-janitor.log"
  export DISK_JANITOR_CLEANUP_BIN="$TEST_BIN/fake-cleanup"
  export DISK_JANITOR_BACKUP_BIN="$TEST_BIN/fake-backup"
  export DISK_JANITOR_NOTIFY_BIN="$TEST_BIN/fake-notify"
  export NOTIFY_LOG="$BATS_TEST_TMPDIR/notify.log"

  write_stub fake-cleanup <<'EOF'
#!/usr/bin/env bash
echo "cleanup $*" >>"$TEST_LOG"
exit "${FAKE_CLEANUP_RC:-0}"
EOF

  write_stub fake-backup <<'EOF'
#!/usr/bin/env bash
echo "backup $*" >>"$TEST_LOG"
exit "${FAKE_BACKUP_RC:-0}"
EOF

  write_stub fake-notify <<'EOF'
#!/usr/bin/env bash
if [ "${FAKE_NOTIFY_RC:-0}" -ne 0 ]; then
  exit "$FAKE_NOTIFY_RC"
fi
printf '%s|%s\n' "$1" "$2" >>"$NOTIFY_LOG"
EOF

  write_stub df <<'EOF'
#!/usr/bin/env bash
if [ "${FAKE_DF_FAIL:-0}" -ne 0 ]; then
  exit 1
fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
printf '/dev/test 483183820 383183820 %s 80%% /\n' "${FAKE_AVAIL_KB:-104857600}"
EOF
}

@test "runs cleanup --yes and transcript-backup silently when disk is healthy" {
  run zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  grep -Fx "cleanup --yes" "$TEST_LOG"
  grep -Fx "backup " "$TEST_LOG"
  [ ! -e "$NOTIFY_LOG" ]
}

@test "previews agent-temp without deleting, and a failed preview raises no alert" {
  write_stub fake-cleanup <<'EOF'
#!/usr/bin/env bash
echo "cleanup $*" >>"$TEST_LOG"
[ "$1" != --dry-run ]
EOF
  run zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  grep -Fx "cleanup --dry-run --target agent-temp" "$TEST_LOG"
  grep -F "agent-temp preview failed" <<<"$output"
  [ ! -e "$NOTIFY_LOG" ]
}

@test "notifies when free space stays below threshold after cleanup" {
  # 25 GiB free (< default 40 GiB threshold)
  run env FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ -f "$NOTIFY_LOG" ]
  grep -Fx "Low disk space|25G free after cleanup" "$NOTIFY_LOG"
}

@test "runs transcript-backup even if cleanup fails and notifies on failure" {
  run env FAKE_CLEANUP_RC=1 zsh --no-rcs "$JANITOR"
  [ "$status" -eq 1 ]
  grep -Fx "cleanup --yes" "$TEST_LOG"
  grep -Fx "backup " "$TEST_LOG"
  grep -F "Disk janitor failed|" "$NOTIFY_LOG"
}

@test "notifies and exits non-zero when transcript-backup fails" {
  run env FAKE_BACKUP_RC=7 zsh --no-rcs "$JANITOR"
  [ "$status" -eq 1 ]
  grep -F "Disk janitor failed|" "$NOTIFY_LOG"
}

@test "reports both low disk and failed job exit code when both happen together" {
  run env FAKE_CLEANUP_RC=1 FAKE_AVAIL_KB=$((32 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 1 ]
  [ -f "$NOTIFY_LOG" ]
  grep -F "Low disk space|" "$NOTIFY_LOG"
  grep -F "32G free" "$NOTIFY_LOG"
  grep -F "cleanup=1" "$NOTIFY_LOG"
}

@test "suppresses identical non-critical alerts for 7 days and resets after recovery" {
  local state_file="$HOME/.local/state/disk-janitor/last-alert"

  run env FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$NOTIFY_LOG" | tr -d ' ')" -eq 1 ]

  # Identical alert inside 7 days stays quiet.
  run env FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$NOTIFY_LOG" | tr -d ' ')" -eq 1 ]

  # Identical alert once state file is older than 7 days notifies again.
  touch -t 202601010000 "$state_file"
  run env FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$NOTIFY_LOG" | tr -d ' ')" -eq 2 ]

  # Healthy run clears state file, so a later low-disk run notifies immediately.
  run zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ ! -e "$state_file" ]

  run env FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$NOTIFY_LOG" | tr -d ' ')" -eq 3 ]
}

@test "alerts on every run when free space is critically low (<15 GiB)" {
  run env FAKE_AVAIL_KB=$((7 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  run env FAKE_AVAIL_KB=$((7 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$NOTIFY_LOG" | tr -d ' ')" -eq 2 ]
  grep -F "Critical disk space|7G free" "$NOTIFY_LOG"
}

@test "alerts when df fails to report free space" {
  run env FAKE_DF_FAIL=1 zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ -f "$NOTIFY_LOG" ]
  grep -F "Disk space unknown|" "$NOTIFY_LOG"
}

@test "retries alert on the next run when notification delivery fails" {
  run env FAKE_NOTIFY_RC=1 FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ ! -e "$NOTIFY_LOG" ]

  run env FAKE_NOTIFY_RC=0 FAKE_AVAIL_KB=$((25 * 1048576)) zsh --no-rcs "$JANITOR"
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$NOTIFY_LOG" | tr -d ' ')" -eq 1 ]
}
