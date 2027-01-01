#!/usr/bin/env bash
# ts-tests: run first-party TypeScript project test suites. Two modes:
#   ts-tests.sh <staged-file>...   only the projects those files touch (hk)
#   ts-tests.sh --all              every discovered project declaring scripts.test
# A missing runner, jq, or node_modules warns and exits 0 - the gate never
# bricks a commit it can't evaluate (same posture as ts-typecheck.sh /
# bats-tests.sh). A failing suite exits 1: that is the point of the gate.
#
# One discovering step rather than one step per project, so a project added
# tomorrow is gated the day it exists - the enumeration trap that left
# .pi/agent/extensions/agent-guard ungated is exactly what this avoids.
set -euo pipefail

cd "$HOME"

# The dhk and pre-commit wrappers export GIT_DIR/GIT_WORK_TREE for the bare-repo
# layout, git exports GIT_INDEX_FILE to hooks, and hk passes all three to every
# step. Test suites must not inherit them: a bare `git` in a suite would target
# the real dotfiles repo instead of its own fixture, and GIT_DIR beats cwd
# discovery, so a suite's `cd` into a temp repo is no defence. GIT_INDEX_FILE
# alone is enough to make a fixture's `git add` overwrite the dotfiles index.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

# Invariant: these roots are duplicated in hk.pkl's `ts-tests-scoped` glob - a
# root here that hk doesn't glob is never reached at commit time, and a root hk
# globs but this misses is a silent skip. gate-coverage.py asserts both.
ROOTS="src/skl src/pin-audit src/agent-guard src/opencode-plugins src/bb-plugins .pi/agent/extensions .config/opencode .config/hex"

# Whether a tool can actually RUN, not merely resolve. `command -v` is not
# enough: mise plants a shim on PATH for every tool in its registry, so the name
# resolves on a machine where no version is set - and the shim then exits 1
# ("No version is set for shim"), turning these warn-and-skips into hard
# failures.
runs() { command -v "$1" >/dev/null 2>&1 && "$@" >/dev/null 2>&1; }

if ! runs jq --version; then
	echo "ts-tests: jq absent; skipping (run 'mise run ts-checks')" >&2
	exit 0
fi

# The project a file belongs to: the nearest ancestor directory holding a
# package.json. So agent-guard/guard.ts resolves to agent-guard, while
# web-search/core.mjs (no package.json of its own) resolves to the extensions
# dir above it. Walking stops at the work-tree root - there is no ~/package.json.
project_of() {
	local dir=${1#"$HOME"/}
	dir=$(dirname "$dir")
	while [ "$dir" != "." ] && [ "$dir" != "/" ]; do
		if [ -f "$dir/package.json" ]; then
			printf '%s\n' "$dir"
			return 0
		fi
		dir=$(dirname "$dir")
	done
	return 0
}

# The package manager, read off the lockfile rather than hardcoded, walking up
# for a project that shares its parent's lockfile. Always `run test`, never a
# runner directly, so the project's own scripts.test stays the single source of
# truth - that is what keeps node --test, vitest run and bun test all working
# through one dispatch.
runner_of() {
	local dir=$1
	while :; do
		if [ -f "$dir/bun.lock" ]; then
			printf 'bun\n'
			return 0
		fi
		if [ -f "$dir/pnpm-lock.yaml" ]; then
			printf 'pnpm\n'
			return 0
		fi
		[ "$dir" != "." ] || return 1
		dir=$(dirname "$dir")
	done
}

if [ "${1:-}" = "--all" ]; then
	roots_present=""
	for root in $ROOTS; do
		if [ -d "$root" ]; then roots_present="${roots_present:+$roots_present }$root"; fi
	done
	if [ -z "$roots_present" ]; then exit 0; fi
	# shellcheck disable=SC2086  # deliberate split: a fixed, space-free root list
	projects=$(find $roots_present -name package.json -not -path '*/node_modules/*' |
		sed 's#/package\.json$##' | sort -u)
else
	projects=$({
		for f in "$@"; do project_of "$f"; done
		# OpenCode and pi load the agent-guard core in-process.
		for f in "$@"; do
			if [[ ${f#"$HOME"/} == src/agent-guard/src/* ]]; then
				printf '%s\n' src/opencode-plugins .config/opencode .pi/agent/extensions/agent-guard
			fi
		done
	} | sort -u)
fi

# A suite that stops making progress would otherwise hold the commit queue.
export limit=${TS_TESTS_SUITE_SECONDS:-120}
export bounded=""
if runs timeout 5 true; then
	bounded="timeout -k 5 $limit"
else
	echo "ts-tests: timeout absent; suites run without a time limit" >&2
fi

# Output is held until the suite ends, so parallel suites do not interleave.
run_suite() {
	local runner=$1 project=$2 out status=0
	# shellcheck disable=SC2086  # bounded is a command prefix, or empty
	out=$(cd "$project" && $bounded "$runner" run test 2>&1) || status=$?
	printf 'ts-tests: %s run test (%s)\n%s\n' "$runner" "$project" "$out"
	if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
		echo "ts-tests: $project exceeded its ${limit}s limit and was stopped"
	fi
	[ "$status" -eq 0 ]
}
export -f run_suite

suites=()
for project in $projects; do
	[ -f "$project/package.json" ] || continue

	# A project with no test script is skipped silently: typecheck-only tooling
	# packages are legitimately test-free.
	if [ -z "$(jq -r '.scripts.test // empty' "$project/package.json" 2>/dev/null)" ]; then
		continue
	fi

	if ! runner=$(runner_of "$project"); then
		echo "ts-tests: no lockfile for $project; skipping" >&2
		continue
	fi

	if ! runs "$runner" --version; then
		echo "ts-tests: $runner absent; skipping $project (run 'mise run ts-checks')" >&2
		continue
	fi

	if [ ! -d "$project/node_modules" ]; then
		echo "ts-tests: skipping $project (node_modules absent; run 'mise run ts-checks')" >&2
		continue
	fi

	suites+=("$runner" "$project")
done

if [ ${#suites[@]} -eq 0 ]; then exit 0; fi

# xargs runs every suite even after one fails, so one broken project cannot mask
# another.
printf '%s\n' "${suites[@]}" |
	xargs -n2 -P"${TS_TESTS_JOBS:-3}" bash -c 'run_suite "$1" "$2"' _ || exit 1
