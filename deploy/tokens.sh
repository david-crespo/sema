#!/usr/bin/env bash
# Prints the token lines of this checkout's .env, for /etc/sema/sema.env on
# the VM: SEMA_NOTIFICATIONS_TOKEN and every SEMA_FG_TOKEN_<OWNER>. It fails
# when .env has no SEMA_NOTIFICATIONS_TOKEN or, like sema, when it has
# SEMA_READ_TOKEN_<OWNER>, the old name. deploy.sh and settings.sh pipe the
# lines to the VM over SSH, so no token reaches the terminal.

set -o errexit -o nounset -o pipefail

cd "$(dirname "$0")/.."

# Without a leading `export`, which node accepts in .env and systemd doesn't.
# macOS sed has no long options.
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
echo "$tokens"
