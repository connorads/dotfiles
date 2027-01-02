#!/usr/bin/env bats

bats_require_minimum_version 1.5.0
# bats file_tags=integration

source "$BATS_TEST_DIRNAME/test_helper.bash"

CLEANUP="$FUNCTIONS_DIR/cleanup"

setup() {
  setup_test_home
}

# Folder times are set four days back. On APFS that moves the birth time too,
# which the target compares with the first thread event naming the folder.
setup_agent_temp_fixture() {
  [ "$(uname)" = Darwin ] || skip "agent-temp needs folder birth times"
  export CLEANUP_AGENT_TMP_ROOTS="$HOME/agent-tmp"
  local root="$CLEANUP_AGENT_TMP_ROOTS" name
  for name in done.A1 clone.A2 open.B1 helper.B2 shared.B3 recent.B4 pinned.B5 \
    unknown.B6 late.B7 touched.B8 dirty.B9 busy.C1 local.C2 parent.C3; do
    mkdir -p "$root/$name"
    printf 'x\n' >"$root/$name/file"
  done
  local -a git=(git -c user.name=t -c user.email=t@example.com)
  "${git[@]}" init -q -b main "$HOME/up"
  "${git[@]}" -C "$HOME/up" commit -q --allow-empty -m one
  "${git[@]}" clone -q "$HOME/up" "$root/clone.A2/repo"
  "${git[@]}" clone -q "$HOME/up" "$root/dirty.B9/repo"
  printf 'unsaved\n' >"$root/dirty.B9/repo/new"
  "${git[@]}" clone -q "$HOME/up" "$root/local.C2/repo"
  "${git[@]}" -C "$root/local.C2/repo" commit -q --allow-empty -m unpushed

  mkdir -p "$HOME/.bb"
  python3 - "$HOME/.bb/bb.db" "$root" <<'PY'
import os, pathlib, sqlite3, sys, time

db, root = sys.argv[1], pathlib.Path(sys.argv[2])
now, hour = time.time(), 3600
born = now - 96 * hour
for top in root.iterdir():
    for path in sorted(top.rglob("*"), reverse=True):
        os.utime(path, (born, born), follow_symlinks=False)
    os.utime(top, (born, born))
os.utime(root / "touched.B8/file", (now - hour, now - hour))
ms = lambda s: int(s * 1000)
conn = sqlite3.connect(db)
conn.execute(
    "CREATE TABLE threads (id TEXT PRIMARY KEY, archived_at INTEGER, pinned_at INTEGER, deleted_at INTEGER, "
    "parent_thread_id TEXT, lifecycle_owner_thread_id TEXT, source_thread_id TEXT)"
)
conn.execute("CREATE TABLE events (thread_id TEXT, data TEXT, created_at INTEGER)")
old = ms(now - 72 * hour)
conn.executemany("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)", [
    ("thr_done", old, None, None, None, None, None),
    ("thr_open", None, None, None, None, None, None),
    ("thr_helper", old, None, None, "thr_open", None, None),
    ("thr_recent", ms(now - 2 * hour), None, None, None, None, None),
    ("thr_pinned", old, old, None, None, None, None),
    ("thr_parent", old, None, None, None, None, None),
    ("thr_child", None, None, None, None, "thr_parent", None),
])
owners = {
    "done.A1": "thr_done", "clone.A2": "thr_done", "open.B1": "thr_open", "helper.B2": "thr_helper",
    "shared.B3": "thr_done", "recent.B4": "thr_recent", "pinned.B5": "thr_pinned", "touched.B8": "thr_done",
    "dirty.B9": "thr_done", "busy.C1": "thr_done", "local.C2": "thr_done", "parent.C3": "thr_parent",
}
rows = [(t, '{"output":"%s/%s\\n"}' % (root, n), ms(born + 60)) for n, t in owners.items()]
rows.append(("thr_done", '{"output":"%s/late.B7"}' % root, ms(born + 24 * hour)))
rows.append(("thr_open", '{"command":"ls %s/shared.B3/file"}' % root, ms(born + 30 * hour)))
conn.executemany("INSERT INTO events VALUES (?, ?, ?)", sorted(rows, key=lambda r: r[2]))
conn.commit()
PY

  write_stub lsof <<EOF
#!/usr/bin/env bash
printf 'p1\nn/usr/lib/dyld\nn%s/busy.C1/file\n' "$root"
EOF
}

@test "agent-temp removes only folders whose whole thread family is long archived" {
  setup_agent_temp_fixture

  run zsh --no-rcs "$CLEANUP" --yes --agent-temp

  [ "$status" -eq 0 ]
  run ls "$CLEANUP_AGENT_TMP_ROOTS"
  [ "$output" = "$(printf '%s\n' busy.C1 dirty.B9 helper.B2 late.B7 local.C2 open.B1 \
    parent.C3 pinned.B5 recent.B4 shared.B3 touched.B8 unknown.B6)" ]
}

@test "agent-temp dry-run lists each folder without deleting it" {
  setup_agent_temp_fixture

  run zsh --no-rcs "$CLEANUP" --dry-run --agent-temp

  [ "$status" -eq 0 ]
  grep -F "$CLEANUP_AGENT_TMP_ROOTS/done.A1" <<<"$output"
  grep -F "$CLEANUP_AGENT_TMP_ROOTS/clone.A2" <<<"$output"
  [[ "$output" != *"/open.B1"* ]]
  [ -d "$CLEANUP_AGENT_TMP_ROOTS/done.A1" ]
}

@test "agent-temp is opt-in" {
  setup_agent_temp_fixture

  run zsh --no-rcs "$CLEANUP" --dry-run --json --agent-temp

  [ "$status" -eq 0 ]
  grep -F '"id":"agent-temp"' <<<"$output"
  grep -F '"default":false' <<<"$output"
}

@test "agent-temp fails closed when thread state or open files cannot be read" {
  setup_agent_temp_fixture
  write_stub lsof <<'EOF'
#!/usr/bin/env bash
exit 1
EOF

  run zsh --no-rcs "$CLEANUP" --yes --agent-temp

  [ "$status" -ne 0 ]
  [ -d "$CLEANUP_AGENT_TMP_ROOTS/done.A1" ]

  printf 'corrupt\n' >"$HOME/.bb/bb.db"
  run zsh --no-rcs "$CLEANUP" --yes --agent-temp

  [ "$status" -ne 0 ]
  grep -F 'cannot read BB database' <<<"$output"
  [ -d "$CLEANUP_AGENT_TMP_ROOTS/done.A1" ]
}
