#!/usr/bin/env bash
# caffeine-reconcile.sh: the backstop half of lid mode's two-layer safety model.
#
# A lid session raises the SleepDisabled kernel flag, which has no process to
# hang its lifetime on. Layer 1 is the supervisor in caffeine-lib.sh, whose trap
# clears the flag on every *ordinary* exit — manual stop, deadline expiry,
# SIGTERM. That covers everything except the cases where no trap can run:
# SIGKILL, a crash, a kernel panic and a reboot. This is layer 2 for exactly those.
#
# A launchd agent (dev.connorads.tmux-caffeine-reconcile) runs it every 5 min
# AND at load. RunAtLoad is what covers the panic and reboot cases: the flag
# survives a reboot, so without it a panicked Mac would come back up unable to
# sleep, with nothing on screen saying why.
#
# Neither layer alone is sufficient. The supervisor misses the panic; this alone
# would leave up to 5 minutes of wrong state on every normal stop.
#
# Errors are logged, never swallowed: capture the exit code and stderr rather
# than >/dev/null.

set -euo pipefail

# shellcheck disable=SC1007  # `CDPATH= cd` is the env-prefix idiom
SELF_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# Shared keep-awake vocabulary (caffeine_state / caffeine_sleep_disabled /
# caffeine_clear_sleep_disabled / CAFFEINE_PIDFILE).
# shellcheck source=/dev/null
. "$SELF_DIR/caffeine-lib.sh"

LOG="${CAFFEINE_RECONCILE_LOG:-$HOME/.cache/tmux-caffeine-reconcile.log}"

mkdir -p "$(dirname "$LOG")"

log() {
	printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S')" "$1" >>"$LOG"
}

# 1. Flag clear ⇒ nothing to reconcile. The overwhelmingly common case, and the
#    only one that must stay cheap: this runs every 5 minutes forever.
if ! caffeine_sleep_disabled; then
	exit 0
fi

# 2. Flag set with a live lid session behind it ⇒ this is the normal case, and
#    the session owns the flag until its own deadline. Leave it alone.
state="$(caffeine_state)"
if [ "$state" = "ON-LID" ]; then
	exit 0
fi

# 3. Flag set with nothing holding it: the supervisor was SIGKILLed, crashed,
#    panicked, or the Mac rebooted with the flag persisted. Clear it — a Mac
#    that cannot sleep, with nothing on screen saying so, is precisely the
#    failure lid mode was built to avoid creating.
set +e
clear_err=$(caffeine_clear_sleep_disabled 2>&1 >/dev/null)
rc=$?
set -e

if [ "$rc" -ne 0 ]; then
	log "CLEAR FAILED rc=$rc state=$state${clear_err:+ err=${clear_err//$'\n'/ }}"
elif caffeine_sleep_disabled; then
	# pmset returned 0 but the flag is still up — the same does-not-stick failure
	# caffeine_start_lid reads back against, seen from the other end.
	log "CLEAR INEFFECTIVE state=$state (pmset rc=0, SleepDisabled still set)"
else
	log "cleared stray SleepDisabled state=$state"
fi
