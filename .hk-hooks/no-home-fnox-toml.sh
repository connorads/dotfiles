#!/usr/bin/env bash
# no-home-fnox-toml: global fnox credentials live in ~/.config/fnox/config.toml.
# Running `fnox set` from $HOME without `-g` creates a stray ~/fnox.toml outside
# the protected config directory that fnox then loads from every child directory.
set -euo pipefail

found=()
for name in fnox.toml .fnox.toml fnox.local.toml .fnox.local.toml; do
	if [[ -e $name || -L $name ]]; then
		found+=("$name")
	fi
done

((${#found[@]} == 0)) && exit 0

printf '%s\n' "${found[@]}"
echo "no-home-fnox-toml: move global secrets into ~/.config/fnox/config.toml (use \`fnox set -g\`) and trash the root file" >&2
exit 1
