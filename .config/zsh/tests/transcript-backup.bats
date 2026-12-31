#!/usr/bin/env bats

bats_require_minimum_version 1.5.0

source "$BATS_TEST_DIRNAME/test_helper.bash"

TB="$FUNCTIONS_DIR/transcript-backup"

OLD=202601010000
UUID_A=11111111-1111-4111-8111-111111111111
UUID_B=22222222-2222-4222-8222-222222222222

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

  mkdir -p "$HOME/.config/transcript-backup"
  age-keygen -o "$BATS_TEST_TMPDIR/identity" 2>/dev/null
  age-keygen -y "$BATS_TEST_TMPDIR/identity" >"$HOME/.config/transcript-backup/recipients.txt"

  export TRANSCRIPT_BACKUP_REMOTE="$BATS_TEST_TMPDIR/remote"

  P="$HOME/.claude/projects/-Users-me-proj"
  mkdir -p "$P/$UUID_A/subagents" "$P/memory" "$HOME/.codex/archived_sessions"
  printf 'old session a\n' >"$P/$UUID_A.jsonl"
  printf 'sidecar a\n' >"$P/$UUID_A/subagents/agent-1.jsonl"
  printf 'recent session b\n' >"$P/$UUID_B.jsonl"
  printf 'remember this\n' >"$P/memory/MEMORY.md"
  printf 'old codex\n' >"$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"
  for f in "$P/$UUID_A.jsonl" "$P/$UUID_A/subagents/agent-1.jsonl" \
    "$P/memory/MEMORY.md" "$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-x.jsonl"; do
    touch -t "$OLD" "$f"
  done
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
  local arc
  while IFS= read -r arc; do
    age -d -i "$BATS_TEST_TMPDIR/identity" "$arc" | zstd -dq | tar -tf -
  done < <(find "$TRANSCRIPT_BACKUP_REMOTE" -name '*.tar.zst.age' -type f | sort) | sort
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

@test "never touches recent sessions or memory" {
  run "$TB"
  [ "$status" -eq 0 ]
  run restore_listing
  [[ "$output" != *"$UUID_B"* ]]
  [[ "$output" != *"MEMORY.md"* ]]
  [ -e "$P/$UUID_B.jsonl" ]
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

create_agy_session() {
  local uid=$1 steps_n=$2 mtime=$3 with_transcript=${4:-1}
  local root="$HOME/.gemini/antigravity-cli"
  mkdir -p "$root/conversations" "$root/brain/$uid" "$root/annotations"
  python3 - "$root/conversations/$uid.db" "$steps_n" <<'PY'
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1])
conn.execute("CREATE TABLE steps (idx INTEGER PRIMARY KEY)")
for i in range(int(sys.argv[2])):
    conn.execute("INSERT INTO steps VALUES (?)", (i,))
conn.commit()
conn.close()
PY
  if [ "$with_transcript" -eq 1 ]; then
    mkdir -p "$root/brain/$uid/.system_generated/logs" \
      "$root/brain/$uid/.system_generated/messages" \
      "$root/brain/$uid/.system_generated/steps/1" \
      "$root/brain/$uid/.system_generated/tasks" \
      "$root/brain/$uid/scratch"
    printf '{"role":"user","text":"hello %s"}\n' "$uid" >"$root/brain/$uid/.system_generated/logs/transcript.jsonl"
    printf '{"role":"user","text":"full %s"}\n' "$uid" >"$root/brain/$uid/.system_generated/logs/transcript_full.jsonl"
    printf '{"msg":1}\n' >"$root/brain/$uid/.system_generated/messages/m1.json"
    printf '# Plan %s\n' "$uid" >"$root/brain/$uid/walkthrough.md"
    printf 'big tool output\n' >"$root/brain/$uid/.system_generated/steps/1/output.txt"
    printf 'bg log\n' >"$root/brain/$uid/.system_generated/tasks/t1.log"
    printf 'scratch\n' >"$root/brain/$uid/scratch/tmp.py"
    printf 'note: "%s"\n' "$uid" >"$root/annotations/$uid.pbtxt"
  fi
  find "$root/conversations/$uid.db" "$root/brain/$uid" "$root/annotations" -maxdepth 6 \
    \( -name "$uid*" -o -path "$root/brain/$uid/*" -o -path "$root/brain/$uid" \) \
    -exec touch -t "$mtime" {} + 2>/dev/null || true
}

