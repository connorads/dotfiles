#!/usr/bin/env bash
# Unattended Google Colab job helpers scoped to one --config state file, so
# parallel agents never touch each other's VMs.
set -euo pipefail

die() {
	echo "colab_job: $*" >&2
	exit 1
}

command -v colab >/dev/null 2>&1 || die "colab not found on PATH (install google-colab-cli)"
command -v python3 >/dev/null 2>&1 || die "python3 not found on PATH"

[ $# -ge 2 ] || die "usage: colab_job.sh <preflight|grab|adopt|fuse|spawn|tail|cancel|tunnel|teardown> <config> [args]"
cmd=$1
config=$2
shift 2

case "$config" in
/*) ;;
*) die "config must be an absolute path: $config" ;;
esac

mkdir -p "$(dirname -- "$config")"
# COLAB_AUTH=adc selects gcloud Application Default Credentials.
C=(colab ${COLAB_AUTH:+--auth="$COLAB_AUTH"} --config "$config")

own_sessions() {
	[ -s "$config" ] || return 0
	python3 -I -c 'import json,sys; data=json.load(open(sys.argv[1])); print("\n".join(data.keys()))' "$config"
}

has_session() {
	local target=$1
	grep -Fxq -- "$target" <<<"$(own_sessions)"
}

# Endpoints on the account that this config does not track, one per line,
# optionally only those with the given hardware label.
unnamed() {
	"${C[@]}" sessions </dev/null 2>/dev/null |
		sed -n "s/^\\[?\\] \\([^ ]*\\) | Hardware: ${1:-.*} |.*/\\1/p" | sort
}

# Track an existing VM under a name. `colab sessions` drops the entry if the
# endpoint is gone, and otherwise fills in its connection details.
adopt() {
	python3 -I - "$config" "$1" "$2" <<'PY'
import json
import os
import sys

path, name, endpoint = sys.argv[1:]
data = {}
if os.path.exists(path) and os.path.getsize(path):
    with open(path) as fp:
        data = json.load(fp)
data[name] = {"name": name, "token": "", "url": "", "endpoint": endpoint}
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as fp:
    json.dump(data, fp)
PY
	"${C[@]}" sessions </dev/null >/dev/null 2>&1
	has_session "$1"
}

case "$cmd" in
preflight)
	# whoami never opens a browser; failure means cached sign-in is missing and
	# a human must sign in once.
	"${C[@]}" whoami </dev/null >/dev/null 2>&1 || {
		if [ -z "${COLAB_AUTH:-}" ] && colab --auth=adc --config "$config" whoami </dev/null >/dev/null 2>&1; then
			echo "AUTH_IS_ADC: export COLAB_AUTH=adc for this script and pass --auth=adc to every colab command" >&2
			exit 3
		fi
		echo "AUTH_MISSING: ask the user to run 'colab usage' once in a terminal to sign in" >&2
		exit 3
	}
	"${C[@]}" usage </dev/null
	"${C[@]}" sessions </dev/null
	;;

grab)
	# grab <name> <target>...: try hardware targets in order until assigned.
	# Supports CPU, T4, L4, G4, A100, H100, plus +hm suffix for --high-mem.
	[ $# -ge 2 ] || die "usage: grab <config> <name> <target>..."
	name=$1
	shift
	deadline=$(($(date +%s) + ${GRAB_MAX_MINUTES:-30} * 60))
	while :; do
		if has_session "$name"; then
			echo "ALREADY_ASSIGNED $name"
			exit 0
		fi
		for spec in "$@"; do
			base=${spec%+hm}
			flags=()
			if [ "$base" != "CPU" ] && [ "$base" != "cpu" ]; then
				flags+=(--gpu "$base")
			fi
			if [ "$spec" != "$base" ]; then
				flags+=(--high-mem)
			fi
			before=$(unnamed) || true
			# A card can take minutes to arrive, and the CLI only waits 120 s.
			if said=$(COLAB_CLI_REQUEST_TIMEOUT="${GRAB_REQUEST_SECONDS:-420}" COLAB_CLI_ASSIGN_RETRIES=0 \
				"${C[@]}" new -s "$name" "${flags[@]}" </dev/null 2>&1); then
				echo "GRABBED $spec"
				exit 0
			fi
			echo "$said" >&2
			case "$said" in *"timed out"*) ;; *) continue ;; esac
			# The CLI names a VM only once the reply arrives, so a request that
			# timed out can leave a billed VM behind that blocks the next one.
			label=$base
			case "$label" in cpu) label=CPU ;; esac
			for _ in 1 2 3; do
				fresh=$(comm -13 <(echo "$before") <(unnamed "$label"))
				[ -z "$fresh" ] || break
				sleep "${GRAB_SETTLE_SECONDS:-10}"
			done
			[ -n "$fresh" ] || continue
			# Only one GPU fits on an account, so a new one of the right kind is ours.
			if [ "$label" != CPU ] && [ "$(wc -l <<<"$fresh")" -eq 1 ] && adopt "$name" "$fresh"; then
				echo "GRABBED $spec (adopted after timeout)"
				exit 0
			fi
			echo "ORPHAN after a timed-out request: $fresh. If it is yours, run: adopt <config> <name> <endpoint>" >&2
			exit 6
		done
		[ "$(date +%s)" -lt "$deadline" ] || {
			echo "GRAB_TIMEOUT: none of $* assigned" >&2
			exit 4
		}
		sleep "${GRAB_SLEEP_SECONDS:-30}"
	done
	;;

