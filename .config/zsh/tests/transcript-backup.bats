#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

TB="$FUNCTIONS_DIR/transcript-backup"

OLD=202601010000
UUID_A=11111111-1111-4111-8111-111111111111
UUID_B=22222222-2222-4222-8222-222222222222
UUID_C=33333333-3333-4333-8333-333333333333

link_tool() {
  local tool=$1 real
  real=$(PATH="$ORIG_PATH" command -v "$tool") || skip "$tool not installed"
  ln -sf "$real" "$TEST_BIN/$tool"
}

setup() {
  ORIG_PATH=$PATH
  setup_test_home
  for tool in age age-keygen zstd rclone; do link_tool "$tool"; done
  REAL_RCLONE_BIN=$(PATH="$ORIG_PATH" command -v rclone)
  export REAL_RCLONE_BIN

  mkdir -p "$HOME/.config/transcript-backup" "$HOME/.local/state/agent-hibernate"
  age-keygen -o "$BATS_TEST_TMPDIR/identity" 2>/dev/null
  age-keygen -y "$BATS_TEST_TMPDIR/identity" >"$HOME/.config/transcript-backup/recipients.txt"

  export TRANSCRIPT_BACKUP_REMOTE="$BATS_TEST_TMPDIR/remote"
  export AGENT_HIBERNATE_DIR="$HOME/.local/state/agent-hibernate"

  P="$HOME/.claude/projects/-Users-me-proj"
  mkdir -p "$P/$UUID_A/subagents" "$P/memory" "$HOME/.codex/archived_sessions"
  printf 'old session a\n' >"$P/$UUID_A.jsonl"
  printf 'sidecar a\n' >"$P/$UUID_A/subagents/agent-1.jsonl"
  printf 'recent session b\n' >"$P/$UUID_B.jsonl"
  printf 'hibernated session c\n' >"$P/$UUID_C.jsonl"
  printf 'remember this\n' >"$P/memory/MEMORY.md"
  printf 'old codex\n' >"$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"
  for f in "$P/$UUID_A.jsonl" "$P/$UUID_A/subagents/agent-1.jsonl" "$P/$UUID_C.jsonl" \
    "$P/memory/MEMORY.md" "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"; do
    touch -t "$OLD" "$f"
  done
  printf '{"sessionId":"%s"}\n' "$UUID_C" >"$AGENT_HIBERNATE_DIR/$UUID_C.json"
}

# Replace the rclone symlink with a wrapper. Unlink first: write_executable's
# `cat >` would otherwise follow the symlink into the real binary.
fake_rclone() {
  rm -f "$TEST_BIN/rclone"
  write_executable "$TEST_BIN/rclone"
}

remote_archive() {
  find "$TRANSCRIPT_BACKUP_REMOTE" -name '*.tar.zst.age' -type f | head -1
}

restore_listing() {
  age -d -i "$BATS_TEST_TMPDIR/identity" "$(remote_archive)" | zstd -dq | tar -tf - | sort
}

