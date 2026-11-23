#!/usr/bin/env bash
# Prints the VM that the deploy scripts connect to, from the SEMA_DEPLOY_HOST
# line of this checkout's .env: <user>@<the VM's full tailnet name>, such as
# debian@box.tail1234.ts.net. settings.sh sets SEMA_ALLOWED_HOSTS to the part
# after the @, the Host header sema accepts, so a short name won't work.

set -o errexit -o nounset -o pipefail

# macOS sed has no long options
host=$(sed -E -n 's/^[[:space:]]*(export[[:space:]]+)?SEMA_DEPLOY_HOST=//p' \
  "$(dirname "$0")/../.env")
if [ -z "$host" ]; then
  echo ".env has no SEMA_DEPLOY_HOST line: see deploy/README.md" >&2
  exit 1
fi
echo "$host"