adopt)
	# adopt <name> <endpoint>: track a VM that a cut-off request left unnamed.
	[ $# -eq 2 ] || die "usage: adopt <config> <name> <endpoint>"
	! has_session "$1" || die "this config already has a session named $1"
	grep -Fxq -- "$2" <<<"$(unnamed)" || die "no unnamed session has the endpoint $2"
	adopt "$1" "$2" || die "could not adopt $2"
	echo "ADOPTED $1 $2"
	;;

fuse)
	# fuse <minutes>: local agent-independent watchdog that stops only VMs
	# tracked in this config file at the deadline.
	minutes=${1:?usage: fuse <config> <minutes>}
	case "$minutes" in
	'' | *[!0-9]*) die "minutes must be a positive integer: $minutes" ;;
	esac
	[ "$minutes" -gt 0 ] || die "minutes must be > 0"
	if [ -f "$config.fuse.pid" ]; then
		kill "$(cat "$config.fuse.pid")" 2>/dev/null || true
		rm -f "$config.fuse.pid"
	fi
	# shellcheck disable=SC2016
	nohup bash -c '
      sleep_pid=""
      trap '\''[ -n "$sleep_pid" ] && kill "$sleep_pid" 2>/dev/null || true; exit 0'\'' TERM INT
      sleep $(( $2 * 60 )) &
      sleep_pid=$!
      wait "$sleep_pid"
      for n in $(python3 -I -c "import json,sys; print(\"\n\".join(json.load(open(sys.argv[1])).keys()))" "$1" 2>/dev/null); do
        colab ${COLAB_AUTH:+--auth="$COLAB_AUTH"} --config "$1" stop -s "$n" </dev/null || true
      done
      echo "FUSE_FIRED $(date -u +%FT%TZ)"
    ' fuse "$config" "$minutes" >"$config.fuse.log" 2>&1 </dev/null 3>&- &
	echo $! >"$config.fuse.pid"
	echo "FUSE_ARMED pid=$! minutes=$minutes config=$config"
	;;

spawn)
	# spawn <name> <remote-script> <remote-log> [KEY=VALUE...]: launch a remote
	# .py or .sh script detached from the Jupyter kernel with exit-code capture.
	[ $# -ge 3 ] || die "usage: spawn <config> <name> <remote-script> <remote-log> [KEY=VALUE...]"
	name=$1
	script=$2
	log=$3
	shift 3
	envs=(--env "JOB_SCRIPT=$script" --env "JOB_LOG=$log")
	keys=""
	for kv in "$@"; do
		case "$kv" in
		*=*)
			k=${kv%%=*}
			envs+=(--env "$kv")
			keys+="$k,"
			;;
		*) die "invalid env arg (expected KEY=VALUE): $kv" ;;
		esac
	done
	envs+=(--env "JOB_KEYS=$keys")
	"${C[@]}" exec -s "$name" --timeout 60 "${envs[@]}" <<'PY'
import os
import pathlib
import subprocess

job = {k: os.environ.pop(k) for k in ("JOB_SCRIPT", "JOB_LOG", "JOB_KEYS")}
env = dict(os.environ)
for k in filter(None, job["JOB_KEYS"].split(",")):
    os.environ.pop(k, None)

script = job["JOB_SCRIPT"]
log = job["JOB_LOG"]
exit_file = log + ".exit"
pid_file = log + ".pid"

pathlib.Path(log).parent.mkdir(parents=True, exist_ok=True)
for stale in (exit_file, pid_file):
    try:
        os.remove(stale)
    except FileNotFoundError:
        pass

runner = 'python3 -u "$1"' if script.endswith(".py") else 'bash "$1"'
wrapper = f'{runner}; rc=$?; printf "%s\\n" "$rc" > "$2"; exit "$rc"'

with open(log, "ab") as log_fp:
    proc = subprocess.Popen(
        ["bash", "-c", wrapper, "_", script, exit_file],
        env=env,
        stdout=log_fp,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        cwd="/content",
        start_new_session=True,
    )

pathlib.Path(pid_file).write_text(f"{proc.pid}\n")
print(f"SPAWNED pid={proc.pid} log={log}")
PY
	;;

