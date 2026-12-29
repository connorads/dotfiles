#!/usr/bin/env bash
# Read-only, time-boxed Turn 1 triage snapshot for the disk-reclaim skill.
# Runs independent probes in parallel with bounded output and timeouts.
set -uo pipefail

TOP_N=8
PROBE_TIMEOUT=40
CHECK_TRASH=1
CHECK_CLEANUP=1

usage() {
	cat <<'EOF'
Usage: triage.sh [--top N] [--timeout SECONDS] [--no-trash] [--no-cleanup] [--help]

Read-only, bounded Turn 1 disk pressure snapshot for macOS.

Options:
  --top N            Max entries shown per root (default: 8)
  --timeout SECONDS  Per-probe timeout in seconds (default: 40)
  --no-trash         Skip Finder Trash listing
  --no-cleanup       Skip `cleanup --dry-run --json` preview
  -h, --help         Show this help text
EOF
}

while (($# > 0)); do
	case "$1" in
	--top)
		TOP_N=${2:-}
		shift 2
		;;
	--timeout)
		PROBE_TIMEOUT=${2:-}
		shift 2
		;;
	--no-trash)
		CHECK_TRASH=0
		shift
		;;
	--no-cleanup)
		CHECK_CLEANUP=0
		shift
		;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		printf 'triage.sh: unknown option: %s\n' "$1" >&2
		usage >&2
		exit 64
		;;
	esac
done

if ! [[ "$TOP_N" =~ ^[0-9]+$ ]] || ((TOP_N < 1)); then
	printf 'triage.sh: --top must be a positive integer\n' >&2
	exit 64
fi
if ! [[ "$PROBE_TIMEOUT" =~ ^[0-9]+$ ]] || ((PROBE_TIMEOUT < 1)); then
	printf 'triage.sh: --timeout must be a positive integer\n' >&2
	exit 64
fi