@test "archives durable Antigravity transcripts and artefacts, skips spill, and prunes verified DBs" {
  local agy_id="99999999-9999-4999-8999-999999999991"
  create_agy_session "$agy_id" 2 "$OLD" 1

  run "$TB"
  [ "$status" -eq 0 ]

  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" == *".gemini/antigravity-cli/brain/$agy_id/.system_generated/logs/transcript.jsonl"* ]]
  [[ "$output" == *".gemini/antigravity-cli/brain/$agy_id/.system_generated/logs/transcript_full.jsonl"* ]]
  [[ "$output" == *".gemini/antigravity-cli/brain/$agy_id/.system_generated/messages/m1.json"* ]]
  [[ "$output" == *".gemini/antigravity-cli/brain/$agy_id/walkthrough.md"* ]]
  [[ "$output" == *".gemini/antigravity-cli/annotations/$agy_id.pbtxt"* ]]
  [[ "$output" != *".gemini/antigravity-cli/conversations/$agy_id.db"* ]]
  [[ "$output" != *".system_generated/steps/"* ]]
  [[ "$output" != *".system_generated/tasks/"* ]]
  [[ "$output" != *"/scratch/"* ]]

  [ ! -e "$HOME/.gemini/antigravity-cli/conversations/$agy_id.db" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/brain/$agy_id" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/annotations/$agy_id.pbtxt" ]
}

