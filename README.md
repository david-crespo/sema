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

Scheduled syncs are never closer together than GitHub's `X-Poll-Interval`, even when `idleSyncSeconds` is shorter. A failed sync is shown at the top of the inbox. The next one runs at the usual interval, or at the time in GitHub's `Retry-After` or rate limit reset header if that is later. The Refresh button syncs at once, except while GitHub throttles requests. With `idleSyncSeconds` set to `0`, `sema` syncs only while a page is open.

### Automatic rules

When a new notification arrives, `sema` may mark it done by itself, judging from the thread's timeline fetched fresh from GitHub. When the timeline can't be fetched, or doesn't have the comment the notification points to yet, no rule acts. For a merged or closed thread, the merged rule tries again at each later sync, even when GitHub has nothing new. After three failed tries, it leaves the thread in the inbox until its next notification, and the log says so.

- merged: the pull request or issue is merged or closed, you merged or closed it, nobody reopened it since, nobody else acted at or after the close, and the notification doesn't newly address you. Its why says `mergedByYou` for a merge and `closedByYou` for any other close. It acts once per close: not again until someone else acts on the thread, such as by reopening it.
- unsubscribed: you unsubscribed from the thread, the notification's reason is `subscribed`, `state_change`, or `ci_activity`, and the timeline shows nothing new that mentions you. A thread without a timeline, such as a Discussion, stays.
- own: everything since the previous notification, up to when the timeline was fetched, is your own activity.
- filter: a rule in `filtersPath` matches (see below).

The timeline gives a commit only its git author date, which doesn't say when it was pushed. The own rule places a commit by that date, so it can miss a commit someone else pushed since the previous notification with an earlier author date. The merged rule leaves commits out, since GitHub adds commits to a closed pull request only after a reopen. A commit counts as yours when its author name is your GitHub profile name.

When more than one applies, the first in this list marks the notification done. The unsubscribed, own, and filter rules act only when the notification is the thread's only one you haven't dealt with. A new mention, team mention, review request, or assignment is never cleared by the merged rule, the own rule, or a filter rule with `skipIfAddressed`. Team mentions are recognized by the notification's reason. A rule's done has no undo window: in `live` mode it is sent in the sync that decided it and recorded once GitHub accepts it. A thread a rule marked done comes back with the next notification the rules don't clear, showing everything since you last cleared it yourself.

`filters.json` has a list of rules, and the first that matches marks the notification done. A rule that looks at new items (`itemActors`, `body`, `excludeBody`, or `skipIfAddressed`) needs the timeline, so it never matches a thread without one, such as a Discussion. A release has no new items, so such a rule can match it. A rule with `body` or `excludeBody` also needs the opening body, unless you have cleared the thread before. One that looks only at the repo, title, author, or reason can match without either. `sema` loads the file at startup and again when its modification time changes, checked at each sync. Each sync also checks every thread in the inbox against the rules, using the timeline stored for its newest notification, and leaves any thread that has none or that GitHub lists at a newer notification. While the file can't be read or parsed, no filter rule acts and the inbox shows the error.

Each automatic done records why in its action (see Write modes): the rule, the condition and term that matched, and what it looked at. To see what the filters marked done:

```sql
SELECT a.at, a.why, t.repo, t.number, t.title
FROM actions a JOIN threads t ON t.id = a.thread_id
WHERE a.actor = 'filter' ORDER BY a.at DESC LIMIT 50;
```

### Write modes

- `simulate` (default): records your actions after the undo delay and a rule's at once, without sending anything to GitHub.
- `live`: sends the requests for your actions after the undo delay and for a rule's at once, and records each request GitHub accepts.

Your Done or Unsubscribe is held in the server's memory for five seconds. Meanwhile the inbox leaves its threads out, on a reload or another device too, until a thread has newer activity, and no rule marks them done. Undo during that time drops the action, with nothing sent or recorded. After it, Undo is refused as too late. Nothing undoes a request GitHub accepted, but a thread marked done comes back by itself with its next activity.

