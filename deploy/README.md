# Running sema on a VM

`sema` runs on the VM as the `sema` system user, listening on `127.0.0.1:7440`. Use a VM you have to yourself. Anyone who can run code there can read your inbox and act on your behalf, even before you enable Tailscale Serve.

- `/opt/sema/a` and `/opt/sema/b`: the current release and the previous one. `/opt/sema/current` links to the one that is live.
- `/etc/sema/sema.env`: settings and tokens.
- `/var/lib/sema`: the database (`sema-<mode>.db`), `filters.json`, `backups/`, and `schemas/`. `schemas/` holds downloaded API schemas and can be deleted at any time.

The scripts in this directory run on your own machine, not the VM. Run them from the root of the repo. They connect to the VM with `tailscale ssh`. If Tailscale SSH is in check mode, open the link it prints.

## First-time setup

The VM needs Tailscale and Node.js 24.8 or later at `/usr/bin/node`.

On the VM (`tailscale ssh <user>@<host>`):

1. If there is a data disk for `sema`, mount it at `/var/lib/sema`.
2. Create the user and directories, and install the SQLite CLI for looking at the database:

   ```bash
   sudo useradd --system --home-dir /var/lib/sema --no-create-home --shell /usr/sbin/nologin sema
   sudo mkdir --parents /opt/sema /etc/sema
   sudo install --directory --owner sema --group sema --mode 0700 /var/lib/sema
   sudo apt-get install --yes sqlite3
   ```

On your machine:

3. In the repo's `.env`, set the [tokens](../docs/setup.md#tokens) and `SEMA_DEPLOY_HOST=<user>@<full tailnet name>`, such as `debian@box.tail1234.ts.net`. A short host name won't work, because `sema` accepts only requests for the name given here.
4. Write the settings. This also copies your local `filters.json`, so create one first if you don't have one. `{"rules": []}` is enough.

   ```bash
   deploy/settings.sh simulate # or live
   ```

5. Deploy. The first deploy also installs and enables `sema.service` and `sema-backup.timer`.

   ```bash
   deploy/deploy.sh
   ```

### Check access before enabling Serve

[Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) uses your tailnet's access rules. Limit access to the VM on TCP port 443 (or your chosen HTTPS port) to the devices you use for sema. Port 7440 is local to the VM. `SEMA_ALLOWED_HOSTS` only checks the server name.

Review all [grants and ACLs](https://tailscale.com/docs/features/access-control/grants/grants-explained) that cover that port. Permissions add up. If a rule allows the whole tailnet, adding a rule for just your laptop and phone still leaves the whole tailnet with access. Narrow the broader rule before continuing.

Add [policy tests](https://tailscale.com/docs/reference/syntax/policy-file#tests) for the VM's Tailscale IP and HTTPS port. For example, if you use sema on your laptop and phone, check that both can connect (`accept`) and a third device can't (`deny`). A `deny` test checks the result of your rules. It doesn't block traffic itself.

Once the tests pass, on the VM:

6. Put `sema` on the tailnet. This replaces whatever is served at the root of port 443. To keep that, use another port, such as `--https=8443`.

   ```bash
   sudo tailscale serve --bg --https=443 7440
   ```

## Deploy

```bash
deploy/deploy.sh
```

It prints the response from `/api/health` when the new release is up, or the last 30 lines of the log if it doesn't come up. Open pages reload by themselves.

A deploy also replaces the tokens on the VM with those in your local `.env`. The mode and other settings stay as they are.

## Change the filters, mode, or tokens

- **Filters:** edit your local `filters.json` and run `deploy/filters.sh`. `sema` reads the new file at its next sync, without a restart.
- **Mode or tokens:** run `deploy/settings.sh <simulate|live>`. It writes a new `/etc/sema/sema.env` from your local `.env`, restarts `sema`, and copies the filters too. Any other settings you added to `sema.env` by hand are lost. Each mode has its own database.

## Roll back

On the VM:

1. See which release is live, `a` or `b`:

   ```bash
   readlink /opt/sema/current
   ```

2. Link to the other one and restart. If `b` is live:

   ```bash
   sudo ln --symbolic --no-dereference --force a /opt/sema/current
   sudo systemctl restart sema
   ```

The older release runs with the current settings and tokens, since those aren't rolled back.

If the newer release changed the database schema, the older one refuses to start on the migrated database. `sema` copies the database before it migrates, to a file named for the old schema version, such as `/var/lib/sema/sema-live.db.v7`. Follow [Restore a database](#restore-a-database) with that copy. Anything recorded since the migration is lost.

## Restore a database

A daily timer backs up the current mode's database to `/var/lib/sema/backups/sema-<mode>-<UTC time>.db` and keeps the newest 14. To make a backup now, run `sudo systemctl start sema-backup`.

These commands are for `live` mode. On the VM:

1. Stop `sema` and list its files:

   ```bash
   sudo systemctl stop sema
   sudo ls /var/lib/sema /var/lib/sema/backups
   ```

2. Move the database aside:

   ```bash
   sudo mv /var/lib/sema/sema-live.db /var/lib/sema/sema-live.db.old
   ```

   If `sema-live.db-wal` or `sema-live.db-shm` is there, move it aside the same way. SQLite could otherwise apply the old database's leftover changes to the restored one.

3. Copy the backup into place, with the name of the one you want:

   ```bash
   sudo install --owner sema --group sema --mode 0600 /var/lib/sema/backups/sema-live-20261122T080000Z.db /var/lib/sema/sema-live.db
   ```

4. Start `sema`:

   ```bash
   sudo systemctl start sema
   ```

## Logs and debugging

On the VM:

- Logs: `journalctl --unit sema`, or `--unit sema-backup` for backups
- Health: `curl http://127.0.0.1:7440/api/health`
- Database: `sudo sqlite3 -readonly /var/lib/sema/sema-live.db "<query>"`. Always pass `-readonly`, since `sema` is using the database.
