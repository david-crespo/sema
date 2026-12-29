# Setup

After the [quick start](../README.md#setup), set `SEMA_NOTIFICATIONS_TOKEN` and `SEMA_MODE=live` to run in `live` mode. Each mode has its own database, so what you marked done in `simulate` mode doesn't carry over.

Set environment variables in the shell or in a `.env` file in the repo root. Since `.env` holds tokens, its mode should be `600`.

## Local data

Even in `simulate` mode, the database can contain private issues and comments, so only your account should be able to read the state directory (mode `700`) and the files in it (`600`). On macOS and Linux, sema and its backup script create everything with those permissions.

## Tokens

- `SEMA_NOTIFICATIONS_TOKEN`: a [classic personal access token](https://github.com/settings/tokens) with only the `notifications` scope. GitHub's notification endpoints accept only classic tokens. In `live` mode, `sema` exits at startup if this token has any other scope.
- `SEMA_FG_TOKEN_<OWNER>`: an optional [fine-grained token](https://github.com/settings/personal-access-tokens) for one owner's repositories, needed to read private repositories or merge pull requests. Uppercase the owner's login and replace hyphens with underscores, such as `SEMA_FG_TOKEN_ACME_CORP` for `acme-corp`.
- `SEMA_GITHUB_TOKEN`: used in `simulate` mode when `SEMA_NOTIFICATIONS_TOKEN` is unset. When both are unset, `sema` uses `gh auth token`.

A fine-grained token needs these permissions:

| To                 | Permissions                                        |
| ------------------ | -------------------------------------------------- |
| Read               | Actions, Issues, Pull requests, and Metadata: read |
| Merge              | Same as read, plus Contents: read and write        |
| Turn on auto-merge | Same as merge, plus Pull requests: read and write  |

Write access to Contents also lets anyone who has the token push commits.

## Settings

`sema` reads `~/.local/state/sema/config.json`, or the file named by `SEMA_CONFIG`. Each field also has an environment variable, which overrides it: `SEMA_IDLE_SYNC_SECONDS` for `idleSyncSeconds`, and so on. In a variable, separate the items of a list with commas.

| Field             | Default                     | Notes                                                               |
| ----------------- | --------------------------- | ------------------------------------------------------------------- |
| `mode`            | `"simulate"`                | `"simulate"` or `"live"`                                            |
| `port`            | `7440`                      |                                                                     |
| `allowedHosts`    | `[]`                        | Other host names `sema` is reached by, such as a proxy's            |
| `skipRepos`       | `[]`                        | Repositories to ignore, as `owner/repo`                             |
| `idleSyncSeconds` | `900`                       | Sync interval with no page in view: at least `60`, or `0` for never |
| `stateDir`        | `~/.local/state/sema`       |                                                                     |
| `filtersPath`     | `<stateDir>/filters.json`   | See [rules.md](rules.md)                                            |
| `dbPath`          | `<stateDir>/sema-<mode>.db` |                                                                     |

There is no login, so read [Security](../README.md#security) before making `sema` reachable from other machines.
