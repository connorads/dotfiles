#!/bin/bash
# @raycast.schemaVersion 1
# @raycast.title Toggle Tailscale DNS
# @raycast.mode silent
# @raycast.icon network
# @raycast.packageName Tailscale
# @raycast.keywords ts, tsdns, dns, adguard, adblock, tailscale
# @raycast.description Toggle Tailscale AdGuard DNS via sudo in Kitty

set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)

exec "$script_dir/.lib/kitty-run" --auto-close "Tailscale DNS" "$script_dir/.lib/tailscale-dns-toggle"
