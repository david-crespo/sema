#!/usr/bin/env bash
# Writes sema's settings on the VM over Tailscale SSH, then restarts sema
# if it is running, and copies the filters with filters.sh. /etc/sema/sema.env
# gets the mode, the allowed host, and the token lines of this checkout's .env
# (SEMA_NOTIFICATIONS_TOKEN and every SEMA_FG_TOKEN_<OWNER>). Like sema, it
# refuses SEMA_READ_TOKEN_<OWNER>, the old name. Nothing from .env is printed.
#
# Usage: deploy/settings.sh <simulate|live> [<user>@<full tailnet name>]
# The default is SEMA_DEPLOY_HOST in .env.

set -o errexit -o nounset -o pipefail

mode=${1:?usage: deploy/settings.sh <simulate|live> [<user>@<full tailnet name>]}
host=${2:-$("$(dirname "$0")/host.sh")}
cd "$(dirname "$0")/.."

# The token lines, without a leading `export`, which node accepts in .env and
# systemd doesn't. macOS sed has no long options.
tokens=$(sed -E -n \
  's/^[[:space:]]*(export[[:space:]]+)?(SEMA_(NOTIFICATIONS_TOKEN|FG_TOKEN_[A-Za-z0-9_]+)=)/\2/p' .env)
if grep --quiet --extended-regexp '^[[:space:]]*(export[[:space:]]+)?SEMA_READ_TOKEN_' .env; then
  echo ".env has SEMA_READ_TOKEN_ lines: rename them to SEMA_FG_TOKEN_" >&2
  exit 1
fi
if ! grep --quiet '^SEMA_NOTIFICATIONS_TOKEN=' <<<"$tokens"; then
  echo ".env has no SEMA_NOTIFICATIONS_TOKEN line" >&2
  exit 1
fi

{
  echo "SEMA_MODE=$mode"
  echo "SEMA_ALLOWED_HOSTS=${host#*@}"
  echo "$tokens"
} | tailscale ssh "$host" sudo install --mode 0600 /dev/stdin /etc/sema/sema.env

tailscale ssh "$host" sudo systemctl try-restart sema.service
echo "Wrote the settings for $mode mode to $host"
deploy/filters.sh "$host"
