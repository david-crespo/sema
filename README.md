# sema

A standalone GitHub notifications inbox. Runs as a single Node process with no build step and no runtime npm dependencies.

## Quick start

```bash
npm start
```

By default, `sema` binds to `127.0.0.1:7440`, stores state in `~/.local/state/sema/`, and runs in `simulate` mode (reads from GitHub, never sends writes).

## Configuration

`sema` reads `$SEMA_CONFIG` (default: `<stateDir>/config.json`) if present, then overrides any field with environment variables:

| Field (`config.json`) | Env var                                | Default                                            |
| --------------------- | -------------------------------------- | -------------------------------------------------- |
| `port`                | `SEMA_PORT`                            | `7440`                                             |
| `stateDir`            | `SEMA_STATE_DIR`                       | `~/.local/state/sema`                              |
| `mode`                | `SEMA_MODE`                            | `"simulate"` (`"simulate"`, `"hold"`, or `"live"`) |
| `skipRepos`           | `SEMA_SKIP_REPOS` (comma-separated)    | `[]`                                               |
| `allowedHosts`        | `SEMA_ALLOWED_HOSTS` (comma-separated) | `[]` (localhost names always allowed)              |
| `filtersPath`         | `SEMA_FILTERS_PATH`                    | `<stateDir>/filters.json`                          |

### Write modes

- `simulate` (default): queues writes with the normal undo delay and simulates completion locally without calling GitHub.
- `hold`: records writes in the local journal as `held` without sending them to GitHub.
- `live`: sends `done`, `unsubscribe`, and `subscribe` calls to GitHub after the undo delay.

### GitHub tokens

- `SEMA_GITHUB_TOKEN`: primary token for GitHub API requests. Falls back to `gh auth token` when unset.
- `SEMA_GITHUB_NOTIFICATIONS_TOKEN`: optional separate token used only for `/notifications*` endpoints (useful with a classic `notifications`-scoped token paired with a fine-grained token).

Tokens are never logged.

## Layout

- `src/types.ts` — domain types and pure timeline helpers
- `src/config.ts` — JSON config and environment loader
- `src/github.ts` — GitHub REST API client and token resolution
- `src/store.ts` — SQLite store (`node:sqlite`), append-only journal, sighting snapshots, timelines, seen items, opens
- `src/filters.ts` — `filters.json` parser, compiler, and read-time evaluator
- `src/inbox.ts` — sync engine, automatic rules, delayed send queue, and thread content assembly
- `src/server.ts` — `node:http` server, security checks, `/api/*` JSON routes, static file serving
- `src/main.ts` — process entry point
- `static/` — browser UI (`index.html`, `app.js`, `style.css`, `github-markdown.min.css`)

## Development

```bash
npm install
npm run ci
```