@test "backs up idle sessions, verifies them, then deletes the originals" {
  run "$TB"
  [ "$status" -eq 0 ]

  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" == *".claude/projects/-Users-me-proj/$UUID_A.jsonl"* ]]
  [[ "$output" == *".claude/projects/-Users-me-proj/$UUID_A/subagents/agent-1.jsonl"* ]]
  [[ "$output" == *".codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"* ]]

  [ ! -e "$P/$UUID_A.jsonl" ]
  [ ! -e "$P/$UUID_A" ]
  [ ! -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl" ]
}

@test "restored bytes match the originals" {
  cp "$P/$UUID_A.jsonl" "$BATS_TEST_TMPDIR/expected"
  run "$TB"
  [ "$status" -eq 0 ]
  mkdir "$BATS_TEST_TMPDIR/out"
  age -d -i "$BATS_TEST_TMPDIR/identity" "$(remote_archive)" | zstd -dq | tar -xf - -C "$BATS_TEST_TMPDIR/out"
  cmp "$BATS_TEST_TMPDIR/expected" "$BATS_TEST_TMPDIR/out/.claude/projects/-Users-me-proj/$UUID_A.jsonl"
}

@test "never touches recent sessions, hibernated sessions or memory" {
  run "$TB"
  [ "$status" -eq 0 ]
  run restore_listing
  [[ "$output" != *"$UUID_B"* ]]
  [[ "$output" != *"$UUID_C"* ]]
  [[ "$output" != *"MEMORY.md"* ]]
  [ -e "$P/$UUID_B.jsonl" ]
  [ -e "$P/$UUID_C.jsonl" ]
  [ -e "$P/memory/MEMORY.md" ]
}

@test "--no-prune uploads but keeps every original" {
  run "$TB" --no-prune
  [ "$status" -eq 0 ]
  [ -n "$(remote_archive)" ]
  [ -e "$P/$UUID_A.jsonl" ]
  [ -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl" ]
}

@test "--dry-run lists candidates and changes nothing" {
  run "$TB" --dry-run
  [ "$status" -eq 0 ]
  [[ "$output" == *"$UUID_A.jsonl"* ]]
  [ -z "$(find "$TRANSCRIPT_BACKUP_REMOTE" -type f 2>/dev/null)" ]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "a failed upload deletes nothing and exits non-zero" {
  fake_rclone <<'EOF'
#!/bin/sh
[ "$1" = copyto ] && { echo "upload refused" >&2; exit 7; }
exec "$REAL_RCLONE_BIN" "$@"
EOF
  run "$TB"
  [ "$status" -ne 0 ]
  [ -e "$P/$UUID_A.jsonl" ]
  [ -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl" ]
}

@test "a failed run removes its staging archive" {
  fake_rclone <<'EOF2'
#!/bin/sh
[ "$1" = copyto ] && exit 7
exec "$REAL_RCLONE_BIN" "$@"
EOF2
  export TMPDIR="$BATS_TEST_TMPDIR/stage"
  mkdir -p "$TMPDIR"
  run "$TB"
  [ "$status" -ne 0 ]
  [ -z "$(find "$TMPDIR" -mindepth 1 -print)" ]
}

@test "a remote checksum that does not match deletes nothing" {
  fake_rclone <<'EOF'
#!/bin/sh
[ "$1" = lsjson ] && { printf '[{"Name":"x","Hashes":{"sha1":"0000000000000000000000000000000000000000"}}]'; exit 0; }
exec "$REAL_RCLONE_BIN" "$@"
EOF
  run "$TB"
  [ "$status" -ne 0 ]
  [[ "$output" == *"verification failed"* ]]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "a missing remote checksum deletes nothing" {
  fake_rclone <<'EOF'
#!/bin/sh
[ "$1" = lsjson ] && { printf '[]'; exit 0; }
exec "$REAL_RCLONE_BIN" "$@"
EOF
  run "$TB"
  [ "$status" -ne 0 ]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "verification never downloads the archive" {
  fake_rclone <<'EOF'
#!/bin/sh
[ "$1" = cat ] && { echo "download attempted" >&2; exit 9; }
exec "$REAL_RCLONE_BIN" "$@"
EOF
  run "$TB"
  [ "$status" -eq 0 ]
  [ ! -e "$P/$UUID_A.jsonl" ]
}

@test "a session that changes during the upload is kept" {
  fake_rclone <<'EOF'
#!/bin/sh
[ "$1" = copyto ] && printf 'resumed\n' >>"$CHANGED_FILE"
exec "$REAL_RCLONE_BIN" "$@"
EOF
  export CHANGED_FILE="$P/$UUID_A.jsonl"
  run "$TB"
  [ "$status" -eq 0 ]
  [ -e "$P/$UUID_A.jsonl" ]
  [ ! -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl" ]
}

@test "an unreadable hibernation record stops the run before anything moves" {
  printf 'not json' >"$AGENT_HIBERNATE_DIR/broken.json"
  run "$TB"
  [ "$status" -ne 0 ]
  [ -z "$(find "$TRANSCRIPT_BACKUP_REMOTE" -type f 2>/dev/null)" ]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "a missing recipients file stops the run before anything moves" {
  rm "$HOME/.config/transcript-backup/recipients.txt"
  run "$TB"
  [ "$status" -ne 0 ]
  [[ "$output" == *"recipients"* ]]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "nothing idle means no archive and success" {
  touch "$P/$UUID_A.jsonl" "$P/$UUID_A/subagents/agent-1.jsonl" \
    "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"
  run "$TB"
  [ "$status" -eq 0 ]
  [[ "$output" == *"nothing to back up"* ]]
  [ -z "$(find "$TRANSCRIPT_BACKUP_REMOTE" -type f 2>/dev/null)" ]
}

create_bb_db() {
  python3 - "$HOME/.bb/bb.db" "$@" <<'PY'
import os, sqlite3, sys
db = sys.argv[1]
os.makedirs(os.path.dirname(db), exist_ok=True)
conn = sqlite3.connect(db)
conn.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, archived_at INTEGER, deleted_at INTEGER)")
conn.execute("CREATE TABLE events (thread_id TEXT, provider_thread_id TEXT)")
for spec in sys.argv[2:]:
    tid, state, sid = spec.split(":")
    arch = 1700000000000 if state == "archived" else None
    deleted = 1700000000000 if state == "deleted" else None
    conn.execute("INSERT INTO threads VALUES (?, ?, ?)", (tid, arch, deleted))
    conn.execute("INSERT INTO events VALUES (?, ?)", (tid, sid))
conn.commit()
PY
}

@test "unarchived BB threads protect both Claude and Codex sessions regardless of age" {
  local live_claude="44444444-4444-4444-8444-444444444444"
  local live_codex="55555555-5555-4555-8555-555555555555"
  local arch_codex="66666666-6666-4666-8666-666666666666"
  printf 'live claude\n' >"$P/$live_claude.jsonl"
  printf 'live codex\n' >"$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$live_codex.jsonl"
  printf 'archived codex\n' >"$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$arch_codex.jsonl"
  touch -t "$OLD" \
    "$P/$live_claude.jsonl" \
    "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$live_codex.jsonl" \
    "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$arch_codex.jsonl"

  create_bb_db \
    "thr_live_c:live:$live_claude" \
    "thr_live_x:live:$live_codex" \
    "thr_arch_x:archived:$arch_codex"

  run "$TB"
  [ "$status" -eq 0 ]

  [ -e "$P/$live_claude.jsonl" ]
  [ -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$live_codex.jsonl" ]
  [ ! -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$arch_codex.jsonl" ]
}

@test "an unreadable BB database stops the run before anything moves" {
  mkdir -p "$HOME/.bb"
  printf 'not sqlite\n' >"$HOME/.bb/bb.db"

  run "$TB"
  [ "$status" -ne 0 ]
  [[ "$output" == *"cannot read BB database"* ]]
  [ -z "$(find "$TRANSCRIPT_BACKUP_REMOTE" -type f 2>/dev/null)" ]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "default idle threshold is 14 days" {
  local ten_days twenty_days
  ten_days=$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M", time.localtime(time.time() - 10*86400)))')
  twenty_days=$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M", time.localtime(time.time() - 20*86400)))')
  local sid_10="77777777-7777-4777-8777-777777777777"
  local sid_20="88888888-8888-4888-8888-888888888888"
  printf 'ten days\n' >"$P/$sid_10.jsonl"
  printf 'twenty days\n' >"$P/$sid_20.jsonl"
  touch -t "$ten_days" "$P/$sid_10.jsonl"
  touch -t "$twenty_days" "$P/$sid_20.jsonl"

  run "$TB"
  [ "$status" -eq 0 ]
  [ -e "$P/$sid_10.jsonl" ]
  [ ! -e "$P/$sid_20.jsonl" ]
}

@test "reads configured remote from ~/.config/transcript-backup/remote when env override is unset" {
  local file_remote="$BATS_TEST_TMPDIR/file-remote"
  printf '%s\n' "$file_remote" >"$HOME/.config/transcript-backup/remote"
  unset TRANSCRIPT_BACKUP_REMOTE

  run "$TB"
  [ "$status" -eq 0 ]
  [ -n "$(find "$file_remote" -name '*.tar.zst.age' -type f | head -1)" ]
}

@test "a missing remote stops the run before anything moves" {
  unset TRANSCRIPT_BACKUP_REMOTE

  run "$TB"
  [ "$status" -ne 0 ]
  [[ "$output" == *"no remote configured"* ]]
  [ -e "$P/$UUID_A.jsonl" ]
}

@test "splits large backlogs into multiple verified batches when TRANSCRIPT_BACKUP_BATCH_MB is exceeded" {
  dd if=/dev/zero of="$P/$UUID_A.jsonl" bs=1048576 count=2 2>/dev/null
  dd if=/dev/zero of="$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl" bs=1048576 count=2 2>/dev/null
  touch -t "$OLD" "$P/$UUID_A.jsonl" "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"

  TRANSCRIPT_BACKUP_BATCH_MB=2 run "$TB"
  [ "$status" -eq 0 ]

  local count
  count=$(find "$TRANSCRIPT_BACKUP_REMOTE" -name '*.tar.zst.age' -type f | wc -l | tr -d ' ')
  [ "$count" -ge 2 ]
  [ ! -e "$P/$UUID_A.jsonl" ]
  [ ! -e "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl" ]
}
