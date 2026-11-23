#!/usr/bin/env bash
# Copies the laptop's filters.json to the VM over Tailscale SSH. sema
# reads the new file at its next sync, without a restart.
#
# Usage: deploy/filters.sh [<user>@<full tailnet name>]
# The default is SEMA_DEPLOY_HOST in .env.

set -o errexit -o nounset -o pipefail

host=${1:-$("$(dirname "$0")/host.sh")}
filters=${SEMA_STATE_DIR:-$HOME/.local/state/sema}/filters.json

tailscale ssh "$host" sudo install --owner sema --group sema --mode 0644 \
  /dev/stdin /var/lib/sema/filters.json <"$filters"
echo "Copied $filters to $host"