@test "evicts BB-archived Antigravity sessions after 7 days while protecting live, pinned, recent-archived and subagents" {
  local ten_days three_days
  ten_days=$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M", time.localtime(time.time() - 10*86400)))')
  three_days=$(python3 -c 'import time; print(time.strftime("%Y%m%d%H%M", time.localtime(time.time() - 3*86400)))')

  local id_live="aaaa0001-1111-4111-8111-111111111111"
  local id_live_sub="aaaa0002-1111-4111-8111-111111111111"
  local id_pinned="aaaa0003-1111-4111-8111-111111111111"
  local id_recent_arch="aaaa0004-1111-4111-8111-111111111111"
  local id_old_arch="aaaa0005-1111-4111-8111-111111111111"
  local id_old_arch_sub="aaaa0006-1111-4111-8111-111111111111"
  local id_standalone_10d="aaaa0007-1111-4111-8111-111111111111"

  create_agy_session "$id_live" 2 "$OLD" 1
  create_agy_session "$id_live_sub" 2 "$OLD" 1
  create_agy_session "$id_pinned" 2 "$ten_days" 1
  create_agy_session "$id_recent_arch" 2 "$three_days" 1
  create_agy_session "$id_old_arch" 2 "$ten_days" 1
  create_agy_session "$id_old_arch_sub" 2 "$ten_days" 1
  create_agy_session "$id_standalone_10d" 2 "$ten_days" 1

  mkdir -p "$HOME/.gemini/antigravity-cli/brain/$id_live/.system_generated/subagents" \
    "$HOME/.gemini/antigravity-cli/brain/$id_old_arch/.system_generated/subagents"
  printf '{"conversationId":"%s"}\n' "$id_live_sub" \
    >"$HOME/.gemini/antigravity-cli/brain/$id_live/.system_generated/subagents/$id_live_sub.json"
  printf '{"conversationId":"%s"}\n' "$id_old_arch_sub" \
    >"$HOME/.gemini/antigravity-cli/brain/$id_old_arch/.system_generated/subagents/$id_old_arch_sub.json"
  touch -t "$OLD" "$HOME/.gemini/antigravity-cli/brain/$id_live/.system_generated/subagents/$id_live_sub.json"
  touch -t "$ten_days" "$HOME/.gemini/antigravity-cli/brain/$id_old_arch/.system_generated/subagents/$id_old_arch_sub.json"

  python3 - "$HOME/.bb/bb.db" "$id_live" "$id_pinned" "$id_recent_arch" "$id_old_arch" <<'PY'
import os, sqlite3, sys, time
db, live, pinned, recent_arch, old_arch = sys.argv[1:]
os.makedirs(os.path.dirname(db), exist_ok=True)
now_ms = int(time.time() * 1000)
day_ms = 86400 * 1000
conn = sqlite3.connect(db)
conn.execute("CREATE TABLE threads (id TEXT PRIMARY KEY, archived_at INTEGER, pinned_at INTEGER, deleted_at INTEGER)")
conn.execute("CREATE TABLE events (thread_id TEXT, provider_thread_id TEXT)")
rows = [
    ("thr_live", None, None, None, live),
    ("thr_pinned", now_ms - 10 * day_ms, now_ms - 12 * day_ms, None, pinned),
    ("thr_recent", now_ms - 3 * day_ms, None, None, recent_arch),
    ("thr_old", now_ms - 10 * day_ms, None, None, old_arch),
]
for tid, arch, pin, dele, sid in rows:
    conn.execute("INSERT INTO threads VALUES (?, ?, ?, ?)", (tid, arch, pin, dele))
    conn.execute("INSERT INTO events VALUES (?, ?)", (tid, sid))
conn.commit()
PY

  run "$TB"
  [ "$status" -eq 0 ]

  [ -e "$HOME/.gemini/antigravity-cli/conversations/$id_live.db" ]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$id_live_sub.db" ]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$id_pinned.db" ]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$id_recent_arch.db" ]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$id_standalone_10d.db" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/conversations/$id_old_arch.db" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/conversations/$id_old_arch_sub.db" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/brain/$id_old_arch" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/brain/$id_old_arch_sub" ]
}

@test "keeps Antigravity session intact when a new .db-wal appears during upload" {
  local agy_id="99999999-9999-4999-8999-999999999992"
  create_agy_session "$agy_id" 2 "$OLD" 1

  fake_rclone <<'EOF'
#!/bin/sh
[ "$1" = copyto ] && printf 'wal-bytes\n' >"$AGY_WAL_FILE"
exec "$REAL_RCLONE_BIN" "$@"
EOF
  export AGY_WAL_FILE="$HOME/.gemini/antigravity-cli/conversations/$agy_id.db-wal"

  run "$TB"
  [ "$status" -eq 0 ]
  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" == *".gemini/antigravity-cli/brain/$agy_id/.system_generated/logs/transcript.jsonl"* ]]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$agy_id.db" ]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$agy_id.db-wal" ]
  [ -e "$HOME/.gemini/antigravity-cli/brain/$agy_id/.system_generated/logs/transcript.jsonl" ]
  [ -e "$HOME/.gemini/antigravity-cli/brain/$agy_id/walkthrough.md" ]
}

@test "skips 0-step Antigravity probes and backs up non-empty DBs that lack JSONL transcripts" {
  local probe_id="99999999-9999-4999-8999-999999999993"
  local no_log_id="99999999-9999-4999-8999-999999999994"
  create_agy_session "$probe_id" 0 "$OLD" 0
  create_agy_session "$no_log_id" 3 "$OLD" 0

  run "$TB"
  [ "$status" -eq 0 ]

  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" != *"$probe_id"* ]]
  [[ "$output" == *".gemini/antigravity-cli/conversations/$no_log_id.db"* ]]

  [ -e "$HOME/.gemini/antigravity-cli/conversations/$probe_id.db" ]
  [ ! -e "$HOME/.gemini/antigravity-cli/conversations/$no_log_id.db" ]
}

