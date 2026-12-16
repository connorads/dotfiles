#!/usr/bin/env bats

# Behavioural tests for scripts/colab_job.sh using a fake `colab` CLI.
# Run: bats tests/ (from the skill root)

bats_require_minimum_version 1.5.0

setup() {
	SCRIPT="$BATS_TEST_DIRNAME/../scripts/colab_job.sh"
	FAKEBIN="$BATS_TEST_TMPDIR/fakebin"
	LOGFILE="$BATS_TEST_TMPDIR/colab.calls"
	CFG="$BATS_TEST_TMPDIR/task.json"
	mkdir -p "$FAKEBIN"
	export FAKE_LOG="$LOGFILE"
	export PATH="$FAKEBIN:$PATH"

	cat >"$FAKEBIN/colab" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$FAKE_LOG"

cfg=""
args=()
while [ $# -gt 0 ]; do
	case "$1" in
	--config)
		cfg=$2
		shift 2
		;;
	*)
		args+=("$1")
		shift
		;;
	esac
done

sub=${args[0]:-}
case "$sub" in
whoami)
	[ "${FAKE_AUTH_FAIL:-0}" = "0" ] || exit 1
	echo "Auth provider: oauth2"
	;;
usage)
	echo "Current balance: 100.00 compute units"
	;;
sessions)
	if [ -n "${FAKE_ORPHAN:-}" ]; then
		echo "[?] gpu-l4-other | Hardware: L4"
	fi
	if [ -s "$cfg" ]; then
		python3 -c 'import json,sys; [print(f"[{k}] ep-{k}") for k in json.load(open(sys.argv[1]))]' "$cfg"
	else
		echo "[colab] No active sessions found on server."
	fi
	;;
new)
	name=""
	gpu=""
	for ((i = 1; i < ${#args[@]}; i++)); do
		case "${args[$i]}" in
		-s) name=${args[$((i + 1))]} ;;
		--gpu) gpu=${args[$((i + 1))]} ;;
		esac
	done
	if [ -n "${FAKE_REJECT_GPU:-}" ] && [ "$gpu" = "$FAKE_REJECT_GPU" ]; then
		echo "[colab] Backend returned HTTP 503" >&2
		exit 1
	fi
	if [ "${FAKE_TIMEOUT_BUT_CREATED:-0}" = "1" ]; then
		python3 -c 'import json,sys,os; p=sys.argv[1]; d=json.load(open(p)) if os.path.exists(p) and os.path.getsize(p)>0 else {}; d[sys.argv[2]]={"endpoint":"ep"}; json.dump(d,open(p,"w"))' "$cfg" "$name"
		exit 1
	fi
	python3 -c 'import json,sys,os; p=sys.argv[1]; d=json.load(open(p)) if os.path.exists(p) and os.path.getsize(p)>0 else {}; d[sys.argv[2]]={"endpoint":"ep"}; json.dump(d,open(p,"w"))' "$cfg" "$name"
	echo "[colab] Session READY."
	;;
stop)
	name=""
	for ((i = 1; i < ${#args[@]}; i++)); do
		case "${args[$i]}" in
		-s) name=${args[$((i + 1))]} ;;
		esac
	done
	[ "${FAKE_STOP_FAIL:-0}" = "0" ] || exit 1
	python3 -c 'import json,sys,os; p=sys.argv[1]; d=json.load(open(p)) if os.path.exists(p) and os.path.getsize(p)>0 else {}; d.pop(sys.argv[2], None); json.dump(d,open(p,"w"))' "$cfg" "$name"
	echo "[colab] Session terminated."
	;;
exec)
	cat >/dev/null
	echo "FAKE_EXEC_OK"
	;;
*)
	echo "unexpected fake colab subcommand: $sub" >&2
	exit 2
	;;
esac
SH
	chmod +x "$FAKEBIN/colab"
}

@test "rejects relative config paths" {
	run "$SCRIPT" preflight relative.json
	[ "$status" -eq 1 ]
	[[ "$output" == *"config must be an absolute path"* ]]
}

@test "preflight exits 3 with actionable message when auth is missing" {
	FAKE_AUTH_FAIL=1 run "$SCRIPT" preflight "$CFG"
	[ "$status" -eq 3 ]
	[[ "$output" == *"AUTH_MISSING"* ]]
}

@test "preflight checks whoami, usage, and sessions" {
	run "$SCRIPT" preflight "$CFG"
	[ "$status" -eq 0 ]
	[[ "$output" == *"Current balance:"* ]]
	grep -q "whoami" "$LOGFILE"
	grep -q "usage" "$LOGFILE"
	grep -q "sessions" "$LOGFILE"
}

@test "grab falls back to next GPU and handles +hm high-mem flag" {
	FAKE_REJECT_GPU=L4 GRAB_SLEEP_SECONDS=0 run "$SCRIPT" grab "$CFG" job1 L4 A100+hm
	[ "$status" -eq 0 ]
	[[ "$output" == *"GRABBED A100+hm"* ]]
	grep -q -- "--gpu A100 --high-mem" "$LOGFILE"
}

@test "grab detects session created despite CLI timeout" {
	FAKE_TIMEOUT_BUT_CREATED=1 GRAB_SLEEP_SECONDS=0 run "$SCRIPT" grab "$CFG" job2 T4
	[ "$status" -eq 0 ]
	[[ "$output" == *"recovered after timeout"* ]]
}

@test "spawn rejects invalid env arg without = separator" {
	run "$SCRIPT" spawn "$CFG" job1 /content/run.py /content/run.log BADENV
	[ "$status" -eq 1 ]
	[[ "$output" == *"invalid env arg"* ]]
}

@test "teardown stops only own sessions and ignores orphan [?] sessions" {
	printf '{"mine":{"endpoint":"ep-mine"}}\n' >"$CFG"
	FAKE_ORPHAN=1 run "$SCRIPT" teardown "$CFG"
	[ "$status" -eq 0 ]
	[[ "$output" == *"TEARDOWN_OK"* ]]
	grep -q -- "stop -s mine" "$LOGFILE"
	! grep -q -- "gpu-l4-other" "$LOGFILE"
}

@test "teardown keeps fuse armed and exits 5 when stop fails" {
	printf '{"stuck":{"endpoint":"ep-stuck"}}\n' >"$CFG"
	"$SCRIPT" fuse "$CFG" 10
	fuse_pid=$(cat "$CFG.fuse.pid")
	FAKE_STOP_FAIL=1 run "$SCRIPT" teardown "$CFG"
	[ "$status" -eq 5 ]
	[[ "$output" == *"TEARDOWN_INCOMPLETE: stuck"* ]]
	kill -0 "$fuse_pid"
	kill "$fuse_pid" 2>/dev/null || true
}
