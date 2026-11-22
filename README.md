# sema

A standalone GitHub notifications inbox. Runs as a single Node process, serving a JSON API with [Hono](https://hono.dev) and validating its input with [zod](https://zod.dev).

## Quick start

```bash
npm start
```

By default, `sema` binds to `127.0.0.1:7440`, stores state in `~/.local/state/sema/`, and runs in `simulate` mode (reads from GitHub, never sends writes).

## Configuration

`sema` reads `$SEMA_CONFIG` (default: `<stateDir>/config.json`) if present, then overrides any field with environment variables:

| Field (`config.json`) | Env var                                | Default                                 |
| --------------------- | -------------------------------------- | --------------------------------------- |
| `port`                | `SEMA_PORT`                            | `7440`                                  |
| `stateDir`            | `SEMA_STATE_DIR`                       | `~/.local/state/sema`                   |
| `mode`                | `SEMA_MODE`                            | `"simulate"` (`"simulate"` or `"live"`) |
| `skipRepos`           | `SEMA_SKIP_REPOS` (comma-separated)    | `[]`                                    |
| `allowedHosts`        | `SEMA_ALLOWED_HOSTS` (comma-separated) | `[]` (localhost names always allowed)   |
| `filtersPath`         | `SEMA_FILTERS_PATH`                    | `<stateDir>/filters.json`               |

### Write modes

- `simulate` (default): queues writes with the normal undo delay and simulates completion locally without calling GitHub.
- `live`: sends `done`, `unsubscribe`, and `subscribe` calls to GitHub after the undo delay.

Each journal entry records the mode it was created in. A process only delivers entries from its own mode, so switching to `live` never sends a write queued or simulated in `simulate`.

A `live` process syncs with GitHub before each round of sends. A `done` for a thread with activity newer than the user saw is dropped, and a failed sync postpones the sends until the next poll. Writes for a repo in `skipRepos` are never sent, including ones queued before the repo was added.

A rate-limited call is retried when GitHub's `Retry-After` says to. Any other failure is listed at the top of the inbox and never retried automatically, and neither is a call that was in flight when the process stopped or got no response, since it may have reached GitHub. A call after a failed or unknown one in the same action (the `done` that follows an `unsubscribe`) is not sent.

### GitHub token

- `SEMA_GITHUB_TOKEN`: token for GitHub API requests. Falls back to `gh auth token` when unset.

Tokens are never logged.

## Layout

- `src/types.ts` — domain types and pure timeline helpers
- `src/config.ts` — JSON config and environment loader
- `src/github.ts` — GitHub REST API client and token resolution
- `src/store.ts` — SQLite store (`node:sqlite`), append-only journal, sighting snapshots, timelines, seen items, opens
- `src/filters.ts` — `filters.json` parser, compiler, and read-time evaluator
- `src/inbox.ts` — sync engine, automatic rules, delayed send queue, and thread content assembly
- `src/server.ts` — Hono app: security checks, validated `/api/*` JSON routes, static file serving
- `src/main.ts` — process entry point
- `static/` — browser UI (`index.html`, `app.js`, `style.css`, `github-markdown.min.css`)

## Development

```bash
npm install
npm run ci
```