run_with_timeout() {
	local secs=$1
	shift
	if command -v timeout >/dev/null 2>&1; then
		timeout "$secs" "$@"
		return $?
	elif command -v gtimeout >/dev/null 2>&1; then
		gtimeout "$secs" "$@"
		return $?
	elif command -v python3 >/dev/null 2>&1; then
		python3 -c '
import subprocess, sys
secs = int(sys.argv[1])
try:
    sys.exit(subprocess.run(sys.argv[2:], timeout=secs).returncode)
except subprocess.TimeoutExpired:
    sys.exit(124)
' "$secs" "$@"
		return $?
	else
		"$@"
		return $?
	fi
}

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/disk-reclaim-triage.XXXXXX")
cleanup_work_dir() {
	local f
	for f in "$work_dir"/*; do
		[[ -e "$f" ]] && rm -f "$f"
	done
	rmdir "$work_dir" 2>/dev/null || true
}
trap cleanup_work_dir EXIT

PY_PARSE_DUST='
import collections, json, os, re, sys

top_n = int(sys.argv[1])
group_prefixes = sys.argv[2] == "1"
entry_count = int(sys.argv[3])

unit_kib = {
    "B": 1 / 1024,
    "Ki": 1,
    "K": 1,
    "Mi": 1024,
    "M": 1024,
    "Gi": 1048576,
    "G": 1048576,
    "Ti": 1073741824,
    "T": 1073741824,
}

def parse_kib(s):
    m = re.match(r"^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)$", (s or "").strip())
    if not m:
        return 0.0
    return float(m.group(1)) * unit_kib.get(m.group(2), 0.0)

def fmt_kib(kb):
    if kb >= 1048576:
        return f"{kb / 1048576:.2f} GiB"
    if kb >= 1024:
        return f"{kb / 1024:.1f} MiB"
    return f"{int(round(kb))} KiB"

try:
    data = json.loads(sys.stdin.read())
except Exception as exc:
    print(f"  unknown (dust JSON parse error: {exc})")
    sys.exit(0)

total_kib = parse_kib(data.get("size", "0B"))
children = []
for ch in data.get("children", []):
    name = os.path.basename(ch.get("name", ""))
    if name:
        children.append((parse_kib(ch.get("size", "0B")), name))
children.sort(reverse=True)

shown_cnt = f"{entry_count} direct entries" if entry_count >= 0 else f"{len(children)} sampled entries"
print(f"  total: {fmt_kib(total_kib)} ({shown_cnt})")
for kb, name in children[:top_n]:
    if kb < 1:
        continue
    print(f"    {fmt_kib(kb):>10}  {name}")

if group_prefixes and len(children) >= 5:
    groups = collections.defaultdict(lambda: [0.0, 0])
    for kb, name in children:
        m = re.match(r"^([A-Za-z0-9_.-]+?)(?:[._-][A-Za-z0-9]{4,}|-[0-9]+)$", name)
        prefix = m.group(1) if m else name.split(".")[0].split("-")[0]
        if len(prefix) < 2:
            prefix = name[:8]
        groups[prefix][0] += kb
        groups[prefix][1] += 1
    repeated = [(kb, cnt, pfx) for pfx, (kb, cnt) in groups.items() if cnt >= 3 and kb >= 10240]
    repeated.sort(reverse=True)
    if repeated:
        print("  repeated prefixes (>=3 entries, >=10 MiB):")
        for kb, cnt, pfx in repeated[:5]:
            print(f"    {fmt_kib(kb):>10}  {pfx}* ({cnt} entries)")
'

PY_PARSE_DU='
import collections, os, re, sys

root = os.path.normpath(sys.argv[1])
top_n = int(sys.argv[2])
group_prefixes = sys.argv[3] == "1"

def fmt_kib(kb):
    if kb >= 1048576:
        return f"{kb / 1048576:.2f} GiB"
    if kb >= 1024:
        return f"{kb / 1024:.1f} MiB"
    return f"{kb} KiB"

total_kb = None
children = []
for line in sys.stdin:
    parts = line.rstrip("\n").split("\t", 1)
    if len(parts) != 2 or not parts[0].isdigit():
        continue
    kb = int(parts[0])
    p = os.path.normpath(parts[1])
    if p == root:
        total_kb = kb
    else:
        children.append((kb, os.path.basename(p)))

children.sort(reverse=True)
total_str = fmt_kib(total_kb) if total_kb is not None else "unknown"
print(f"  total: {total_str} ({len(children)} direct entries)")
for kb, name in children[:top_n]:
    if kb == 0:
        continue
    print(f"    {fmt_kib(kb):>10}  {name}")

if group_prefixes and len(children) >= 5:
    groups = collections.defaultdict(lambda: [0, 0])
    for kb, name in children:
        m = re.match(r"^([A-Za-z0-9_.-]+?)(?:[._-][A-Za-z0-9]{4,}|-[0-9]+)$", name)
        prefix = m.group(1) if m else name.split(".")[0].split("-")[0]
        if len(prefix) < 2:
            prefix = name[:8]
        groups[prefix][0] += kb
        groups[prefix][1] += 1
    repeated = [(kb, cnt, pfx) for pfx, (kb, cnt) in groups.items() if cnt >= 3 and kb >= 10240]
    repeated.sort(reverse=True)
    if repeated:
        print("  repeated prefixes (>=3 entries, >=10 MiB):")
        for kb, cnt, pfx in repeated[:5]:
            print(f"    {fmt_kib(kb):>10}  {pfx}* ({cnt} entries)")
'

PY_PARSE_CLEANUP='
import json, sys

rc = int(sys.argv[1])
try:
    data = json.loads(sys.stdin.read())
except Exception as exc:
    print(f"unknown (invalid JSON, exit {rc}: {exc})")
    sys.exit(0)

total = data.get("candidate_total_human", "?")
unknown = data.get("has_unknown_estimates", False)
failed = data.get("probe_failed", False)
print(f"known candidate total: {total} (unknown_estimates={unknown}, probe_failed={failed}, exit={rc})")
targets = data.get("targets", [])
nonzero = [t for t in targets if t.get("applicable") and (t.get("size_kb") or 0) > 0]
nonzero.sort(key=lambda t: -(t.get("size_kb") or 0))
for t in nonzero[:12]:
    sz = t.get("size_human", "?")
    tid = t.get("id", "?")
    kind = t.get("estimate_kind", "?")
    print(f"  {sz:>8}  {tid} ({kind})")
failed_t = [t for t in targets if t.get("estimate_kind") == "probe-failed"]
if failed_t:
    print("  probe-failed: " + ", ".join(t.get("id", "?") for t in failed_t))
'

PY_PARSE_THREADS='
import json, re, sys

self_id = sys.argv[1]
try:
    threads = json.loads(sys.stdin.read())
except Exception:
    print("unknown (invalid JSON)")
    sys.exit(0)

rx = re.compile(r"\b(disk|reclaim|trash|cleanup|clean up|free up|storage|space)\b", re.I)
matches = []
for t in threads:
    tid = t.get("id") or ""
    if tid == self_id or t.get("archivedAt"):
        continue
    title = t.get("title") or ""
    status = t.get("status") or ""
    if rx.search(title):
        matches.append((status, tid, title))

if not matches:
    print("none")
else:
    for status, tid, title in matches[:8]:
        print(f"  {tid} [{status}] {title}")
'

probe_root() {
	local label=$1 root=$2 out=$3 group_prefixes=${4:-0}
	{
		printf '%s (%s)\n' "$label" "$root"
		if [[ -z "$root" || ! -d "$root" ]]; then
			printf '  absent\n'
			return 0
		fi
		local raw rc=0 entry_count=-1
		if command -v dust >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
			entry_count=$(python3 -c 'import os, sys
try:
    print(len(os.listdir(sys.argv[1])))
except OSError:
    print(-1)
' "$root" 2>/dev/null || echo -1)
			raw=$(run_with_timeout "$PROBE_TIMEOUT" dust -x -d 1 -j -n 5000 "$root" 2>/dev/null) || rc=$?
			if ((rc == 124)); then
				printf '  unknown (timed out after %ss)\n' "$PROBE_TIMEOUT"
				return 0
			fi
			if [[ -n "$raw" ]]; then
				python3 -c "$PY_PARSE_DUST" "$TOP_N" "$group_prefixes" "$entry_count" <<<"$raw"
				return 0
			fi
		fi

		rc=0
		local du_bin="du"
		[[ -x /usr/bin/du ]] && du_bin="/usr/bin/du"
		raw=$(run_with_timeout "$PROBE_TIMEOUT" "$du_bin" -x -k -d 1 "$root" 2>/dev/null) || rc=$?
		if ((rc == 124)); then
			printf '  unknown (timed out after %ss)\n' "$PROBE_TIMEOUT"
			return 0
		fi
		if [[ -z "$raw" ]]; then
			printf '  unknown (unreadable or empty)\n'
			return 0
		fi
		if command -v python3 >/dev/null 2>&1; then
			python3 -c "$PY_PARSE_DU" "$root" "$TOP_N" "$group_prefixes" <<<"$raw"
		else
			printf '%s\n' "$raw" | sort -rn | head -n "$((TOP_N + 1))" | sed 's/^/    /'
		fi
	} >"$out"
}

probe_trash() {
	local out=$1
	{
		if [[ "$CHECK_TRASH" -eq 0 ]]; then
			printf 'skipped (--no-trash)\n'
			return 0
		fi
		if ! command -v osascript >/dev/null 2>&1; then
			printf 'unknown (osascript unavailable)\n'
			return 0
		fi
		local raw rc=0
		raw=$(run_with_timeout "$PROBE_TIMEOUT" osascript <<'APPLESCRIPT' 2>/dev/null
with timeout of 60 seconds
  tell application "Finder"
    set allNames to list folder (path to trash folder from user domain) with invisibles
  end tell
  set AppleScript's text item delimiters to linefeed
  return allNames as text
end timeout
APPLESCRIPT
		) || rc=$?
		if ((rc == 124)); then
			printf 'unknown (Finder listing timed out after %ss)\n' "$PROBE_TIMEOUT"
			return 0
		fi
		if ((rc != 0)); then
			printf 'unknown (Finder listing failed, exit %d)\n' "$rc"
			return 0
		fi
		if [[ -z "$raw" ]]; then
			printf 'empty (0 items)\n'
			return 0
		fi
		local total visible
		total=$(printf '%s\n' "$raw" | awk 'NF { c++ } END { print c + 0 }')
		visible=$(printf '%s\n' "$raw" | awk 'NF && $0 != ".DS_Store" { c++ } END { print c + 0 }')
		printf 'count: %d total (%d excluding .DS_Store)\n' "$total" "$visible"
		printf '%s\n' "$raw" | awk 'NF && $0 != ".DS_Store"' | head -n 15 | sed 's/^/  /'
		if ((visible > 15)); then
			printf '  ... (+%d more)\n' "$((visible - 15))"
		fi
	} >"$out"
}

probe_cleanup() {
	local out=$1
	{
		if [[ "$CHECK_CLEANUP" -eq 0 ]]; then
			printf 'skipped (--no-cleanup)\n'
			return 0
		fi
		if ! command -v cleanup >/dev/null 2>&1; then
			printf 'unavailable (cleanup not on PATH)\n'
			return 0
		fi
		local raw rc=0
		raw=$(run_with_timeout "$PROBE_TIMEOUT" cleanup --dry-run --json 2>/dev/null) || rc=$?
		if ((rc == 124)); then
			printf 'unknown (timed out after %ss; run individual --target probes)\n' "$PROBE_TIMEOUT"
			return 0
		fi
		if [[ -z "$raw" ]]; then
			printf 'unknown (exit %d, empty output)\n' "$rc"
			return 0
		fi
		if command -v python3 >/dev/null 2>&1; then
			python3 -c "$PY_PARSE_CLEANUP" "$rc" <<<"$raw"
		else
			printf '%s\n' "$raw" | head -c 400
			printf '\n'
		fi
	} >"$out"
}

probe_bb_threads() {
	local out=$1
	{
		if ! command -v bb >/dev/null 2>&1; then
			printf 'unavailable (bb not on PATH)\n'
			return 0
		fi
		local raw rc=0
		raw=$(run_with_timeout 10 bb thread list --limit 100 --json 2>/dev/null) || rc=$?
		if ((rc != 0)) || [[ -z "$raw" ]]; then
			printf 'unknown (bb thread list failed, exit %d)\n' "$rc"
			return 0
		fi
		if command -v python3 >/dev/null 2>&1; then
			python3 -c "$PY_PARSE_THREADS" "${BB_THREAD_ID:-}" <<<"$raw"
		else
			printf 'python3 unavailable to filter thread list\n'
		fi
	} >"$out"
}

darwin_tmp=""
if command -v getconf >/dev/null 2>&1; then
	darwin_tmp=$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)
	darwin_tmp=${darwin_tmp%/}
fi
shell_tmp=${TMPDIR:-}
shell_tmp=${shell_tmp%/}
claude_tmp="/private/tmp/claude-$(id -u)"

pids=()
probe_root "DARWIN_USER_TEMP_DIR" "$darwin_tmp" "$work_dir/r_darwin_tmp" 1 &
pids+=($!)
if [[ -n "$shell_tmp" && "$shell_tmp" != "$darwin_tmp" && "$shell_tmp" != "/private/tmp" && "$shell_tmp" != "/tmp" ]]; then
	probe_root "TMPDIR" "$shell_tmp" "$work_dir/r_shell_tmp" 1 &
	pids+=($!)
fi
probe_root "/private/tmp" "/private/tmp" "$work_dir/r_priv_tmp" 1 &
pids+=($!)
probe_root "claude-temp root" "$claude_tmp" "$work_dir/r_claude_tmp" 1 &
pids+=($!)
probe_root "BB thread-storage" "$HOME/.bb/thread-storage" "$work_dir/r_bb_storage" 0 &
pids+=($!)
probe_root "Managed worktrees" "$HOME/.trees" "$work_dir/r_trees" 0 &
pids+=($!)
probe_trash "$work_dir/r_trash" &
pids+=($!)
probe_cleanup "$work_dir/r_cleanup" &
pids+=($!)
probe_bb_threads "$work_dir/r_bb_threads" &
pids+=($!)

vol="/System/Volumes/Data"
[[ -d "$vol" ]] || vol="/"

printf '=== Pressure (%s) ===\n' "$vol"
if df_line=$(df -k "$vol" 2>/dev/null | awk 'NR==2'); then
	awk '{
    printf "free: %.2f GiB | used: %.2f GiB / %.2f GiB (%s) [df -k]\n",
      $4/1048576, $3/1048576, $2/1048576, $5
  }' <<<"$df_line"
else
	printf 'free: unknown (df failed)\n'
fi

if command -v sysctl >/dev/null 2>&1; then
	swap=$(sysctl -n vm.swapusage 2>/dev/null || echo "unknown")
	printf 'swap: %s\n' "$swap"
fi

if command -v tmutil >/dev/null 2>&1; then
	snaps=$(tmutil listlocalsnapshots / 2>/dev/null | grep -c '^com\.apple\.' || true)
	printf 'local APFS snapshots: %s\n' "$snaps"
fi

if [[ -x /usr/local/bin/empty-trash ]]; then
	printf 'empty-trash helper: installed (/usr/local/bin/empty-trash)\n'
else
	printf 'empty-trash helper: absent (use Finder osascript)\n'
fi

printf '\n=== Disk Janitor ===\n'
janitor_log="$HOME/.cache/disk-janitor.log"
if [[ -f "$janitor_log" ]]; then
	last_summary=$(grep -E '^disk-janitor:' "$janitor_log" | tail -n 1 || true)
	[[ -n "$last_summary" ]] && printf '%s\n' "$last_summary" || printf 'no summary line found\n'
	errs=$(tail -n 80 "$janitor_log" | grep -iE 'error|failed|denied|403|storage_cap_exceeded' | tail -n 4 || true)
	if [[ -n "$errs" ]]; then
		printf 'recent log errors:\n'
		printf '%s\n' "$errs" | sed 's/^/  /'
	fi
else
	printf 'absent (%s)\n' "$janitor_log"
fi

for pid in "${pids[@]}"; do
	wait "$pid" || true
done

printf '\n=== Concurrent Disk Threads ===\n'
cat "$work_dir/r_bb_threads"

printf '\n=== High-Yield Roots ===\n'
for f in r_darwin_tmp r_shell_tmp r_priv_tmp r_claude_tmp r_bb_storage r_trees; do
	[[ -f "$work_dir/$f" ]] && cat "$work_dir/$f"
done

printf '\n=== Trash (with invisibles) ===\n'
cat "$work_dir/r_trash"

printf '\n=== Native Cleanup Preview ===\n'
cat "$work_dir/r_cleanup"
