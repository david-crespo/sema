# sema

A standalone GitHub notifications inbox. Runs as a single Node process, serving a JSON API and a [Preact](https://preactjs.com) page.

## Quick start

```bash
npm install
npm run build
npm start
```

`npm run build` bundles the page from `web/` into `dist/`, which the server serves. The script and stylesheet go in `dist/assets/` with content hashes in their names, so the server lets browsers cache them for a year without checking back. The page is at `/` for the inbox and `/thread/<id>` for a thread. It is never cached, since the server puts the current inbox in it, and on a thread's page the thread's content when it is already stored. Rebuild after changing anything under `web/`.

By default, `sema` binds to `127.0.0.1:7440`, stores state in `~/.local/state/sema/`, and runs in `simulate` mode (reads from GitHub, never sends writes).

Each mode has its own database: `sema-simulate.db` or `sema-live.db` in the state directory, unless `dbPath` names another file. A database has a schema version and the mode it was created in. `sema` creates a new database when there is none, and refuses to open one with a different version or one created in the other mode. There are no upgrades: move the old file aside, and `sema` starts with an empty database and fills it from GitHub at the next sync.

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
| `dbPath`              | `SEMA_DB_PATH`                         | `<stateDir>/sema-<mode>.db`             |
| `idleSyncSeconds`     | `SEMA_IDLE_SYNC_SECONDS`               | `900` (`0`, or at least `60`)           |

### Syncing

`sema` syncs with GitHub in the background, so the page comes with the stored inbox in it and shows the list at once, even when it is a few minutes old. It syncs at startup, then every minute while a page is open and every `idleSyncSeconds` while none is. A page counts as open for 90 seconds after its last request for the inbox, including the request for the page itself. When a page requests the inbox more than a poll interval (a minute, or GitHub's `X-Poll-Interval` if longer) after the last sync, `sema` syncs right away. The page shows the result when the sync finishes.

Scheduled syncs are never closer together than GitHub's `X-Poll-Interval`, even when `idleSyncSeconds` is shorter. A failed sync is shown at the top of the inbox. The next one runs at the usual interval, or at the time in GitHub's `Retry-After` or rate limit reset header if that is later. The Refresh button syncs at once. With `idleSyncSeconds` set to `0`, `sema` syncs only while a page is open.

### Automatic rules

When a new notification arrives, `sema` may mark it done by itself, judging from the thread's timeline fetched fresh from GitHub. When the timeline can't be fetched, or doesn't have the comment the notification points to yet, no rule acts.

- merged: you merged or closed the pull request or issue, nobody reopened it since, nobody else acted at or after the close, and the notification doesn't newly address you. Its why says `mergedByYou` for a merge and `closedByYou` for any other close. It acts once per close: not again until someone else acts on the thread, such as by reopening it.
- unsubscribed: you unsubscribed from the thread, the notification's reason is `subscribed`, `state_change`, or `ci_activity`, and nothing new mentions you.
- own: everything since the previous notification is your own activity.
- filter: a rule in `filtersPath` matches (see below).

When more than one applies, the first in this list marks the notification done. The unsubscribed, own, and filter rules act only when the notification is the thread's only one you haven't dealt with. A new mention, team mention, review request, or assignment is never cleared by the merged rule, the own rule, or a filter rule with `skipIfAddressed`. Team mentions are recognized by the notification's reason. Each rule's done is undoable and is sent in `live` mode like your own. A thread a rule marked done comes back with the next notification the rules don't clear, showing everything since you last cleared it yourself.

`filters.json` has a list of rules, and the first that matches marks the notification done. A rule that looks at new items (`itemActors`, `body`, `excludeBody`, or `skipIfAddressed`) needs the timeline. One that looks only at the repo, title, author, or reason can match without it. `sema` loads the file at startup and again when its modification time changes, checked at each sync. Each load also checks every thread in the inbox against the new rules, using the timeline stored for its newest notification and leaving any thread that has none, and logs how many threads it marked done. While the file can't be read or parsed, no filter rule acts and the inbox shows the error.

Each automatic done records why in its action (see Write modes): the rule, the condition and term that matched, and what it looked at. To see what the filters marked done, with what happened to each done's calls:

```sql
SELECT a.at, a.why, t.repo, t.number, t.title, group_concat(c.kind || ' ' || c.state, ', ') AS calls
FROM actions a JOIN threads t ON t.id = a.thread_id LEFT JOIN calls c ON c.action_id = a.id
WHERE a.actor = 'filter' GROUP BY a.id ORDER BY a.at DESC LIMIT 50;
```

### Write modes

- `simulate` (default): queues writes with the normal undo delay and simulates completion locally without calling GitHub.
- `live`: sends `done`, `unsubscribe`, and `subscribe` calls to GitHub after the undo delay.

Every decision, yours or a rule's, is a row in the `actions` table, which is never changed or deleted. An Unsubscribe is one action that also marks the thread done, and an Undo is a new action that reverses an earlier one. The GitHub requests an action needs are rows in `calls`, each owned by its action. A call starts `waiting` and its state only moves forward, so its fate is kept: `sent`, `simulated`, `failed`, `unknown`, or `throttled` once it was claimed for sending, or `cancelled` by an undo, `replaced` by a later action, `stale`, `blocked`, `refused`, or `expired` without being sent. The schema enforces these rules with constraints and triggers, and a simulate database refuses the states of a live send, and the reverse. After each action and each Retry, `sema` compares what you want for the thread (unsubscribed or not, and done through which notification) with what GitHub has been told, and adds a call only where they differ. In `simulate`, a simulated call counts as told, so a simulate database rehearses the calls `live` would send.

Since a database opens only in the mode it was created in, switching to `live` starts with the live database and never sends a write queued or simulated in `simulate`.

A `live` process syncs with GitHub before each round of sends. A `done` for a thread with activity newer than the user saw is dropped, and a failed sync postpones the sends until the next poll. Writes for a repo in `skipRepos` are never sent, including ones queued before the repo was added.

A rate-limited call is retried when GitHub's `Retry-After` says to. Any other failure is listed at the top of the inbox and never retried automatically, and neither is a call that was in flight when the process stopped or got no response, since it may have reached GitHub. A call still waiting when the process stops, for its undo delay or a rate limit, expires: it is never sent and is listed with the failures, so you can retry it. A call that follows another that did not go out is `blocked` and not sent: the `done` that follows an `unsubscribe`, and the `subscribe` that an Undo queues while the `unsubscribe` is still in flight. A rate-limited call ends `throttled`, and a new call for the same action retries it, unless a later action's call already waits on that channel and so takes its place.

A failure stays listed until a later action or a later call on its channel (the done, or the subscription) takes its place. One that did not go out also leaves the list once GitHub has been told what you want on that channel, so a `subscribe` blocked behind an `unsubscribe` that failed is not listed, since GitHub kept the subscription. Each listed call that did not go out has a Retry button. Retry adds new calls for the same action, compared against what GitHub has been told just as after an action, sent at once and checked like any other call when claimed. When there is nothing to send, Retry says so. A call whose outcome is unknown has no Retry, and `sema` refuses to send it again, since it may have reached GitHub.

### GitHub tokens

`sema` holds no token that can write to a repository. `npm start` loads environment variables from `.env` in the repo root if it exists.

- `SEMA_NOTIFICATIONS_TOKEN`: a classic personal access token whose only scope is `notifications` (the notification endpoints accept only classic tokens). It lists notifications, sends the three thread writes, and reads public repositories and anything else that has no read token.
- `SEMA_READ_TOKEN_<OWNER>`: a fine-grained, read-only token for one owner's repositories, including private ones, with Issues, Pull requests, and Metadata set to read. `<OWNER>` is the owner's login in uppercase with every character that isn't a letter or digit replaced by an underscore, so `david-crespo` is `SEMA_READ_TOKEN_DAVID_CRESPO`. Set one for each owner with private repositories. GETs under `/repos/<owner>/` use it; nothing else does.
- `SEMA_GITHUB_TOKEN`: a fallback for development. When `SEMA_NOTIFICATIONS_TOKEN` is unset, `sema` uses this token, or `gh auth token` when it is also unset, for every request and ignores read tokens.

In `live` mode, `sema` refuses to start without `SEMA_NOTIFICATIONS_TOKEN`, with no fallback. At startup it makes one GET with that token and refuses to start unless GitHub's `x-oauth-scopes` response header is exactly `notifications`. Any other scope could let the token write to repositories, and a missing or empty header means a fine-grained token or a classic one with no scopes. In `simulate` mode the fallback is allowed, with a warning in the startup log.

Tokens are never logged. The startup log shows which setup is in use and the owners that have read tokens. When GitHub refuses a request, the page shows the status and GitHub's message, and the log has the request's method and URL and the whole response.

## Log

`sema` writes log lines to standard output and errors to standard error, and systemd or the start command appends them to a file. It doesn't open, rotate, or manage a log file. Each event is one line starting with an ISO-8601 UTC timestamp. A thread appears as its repo and number, or as its thread id when it has no number. Titles, comment text, request bodies, and tokens are never logged.

- Requests: one line per HTTP request once the response ends, including refused requests and long-polls of `/api/inbox`, with the method, path and query, status, and duration in milliseconds. It has no bodies or headers.
  `2026-11-22T19:52:03.412Z POST /api/act 200 4ms`
- Syncs: how many notifications GitHub listed, how many were new, what the automatic rules marked done, and the duration. A sync that GitHub answers with 304 Not Modified has one short line. A failed sync has the error and goes to standard error.
  `2026-11-22T19:52:01.120Z sync 912ms: 47 listed, 3 new, rules marked 1 done (own 1)`
- Actions: the actor (`user` or a rule), the kind, and the thread. A rule's sweep of the inbox has a single line with the count.
  `2026-11-22T19:52:03.411Z action user done oxidecomputer/omicron#3211`
- Calls: the kind, the thread, and the end state (`sent`, `simulated`, `failed`, `unknown`, `stale`, `blocked`, `throttled`, `refused`, `expired`, `cancelled`, or `replaced`), with the error when there is one. `failed` and `unknown` calls go to standard error.
  `2026-11-22T19:52:07.630Z call done oxidecomputer/omicron#3211 sent`
- GitHub refusals: the method, URL, and full response body from GitHub, on standard error.
  `2026-11-22T19:52:07.629Z GitHub 404 for DELETE https://api.github.com/notifications/threads/123: {"message":"Not Found"}`
- Startup and shutdown: the settings in use at startup (see GitHub tokens) and the signal that stopped `sema`.
  `2026-11-22T19:51:58.003Z sema listening on http://127.0.0.1:7440`

The `actions` and `calls` tables in the database are the record of what was decided and sent (see Write modes). The log is for watching the process run.

## Layout

- `src/types.ts` — domain types and pure timeline helpers
- `src/log.ts` — the log function: a timestamp in front of each line
- `src/config.ts` — JSON config and environment loader
- `src/github.ts` — GitHub REST API client and token resolution
- `src/store.ts` — SQLite store (`node:sqlite`): sightings, actions and their calls, derived thread state, timelines, seen items
- `src/filters.ts` — `filters.json` parser, compiler, and evaluator
- `src/inbox.ts` — sync engine, automatic rules, delayed send queue, and thread content assembly
- `src/server.ts` — Hono app: security checks, validated `/api/*` JSON routes, the page at each of its paths with the inbox view and a thread's content in it, static files, and compression
- `src/main.ts` — process entry point
- `web/` — the page: Preact components, gestures, seen tracking, the typed API client, and the stylesheets (`style.css`, `github-markdown.min.css`); `web/logic.ts` has the parts that need no DOM
- `web/public/` — files copied into the build as they are (the license for `github-markdown.min.css`)

## Development

```bash
npm install
npm run dev   # rebuilds the page and restarts the server on changes
npm run ci    # typecheck, lint, format check, tests, and build
```

`npm run dev` builds the page in development mode, which also checks each API response against the server's zod schemas.

### Dependencies

- [Hono](https://hono.dev) with [`@hono/node-server`](https://github.com/honojs/node-server): HTTP routing and static files, plus the typed client the page uses
- [zod](https://zod.dev) with [`@hono/zod-validator`](https://github.com/honojs/middleware/tree/main/packages/zod-validator): schemas for route input, `config.json`, `filters.json`, GitHub responses, and JSON stored in SQLite
- [ts-pattern](https://github.com/gvergnaud/ts-pattern): exhaustive matching over unions
- [Preact](https://preactjs.com) with [`@preact/signals`](https://github.com/preactjs/signals): the page
- [Vite](https://vite.dev) (dev): bundles the page
