#!/usr/bin/env bash
# bats-tests: run the zsh bats suites (.config/zsh/tests). Two modes:
#   bats-tests.sh <staged-file>...   only the suites those files touch (hk)
#   bats-tests.sh --all              the whole suite, via `mise run zsh-tests`
# A missing runner warns and exits 0 - the gate never bricks a commit it can't
# evaluate (same posture as ts-typecheck.sh / skill-tests.sh).
set -euo pipefail

cd "$HOME"

# The dhk and pre-commit wrappers export GIT_DIR/GIT_WORK_TREE for the bare-repo
# layout, git exports GIT_INDEX_FILE to hooks, and hk passes all three to every
# step. Test suites must not inherit them: a bare `git` in a suite would target
# the real dotfiles repo instead of its own fixture, and GIT_DIR beats cwd
# discovery, so a suite's `cd` into a temp repo is no defence. GIT_INDEX_FILE
# alone is enough to make a fixture's `git add` overwrite the dotfiles index.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

TESTS_DIR=.config/zsh/tests

# Apple Bash can dispatch the suites, but some tests require Bash 5.
if ((BASH_VERSINFO[0] < 5)); then
	for bin_dir in "/etc/profiles/per-user/${USER:-${LOGNAME:-}}/bin" \
		/run/current-system/sw/bin "$HOME/.nix-profile/bin" \
		/nix/var/nix/profiles/default/bin /opt/homebrew/bin; do
		if [[ -x $bin_dir/bash ]] && "$bin_dir/bash" -c '((BASH_VERSINFO[0] >= 5))'; then
			export PATH="$bin_dir:$PATH"
			break
		fi
	done
fi

# Whether a tool can actually RUN, not merely resolve. `command -v` is not
# enough: mise plants a shim on PATH for every tool in its registry, so the name
# resolves on a machine where no version is set - and the shim then exits 1
# ("No version is set for shim"), turning this warn-and-skip into a hard failure.
runs() { command -v "$1" >/dev/null 2>&1 && "$@" >/dev/null 2>&1; }

if ! runs bats --version; then
	echo "bats-tests: bats absent; skipping (run 'mise run zsh-tests')" >&2
	exit 0
fi

if [[ ${1:-} == "--all" ]]; then
	# Delegate so the -j / rush wiring stays defined in one place.
	if ! runs mise --version; then
		echo "bats-tests: mise absent; skipping full suite" >&2
		exit 0
	fi
	exec mise run zsh-tests
fi

# A staged suite runs itself. A staged script runs the suite named after it,
# plus any suite that names it - `-w` so a short stem like `rl` matches
# `rl-kill` but not `curl`. The exact up, dotfiles, dhk and cleanup
# routes avoid ordinary-word matches.
select_suites() {
	for f in "$@"; do
		case $f in
		"$TESTS_DIR"/*.bats)
			echo "$f"
			;;
		.config/nix/modules/bb-service-launcher.nix | .config/nix/modules/darwin-server.nix)
			echo "$TESTS_DIR/bb-deploy.bats"
			;;
		.config/zsh/functions/nix/up)
			echo "$TESTS_DIR/up.bats"
			;;
		.config/zsh/functions/git/dotfiles)
			echo "$TESTS_DIR/dotfiles.bats"
			;;
		.config/zsh/functions/dhk)
			echo "$TESTS_DIR/dhk.bats"
			;;
		.config/zsh/functions/cleanup)
			printf '%s\n' "$TESTS_DIR"/{cleanup,cleanup-agent-temp,disk-janitor}.bats
			;;
		# A case pattern's `*` crosses `/`, so the .claude arm covers both the
		# top-level scripts (statusline.sh, subagent-statusline.sh) and hooks/.
		.config/zsh/functions/* | src/caffeine/* | src/memwatch/* | src/vox/* | .claude/*.sh)
			stem=$(basename "$f")
			stem=${stem%.sh}
			if [[ -f $TESTS_DIR/$stem.bats ]]; then
				echo "$TESTS_DIR/$stem.bats"
			fi
			grep -rlw --include='*.bats' -- "$stem" "$TESTS_DIR" 2>/dev/null || true
			;;
		# The Connorads Vale style's only proof of life: most of its rules have
		# zero corpus hits, so a clean `vale` run says nothing about whether
		# they load. Staging a rule runs the fixtures that do. .vale.ini is the
		# other half - it decides which formats each rule is scoped to, and the
		# suite lints through the real config rather than a copy.
		.config/vale/* | .vale.ini)
			echo "$TESTS_DIR/vale-style.bats"
			;;
		# pin-audit's implementation is TypeScript under ~/src; the bats suite
		# is still its CLI contract, so staged sources have to run it.
		src/pin-audit/*)
			echo "$TESTS_DIR/pin-audit.bats"
			;;
		# .zshenv sits under no functions/** root, so the stem rule cannot
		# reach it; name its suite explicitly.
		.zshenv)
			echo "$TESTS_DIR/zshenv.bats"
			;;
		# Same as .zshenv: no functions/** root reaches it, so the stem rule
		# cannot. Its suite guards what may write to stdout at the first
		# prompt, which is exactly what editing .zshrc puts at risk.
		.zshrc)
			echo "$TESTS_DIR/zshrc.bats"
			;;
		# skl's fzf picker is a shell script whose contract is a bats suite -
		# it drives the real bin/pick through fzf on a throwaway tmux socket.
		# Only bin/ maps here; the TS half is covered by ts-tests-scoped.
		src/skl/bin/*)
			echo "$TESTS_DIR/skl-pick.bats"
			;;
		# The commit-time TS test gate carries its harness contract as a bats
		# suite; staging the gate script runs its suite.
		.hk-hooks/ts-tests.sh)
			echo "$TESTS_DIR/ts-tests.bats"
			;;
		esac
	done
}

suites=$(select_suites "$@" | sort -u)

if [[ -z $suites ]]; then
	exit 0
fi

echo "bats-tests: $(echo "$suites" | wc -l | tr -d ' ') suite(s)"
if ! runs rush --version; then
	# shellcheck disable=SC2086  # newline-separated paths, none contain spaces
	exec bats $suites
fi
export BATS_PARALLEL_BINARY_NAME=rush

# These long suites have isolated tests, so their tests run side by side too.
# up.bats alone takes about three minutes one test at a time.
long=()
short=()
for suite in $suites; do
	case ${suite##*/} in
	up.bats | cleanup.bats) long+=("$suite") ;;
	*) short+=("$suite") ;;
	esac
done

fail=0
if [ ${#short[@]} -gt 0 ]; then
	bats -j 4 --no-parallelize-within-files "${short[@]}" || fail=1
fi
if [ ${#long[@]} -gt 0 ]; then
	bats -j 6 "${long[@]}" || fail=1
fi
exit "$fail"