@test "--no-prune uploads Antigravity transcripts without deleting local DBs or brain dirs" {
  local agy_id="99999999-9999-4999-8999-999999999995"
  create_agy_session "$agy_id" 2 "$OLD" 1

  run "$TB" --no-prune
  [ "$status" -eq 0 ]
  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" == *".gemini/antigravity-cli/brain/$agy_id/.system_generated/logs/transcript.jsonl"* ]]
  [ -e "$HOME/.gemini/antigravity-cli/conversations/$agy_id.db" ]
  [ -e "$HOME/.gemini/antigravity-cli/brain/$agy_id/walkthrough.md" ]
}

@test "backs up idle .jsonl.zst Codex rollouts while protecting live BB .jsonl.zst and forked-suffix names" {
  local idle_id="77777777-7777-4777-8777-777777777771"
  local live_id="77777777-7777-4777-8777-777777777772"
  local live_fork_thread="77777777-7777-4777-8777-777777777773"
  local live_fork_rollout="77777777-7777-4777-8777-777777777774"

  local idle_f="$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$idle_id.jsonl.zst"
  local live_f="$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$live_id.jsonl.zst"
  local live_fork_f="$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-${live_fork_thread}_${live_fork_rollout}.jsonl.zst"

  printf '{"type":"session_meta","payload":{"id":"%s"}}\n' "$idle_id" | zstd -q -o "$idle_f"
  printf '{"type":"session_meta","payload":{"id":"%s"}}\n' "$live_id" | zstd -q -o "$live_f"
  printf '{"type":"session_meta","payload":{"id":"%s"}}\n' "$live_fork_rollout" | zstd -q -o "$live_fork_f"
  touch -t "$OLD" "$idle_f" "$live_f" "$live_fork_f"

  create_bb_db \
    "thr_live_zst:live:$live_id" \
    "thr_live_fork:live:$live_fork_thread"

  run "$TB"
  [ "$status" -eq 0 ]

  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" == *"$idle_id.jsonl.zst"* ]]
  [[ "$output" != *"$live_id.jsonl.zst"* ]]
  [[ "$output" != *"$live_fork_thread"* ]]

  [ ! -e "$idle_f" ]
  [ -e "$live_f" ]
  [ -e "$live_fork_f" ]
}

@test "protects an idle Codex rollout referenced by a fork's history_base until the fork is gone" {
  local parent_id="88888888-8888-4888-8888-888888888881"
  local fork_thread="88888888-8888-4888-8888-888888888882"
  local parent_f="$HOME/.codex/archived_sessions/rollout-2026-01-01T00-00-00-$parent_id.jsonl.zst"
  local fork_f="$HOME/.codex/sessions/rollout-2026-12-30T00-00-00-$fork_thread.jsonl"

  mkdir -p "$HOME/.codex/sessions"
  printf '{"type":"session_meta","payload":{"id":"%s"}}\n' "$parent_id" | zstd -q -o "$parent_f"
  printf '{"type":"session_meta","payload":{"id":"%s","history_base":{"thread_id":"%s"}}}\n' \
    "$fork_thread" "$parent_id" >"$fork_f"
  touch -t "$OLD" "$parent_f"

  # While the recent fork exists on disk, the idle parent must stay untouched.
  run "$TB"
  [ "$status" -eq 0 ]
  [ -e "$parent_f" ]
  [ -e "$fork_f" ]

  # Once the fork is gone, the idle parent archives and prunes normally.
  rm -f "$fork_f"
  run "$TB"
  [ "$status" -eq 0 ]
  [ ! -e "$parent_f" ]
  run restore_listing
  [ "$status" -eq 0 ]
  [[ "$output" == *"$parent_id.jsonl.zst"* ]]
}
