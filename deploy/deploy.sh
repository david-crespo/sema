#!/usr/bin/env bash
# Deploys this checkout to the VM over Tailscale SSH: builds the page,
# copies the release into whichever of /opt/sema/a and /opt/sema/b
# /opt/sema/current doesn't point to, installs production dependencies there
# when the lockfile changed, installs the systemd units, points
# /opt/sema/current at the new release, replaces the tokens in
# /etc/sema/sema.env with those of this checkout's .env (see tokens.sh),
# restarts sema, and waits for /api/health. The other directory keeps the previous release for a rollback.
# The mode and the other settings stay as settings.sh wrote them.
#
# `tailscale ssh` checks the VM's host key against the one the tailnet
# advertises for it, so the laptop needs no known_hosts entry for the VM.
#
# Usage: deploy/deploy.sh [<user>@<full tailnet name>]
# The default is SEMA_DEPLOY_HOST in .env.

set -o errexit -o nounset -o pipefail

host=${1:-$("$(dirname "$0")/host.sh")}
cd "$(dirname "$0")/.."

tokens=$(deploy/tokens.sh)
npm run build

# Check the first-time setup, empty the release directory that isn't live,
# and print its name
slot=$(
  tailscale ssh "$host" sudo bash -s <<'EOF'
set -o errexit -o nounset -o pipefail
if ! id sema >/dev/null || [ ! -f /etc/sema/sema.env ]; then
  echo "The sema user or /etc/sema/sema.env is missing: see deploy/README.md" >&2
  exit 1
fi
if [ "$(readlink /opt/sema/current)" = a ]; then
  rm --recursive --force /opt/sema/b
  mkdir --parents /opt/sema/b
  echo b
else
  rm --recursive --force /opt/sema/a
  mkdir --parents /opt/sema/a
  echo a
fi
EOF
)
echo "Deploying to /opt/sema/$slot on $host"

# COPYFILE_DISABLE and --no-mac-metadata keep macOS metadata out of the archive
COPYFILE_DISABLE=1 tar --create --gzip --no-mac-metadata --no-xattrs --file=- \
  deploy dist scripts src package.json package-lock.json |
  tailscale ssh "$host" sudo tar --extract --gzip --no-same-owner --file=- \
    --directory="/opt/sema/$slot"

# The new /etc/sema/sema.env: the VM's lines other than tokens, then this
# checkout's tokens. The script below moves it into place just before the
# restart. Until then, systemd would restart a crashed sema with the old file.
kept=$(tailscale ssh "$host" sudo grep --invert-match "'^SEMA_[A-Z]*_TOKEN'" /etc/sema/sema.env)
printf '%s\n' "$kept" "$tokens" |
  tailscale ssh "$host" sudo install --mode 0600 /dev/stdin /etc/sema/sema.env.next

tailscale ssh "$host" sudo bash -s "$slot" <<'EOF'
set -o errexit -o nounset -o pipefail
slot=$1
cd "/opt/sema/$slot"
if [ -d /opt/sema/current/node_modules ] &&
  cmp --silent /opt/sema/current/package-lock.json package-lock.json; then
  cp --archive /opt/sema/current/node_modules node_modules
else
  npm ci --omit=dev --ignore-scripts --no-audit --no-fund
fi

cp deploy/sema.service deploy/sema-backup.service deploy/sema-backup.timer /etc/systemd/system/
systemctl daemon-reload
rm --force /opt/sema/current.next
ln --symbolic "$slot" /opt/sema/current.next
mv --no-target-directory /opt/sema/current.next /opt/sema/current
mv /etc/sema/sema.env.next /etc/sema/sema.env
systemctl enable sema.service sema-backup.timer
systemctl restart sema.service
systemctl start sema-backup.timer

# 7440 is SEMA_PORT in sema.service
for _ in $(seq 30); do
  if node --eval '
    fetch("http://127.0.0.1:7440/api/health")
      .then(async (res) => { console.log(await res.text()); process.exit(res.ok ? 0 : 1) })
      .catch(() => process.exit(1))
  ' 2>/dev/null; then
    exit 0
  fi
  sleep 1
done
echo "sema didn't answer /api/health within 30 seconds" >&2
journalctl --unit sema --lines 30 --no-pager >&2
exit 1
EOF