When the delay ends, a `live` process waits for any sync in progress, syncs, and sends for each thread whose newest notification is still the one you acted on. A thread with newer activity comes back with it. Done is one request. Unsubscribe is two: the subscription set to ignored, then the done (only the done for a release). Each request GitHub accepts is a row in the `actions` table, which is never changed or deleted. A request that fails or times out records nothing and stops that thread's other request, as does a request GitHub accepted that `sema` couldn't record. The thread comes back with the error shown at the top of the inbox until you act on the thread again or `sema` restarts. There is no Retry button: to try again, act on the thread again. A rule's done that fails leaves its thread in the inbox. The merged rule and the filters judge the inbox at every sync, so they try again at the next one.

Syncs and sends run one at a time. When GitHub throttles a request, read or write, nothing is sent or synced until the time GitHub gives, and the sync that was throttled fetches and sends nothing more. An action whose delay ends during the hold is sent after it. A rule's dones not yet sent are dropped, and the next sync decides again. At shutdown, `sema` finishes a request in flight and drops the actions it holds. If a request GitHub accepted was never recorded, as after a crash, the thread is in the inbox. Acting on it again sends a harmless repeat.

These guard against a wrong write:

1. `sema` sends only two requests, to `api.github.com` with the notifications token: marking a thread done and setting its subscription to ignored. Read tokens are used only for GETs.
2. Nothing is sent from a simulate database. A database opens only in the mode it was created in, so switching to `live` starts with the live database.
3. A thread's requests are sent only while the notification acted on is still its newest, checked after a finished sync.
4. An action is refused when the page showed an older notification than the current one.
5. The inferred rules (own, merged, and unsubscribed) and filters with `skipIfAddressed` never mark done a notification that newly addresses you. A filter without `skipIfAddressed` marks done whatever it matches.

Nothing is sent for a thread in a repo in `skipRepos`. Acting on one shows that at the top of the inbox.

### GitHub tokens

`sema` holds no token that can write to a repository. `npm start` loads environment variables from `.env` in the repo root if it exists.

- `SEMA_NOTIFICATIONS_TOKEN`: a classic personal access token whose only scope is `notifications` (the notification endpoints accept only classic tokens). It lists notifications, sends the two thread writes, and reads public repositories and anything else that has no read token.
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
- Sends: each request to GitHub for an action, with its kind, the thread, and how it ended (`accepted`, `failed`, or `throttled`, with the error). `failed` and `throttled` go to standard error.
  `2026-11-22T19:52:07.630Z request done oxidecomputer/omicron#3211 accepted`
- Actions: each row added to `actions`, with the actor (`user` or a rule), the kind, and the thread.
  `2026-11-22T19:52:07.631Z action user done oxidecomputer/omicron#3211`
- Drops: your action on a thread that `sema` didn't send when its delay ended, and why: newer activity, a failed sync, or a repo in `skipRepos`.
  `2026-11-22T19:52:07.402Z dropped user done oxidecomputer/omicron#3211: newer activity`
- GitHub refusals: the method, URL, and full response body from GitHub, on standard error.
  `2026-11-22T19:52:07.629Z GitHub 404 for DELETE https://api.github.com/notifications/threads/123: {"message":"Not Found"}`
- Startup and shutdown: the settings in use at startup (see GitHub tokens) and the signal that stopped `sema`.
  `2026-11-22T19:51:58.003Z sema listening on http://127.0.0.1:7440`

The `actions` table in the database is the record of what GitHub accepted (see Write modes). The log is for watching the process run.

## Layout

- `src/types.ts` — domain types and pure timeline helpers
- `src/log.ts` — the log function: a timestamp in front of each line
- `src/config.ts` — JSON config and environment loader
- `src/github.ts` — GitHub REST API client and token resolution
- `src/store.ts` — SQLite store (`node:sqlite`): sightings, actions, derived thread state, timelines, seen items
- `src/filters.ts` — `filters.json` parser, compiler, and evaluator
- `src/inbox.ts` — sync engine, automatic rules, held actions and their sends, and thread content assembly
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
