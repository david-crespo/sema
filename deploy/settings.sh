#!/usr/bin/env bash
# Writes sema's settings on the VM over Tailscale SSH, then restarts sema
# if it is running, and copies the filters with filters.sh. /etc/sema/sema.env
# gets the mode, the allowed host, and the token lines of this checkout's .env
# (see tokens.sh). deploy.sh keeps the mode and the allowed host from this
# file and replaces only the tokens.
#
# Usage: deploy/settings.sh <simulate|live> [<user>@<full tailnet name>]
# The default is SEMA_DEPLOY_HOST in .env.

set -o errexit -o nounset -o pipefail

mode=${1:?usage: deploy/settings.sh <simulate|live> [<user>@<full tailnet name>]}
host=${2:-$("$(dirname "$0")/host.sh")}
cd "$(dirname "$0")/.."

tokens=$(deploy/tokens.sh)

{
  echo "SEMA_MODE=$mode"
  echo "SEMA_ALLOWED_HOSTS=${host#*@}"
  echo "$tokens"
} | tailscale ssh "$host" sudo install --mode 0600 /dev/stdin /etc/sema/sema.env

tailscale ssh "$host" sudo systemctl try-restart sema.service
echo "Wrote the settings for $mode mode to $host"
deploy/filters.sh "$host"