tail)
	# tail <name> <remote-log> [lines]: print bounded log tail plus liveness
	# and exit status while keeping the Colab session active.
	[ $# -ge 2 ] || die "usage: tail <config> <name> <remote-log> [lines]"
	name=$1
	log=$2
	lines=${3:-40}
	"${C[@]}" exec -s "$name" --timeout 60 --env "JOB_LOG=$log" --env "JOB_LINES=$lines" <<'PY'
import os
import pathlib

log = pathlib.Path(os.environ.pop("JOB_LOG"))
lines = int(os.environ.pop("JOB_LINES"))

if log.exists():
    content = log.read_text(errors="replace").splitlines()
    if content:
        print("\n".join(content[-lines:]))
    else:
        print("EMPTY_LOG")
else:
    print("NO_LOG")

pidfile = pathlib.Path(str(log) + ".pid")
exitfile = pathlib.Path(str(log) + ".exit")
running = False
pid = None

if pidfile.exists():
    pid = int(pidfile.read_text().strip())
    try:
        waited_pid, _ = os.waitpid(pid, os.WNOHANG)
        running = waited_pid == 0
    except ChildProcessError:
        try:
            os.kill(pid, 0)
            running = True
        except ProcessLookupError:
            running = False

if running:
    print(f"JOB_RUNNING pid={pid}")
else:
    code = exitfile.read_text().strip() if exitfile.exists() else "unknown"
    print(f"JOB_EXITED code={code}")
PY
	;;

cancel)
	# cancel <name> <remote-log>: terminate a detached job process group without
	# stopping the VM.
	[ $# -eq 2 ] || die "usage: cancel <config> <name> <remote-log>"
	"${C[@]}" exec -s "$1" --timeout 60 --env "JOB_LOG=$2" <<'PY'
import os
import pathlib
import signal

log = pathlib.Path(os.environ.pop("JOB_LOG"))
pidfile = pathlib.Path(str(log) + ".pid")
if not pidfile.exists():
    print("NO_PIDFILE")
else:
    pid = int(pidfile.read_text().strip())
    try:
        os.killpg(pid, signal.SIGTERM)
        print(f"CANCELLED pgid={pid}")
    except ProcessLookupError:
        print(f"ALREADY_EXITED pid={pid}")
PY
	;;

tunnel)
	# tunnel <name> <local-port> <remote-port>: forward a VM loopback port to
	# 127.0.0.1:<local-port> via colab ssh --proxy-mode.
	[ $# -eq 3 ] || die "usage: tunnel <config> <name> <local-port> <remote-port>"
	command -v ssh >/dev/null 2>&1 || die "ssh not found on PATH"
	command -v nc >/dev/null 2>&1 || die "nc not found on PATH"
	name=$1
	local_port=$2
	remote_port=$3
	proxy_cmd=$(python3 -c 'import shlex,sys; print(shlex.join([*sys.argv[2:],"ssh","--proxy-mode","-s",sys.argv[1]]))' "$name" "${C[@]}")
	ssh -N -L "127.0.0.1:$local_port:127.0.0.1:$remote_port" \
		-o StrictHostKeyChecking=no \
		-o UserKnownHostsFile=/dev/null \
		-o ControlMaster=no \
		-o ControlPath=none \
		-o ExitOnForwardFailure=yes \
		-o ServerAliveInterval=15 \
		-o ProxyCommand="$proxy_cmd" \
		root@colab-runtime >"$config.tunnel.$local_port.log" 2>&1 </dev/null &
	pid=$!
	echo "$pid" >"$config.tunnel.$local_port.pid"
	for _ in $(seq 1 30); do
		if nc -z 127.0.0.1 "$local_port" 2>/dev/null; then
			echo "TUNNEL_UP 127.0.0.1:$local_port pid=$pid"
			exit 0
		fi
		kill -0 "$pid" 2>/dev/null || {
			cat "$config.tunnel.$local_port.log" >&2
			die "tunnel exited early"
		}
		sleep 1
	done
	die "tunnel not listening after 30s (see $config.tunnel.$local_port.log)"
	;;

teardown)
	# Stop only sessions owned by this config, close tunnels, verify via
	# `colab sessions`, and disarm the fuse only once empty.
	for n in $(own_sessions); do
		"${C[@]}" stop -s "$n" </dev/null || echo "STOP_FAILED $n" >&2
	done
	shopt -s nullglob
	for f in "$config".tunnel.*.pid; do
		kill "$(cat "$f")" 2>/dev/null || true
		rm -f "$f"
	done
	shopt -u nullglob
	"${C[@]}" sessions </dev/null
	remaining=$(own_sessions) || die "TEARDOWN_INCOMPLETE: unable to read config"
	if [ -n "$remaining" ]; then
		printf 'TEARDOWN_INCOMPLETE: %s\n' "${remaining//$'\n'/ }" >&2
		exit 5
	fi
	if [ -f "$config.fuse.pid" ]; then
		kill "$(cat "$config.fuse.pid")" 2>/dev/null || true
		rm -f "$config.fuse.pid"
	fi
	echo "TEARDOWN_OK $(date -u +%FT%TZ)"
	;;

*)
	die "unknown subcommand: $cmd"
	;;
esac
