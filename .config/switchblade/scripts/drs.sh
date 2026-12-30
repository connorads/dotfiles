#!/bin/bash
# @raycast.schemaVersion 1
# @raycast.title drs - Nix Darwin Rebuild
# @raycast.mode silent
# @raycast.icon wrench.and.screwdriver
# @raycast.packageName Nix
# @raycast.keywords drs, darwin, rebuild, nix
# @raycast.description Run drs in a Kitty window

set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)

exec "$script_dir/.lib/kitty-run" "drs" drs
