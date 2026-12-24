# Running sema on a VM

sema runs as the `sema` system user from `/opt/sema/current`, a link to `/opt/sema/a` or `/opt/sema/b`. Its database, `filters.json`, backups, and downloaded API schemas (`schemas/`, which can be deleted at any time) are in `/var/lib/sema`. Settings and tokens are in `/etc/sema/sema.env`. It listens on `127.0.0.1:7440`.

## First-time setup

On the VM (`tailscale ssh <user>@<host>`; in check mode, open the link it prints):

1. Create the user: `sudo useradd --system --home-dir /var/lib/sema --no-create-home --shell /usr/sbin/nologin sema`
2. Create the directories: `sudo mkdir --parents /opt/sema /etc/sema`
3. If there is a data disk for sema, mount it at `/var/lib/sema`.
4. Install the SQLite CLI, for looking at the database: `sudo apt-get install --yes sqlite3`. Always open the live database with `-readonly`: `sudo sqlite3 -readonly /var/lib/sema/sema-live.db "<query>"`.

In the checkout's `.env` on the laptop, set `SEMA_DEPLOY_HOST=<user>@<full tailnet name>`, such as `debian@box.tail1234.ts.net`. `deploy/settings.sh` sets `SEMA_ALLOWED_HOSTS` to the part after the `@`, the `Host` header sema accepts, so a short name won't work.

Then from the laptop:

5. Write the settings: `deploy/settings.sh simulate` (or `live`). It writes `/etc/sema/sema.env` from the mode, the allowed host, and the token lines of the checkout's `.env`, and copies the laptop's `filters.json`.
6. Deploy (below). The first deploy installs the units and enables `sema.service` and `sema-backup.timer`.
7. On the VM, put sema on the tailnet: `sudo tailscale serve --bg --https=443 7440` replaces the app at the root, or use another HTTPS port such as `--https=8443`.

## Deploy

1. From the repo on the laptop: `deploy/deploy.sh` (or `deploy/deploy.sh <user>@<host>`). In check mode, open the link it prints. It also replaces the tokens in `/etc/sema/sema.env` with those of the checkout's `.env`, so a deploy fails before it changes anything when `.env` has no `SEMA_NOTIFICATIONS_TOKEN`. The mode and the other settings stay as they are.
2. It prints sema's `/api/health` when the new release is up, or the last 30 lines of its log when it isn't.

An open page reloads by itself when the server's build differs from its own. It waits until no toast is up and no action from the page is still held on the server. A page from a release before this check doesn't reload, so reload it by hand.

## Roll back

1. On the VM, see which release is live: `readlink /opt/sema/current`
2. Point the link at the other one, for example: `sudo ln --symbolic --no-dereference --force a /opt/sema/current`
3. `sudo systemctl restart sema`

The tokens aren't rolled back: the older release starts with the tokens that `/etc/sema/sema.env` has now.

A release with a newer schema migrates an older database when it starts. Older releases refuse to start on a migrated database. Before migrating, sema copies the database to `<database path>.v<old schema version>`, such as `/var/lib/sema/sema-live.db.v7`. To roll back past a migration, stop sema, switch `/opt/sema/current` as in steps 1 and 2, replace the database with that copy as in "Restore a backup" below, and start sema. Changes recorded after the migration are lost.

## Change the filters

1. Edit `filters.json` on the laptop, then from the repo: `deploy/filters.sh`. sema reads the new file at its next sync, without a restart.

## Change the mode or tokens

1. From the repo on the laptop: `deploy/settings.sh <simulate|live>`. It rewrites the settings from the checkout's `.env`, restarts sema, and copies the filters too. Each mode has its own database, `/var/lib/sema/sema-<mode>.db`. A deploy also replaces the tokens, so use this to change the mode, or to change the tokens without deploying.

## Renaming the fine-grained tokens

`SEMA_READ_TOKEN_<OWNER>` is now `SEMA_FG_TOKEN_<OWNER>`. A release with the new name refuses to start while `/etc/sema/sema.env` has the old one. `deploy/deploy.sh` and `deploy/settings.sh` refuse a `.env` with the old name. For the first deploy of such a release:

1. In the checkout's `.env` on the laptop, rename each `SEMA_READ_TOKEN_<OWNER>` to `SEMA_FG_TOKEN_<OWNER>`. To merge from sema, also give each token Contents read and write on GitHub. For auto-merge, give it Pull requests read and write too.
2. `deploy/deploy.sh`, which replaces the old token lines in `/etc/sema/sema.env` with the new ones.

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
