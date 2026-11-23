# Running sema on a VM

sema runs as the `sema` system user from `/opt/sema/current`, a link to `/opt/sema/a` or `/opt/sema/b`. Its database, `filters.json`, and backups are in `/var/lib/sema`. Settings and tokens are in `/etc/sema/sema.env`. It listens on `127.0.0.1:7440`.

## First-time setup

On the VM (`tailscale ssh <user>@<host>`; in check mode, open the link it prints):

1. Create the user: `sudo useradd --system --home-dir /var/lib/sema --no-create-home --shell /usr/sbin/nologin sema`
2. Create the directories: `sudo mkdir --parents /opt/sema /etc/sema`
3. Create the settings file, readable by root only: `sudo install --mode 0600 /dev/null /etc/sema/sema.env`
4. Fill it in with `sudoedit /etc/sema/sema.env`:

   ```sh
   SEMA_MODE=simulate
   SEMA_ALLOWED_HOSTS=<the VM's full tailnet name>
   SEMA_NOTIFICATIONS_TOKEN=<classic token with only the notifications scope>
   SEMA_READ_TOKEN_<OWNER>=<fine-grained read-only token for OWNER>
   ```

5. If there is a data disk for sema, mount it at `/var/lib/sema`.

In the checkout's `.env` on the laptop, set `SEMA_DEPLOY_HOST=<user>@<full tailnet name>`, such as `debian@box.tail1234.ts.net`.

Then from the laptop:

6. Deploy (below). The first deploy installs the units and enables `sema.service` and `sema-backup.timer`.
7. On the VM, put sema on the tailnet: `sudo tailscale serve --bg --https=443 7440` replaces the app at the root, or use another HTTPS port such as `--https=8443`.

## Deploy

1. From the repo on the laptop: `deploy/deploy.sh` (or `deploy/deploy.sh <user>@<host>`). In check mode, open the link it prints.
2. It prints sema's `/api/health` when the new release is up, or the last 30 lines of its log when it isn't.

## Roll back

1. On the VM, see which release is live: `readlink /opt/sema/current`
2. Point the link at the other one, for example: `sudo ln --symbolic --no-dereference --force a /opt/sema/current`
3. `sudo systemctl restart sema`

## Switch mode

1. Set `SEMA_MODE` in `/etc/sema/sema.env` with `sudoedit`. Each mode has its own database, `/var/lib/sema/sema-<mode>.db`.
2. `sudo systemctl restart sema`

## Restore a backup

Backups are `/var/lib/sema/backups/sema-<mode>-<UTC time>.db`, one a day, the newest 14 kept. To make one now: `sudo systemctl start sema-backup`.

1. `sudo systemctl stop sema`
2. Move the database and its `-wal` and `-shm` files aside, for example: `sudo mv /var/lib/sema/sema-live.db /var/lib/sema/sema-live.db.old`, and the same for `sema-live.db-wal` and `sema-live.db-shm` if they exist.
3. Copy the backup in place: `sudo install --owner sema --group sema --mode 0600 /var/lib/sema/backups/sema-live-20261122T080000Z.db /var/lib/sema/sema-live.db`
4. `sudo systemctl start sema`

## Logs

- sema: `journalctl --unit sema`
- Backups: `journalctl --unit sema-backup`
- Health: `curl http://127.0.0.1:7440/api/health` on the VM
