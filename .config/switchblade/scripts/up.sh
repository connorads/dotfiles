#!/bin/bash
# @raycast.schemaVersion 1
# @raycast.title up - Update System
# @raycast.mode silent
# @raycast.icon arrow.triangle.2.circlepath
# @raycast.packageName Nix
# @raycast.keywords up, update, upgrade, nix, brew, mise
# @raycast.needsConfirmation true
# @raycast.argument1 { "type": "text", "placeholder": "flags e.g. --frozen or --os", "optional": true }
# @raycast.description Run up in a Kitty window

set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)

if [[ -n ${1:-} ]]; then
	read -r -a args <<<"$1"
	exec "$script_dir/.lib/kitty-run" "up" up "${args[@]}"
fi

exec "$script_dir/.lib/kitty-run" "up" up
