# sema

A single-user inbox for GitHub notifications. See `README.md` for an overview, `docs/setup.md` for modes, tokens, and settings, and `docs/rules.md` for the automatic rules and filters.

## Views

- **Inbox** (`/`): threads with a sighting newer than their last done that adds something (see **Found**), newest activity first, hiding threads in their undo window. Row dots and the line under each title that says what happened (`rowNews`) come from `Pages.row` and `Store.inboxRows`.
- **Done** (`/done`): threads out of the inbox, newest done first, with actor and why.
- **Thread page** (`/thread/<id>`): activity newest first. The page stands in for the issue or pull request page on GitHub, so the user rarely has to go there. It isn't meant to match GitHub: build the small part that covers most visits and leave out the rest. List all activity the page can show, including the user's own. Whether an item is seen only affects whether it is collapsed.
- **Files tab** (`/thread/<id>/files`): on pull requests, changed files with GitHub diff links and review-thread badges. The files' own diffs are never fetched or stored.
- **API tab** (`/thread/<id>/api`): on pull requests in `oxidecomputer/omicron` that change the Nexus API's schema, a diff of its TypeScript client. The diff has its own endpoint (`/api/api-diff`), so the page never waits for it. It is fetched when the page opens, on any tab, since the tab shows its size.

## Vocabulary

- **Thread**: one subject with its own integer id, keyed by repo and issue/PR number, release id, workflow and branch, or notification (`subjectKey`).
- **Notification**: one GitHub notification thread (keyed by GitHub's id). Each belongs to one sema thread (a thread can have several). Every done or unsubscribe request is for one notification.
- **Sighting**: one GitHub listing of a notification at a new `updatedAt`, with an integer id in arrival order. Sema has no separate notifications table; a new thread's first sighting is stored in the same transaction.
- **Time order** and **arrival order**: sightings ordered by `updatedAt` (then id) vs. by id. Time order determines what a done covers and which sighting a row shows. Arrival order determines whether anything arrived since a page showed a thread (`arrived`) or since it opened (`Store.unchanged`, `Inbox.#unchanged`).
- **Action**: an immutable `done` or `unsubscribe` of one notification at its newest sighting, recorded once GitHub accepts it (or would have, in `simulate` mode), with an actor (`user`, `merged`, `unsubscribed`, `filter`, or, from a rule sema no longer has, `own`). User actions are held in memory during the undo window, and then until any newer update of the thread has been judged (`Inbox.#settled`). Merges and auto-merges aren't actions.
- **Done**: out of the inbox: every sighting that adds something is covered by a done of its notification (at or after that sighting in time order). A later sighting that adds something and that no rule marks done brings the thread back.
- **Clear**: a done by `user`, `merged`, or the old `own`. New activity is counted from the newest sighting with a clear. A done by `filter` or `unsubscribed` isn't a clear, so earlier activity stays new when the thread returns.
- **Found**: what sema found since the previous sighting (`sightings.found`, from `foundSince`): `activity` (a new item by someone else other than a label or milestone change, or any push that isn't known to be the user's), `own` (only the user's new activity), `changed` (edits, resolved-state changes, removals, or someone else's label or milestone changes), `same` (no visible difference other than reactions), or null if unjudged. A `changed` or `same` sighting that doesn't newly address the user adds nothing, so it doesn't cancel a held action either.
- **Seen**: stored per item in `seen_items`. Non-text items count as seen on open; items with text to read count once their end is in or above the window for half a second (`watchSeen`) or on `r`. An item that was above the window when the page jumped or new activity arrived counts only once its end is in the window. Marking done doesn't mark items seen, though pre-clear items, the user's own items, and items read on GitHub (`readByOwn`) are treated as seen without being stored.
- **News**: timeline events in `NewsEventKind` (`src/types.ts`), including the user's own, minus the close GitHub pairs with a merge (`mergeOf`). Rules check news. The thread page lists all news, while other GitHub events are stored but not shown.

## Invariants

Enforced by SQLite constraints and triggers:

- All sightings of a notification are in one thread.
- An action's sighting is in the action's thread.
- No sighting has two actions of one kind.
- An action is never changed or deleted.
- A rule's action is a done with a why. The user's action has no why.

`Store.check` (run only in tests) audits:

- Every thread has a sighting.
- Foreign keys hold.
- Releases and failed runs have no `unsubscribe` actions (neither has a subscription).
- A thread's kind and number fit its subject key (`subjectKey`, `Store.check`).
- A thread's first sighting in time order adds something.
- Each `thread_state` row matches `#derive`.

## Where things are

- `src/github.ts`: all GitHub requests and tokens. `ALLOWED` lists every non-GET request sema may send (method, path, body, and token), checked just before sending by `checkRequest` and `checkToken`; any GET may use any token. A new non-GET request needs an `ALLOWED` entry and a separate client method (never built from `ALLOWED`, so a mistake can't widen both). `GitHubClient` combines `GitHubReads`, `NotificationWrites`, and `PullWrites` so callers get only what they need.
- `src/store.ts`: SQLite schema, queries, and `subjectKey`. Use the best schema for the data (one user, one live instance — don't bend a design to avoid a migration). On schema changes, increment `SCHEMA_VERSION` and add literal SQL to `MIGRATIONS` without referencing `TABLES`. Once live and rollback databases pass a schema, delete older steps and update `src/schema-<N>.sql` from `sqlite_master` (tested against a fresh database). The server refuses unmigratable databases. Only `#refresh` writes `thread_state`.
- `src/inbox.ts`: sync loop, rule inputs, and held actions. `Inbox`, `Timelines`, `RunOnlyPulls`, `Pages`, and `Pulls` share `Context` (`src/context.ts`, no GitHub writes). Only `Inbox` gets `NotificationWrites` (`Inbox.#deliver` alone sends or records done/unsubscribe). Only `Pulls` gets `PullWrites`.
- `src/judge.ts` and `src/rules.ts`: pure timeline conclusions (`newsOf`, `ownIn`, `readByOwn`, and `foundSince`) and rule selection (`decide`). Rules needing a timeline use only one fetched in the same sync. `foundSince` compares the fetched timeline with the stored one before replacing it.
- `src/timelines.ts`: fetches and stores whole timelines. A pull request's pushes, from GitHub's activity API, are stored as listed next to its events, since the timeline doesn't say who pushed. `othersPushed` (`src/judge.ts`) follows them back from the head to tell whether only the user pushed since the previous sighting, and `ownIn` uses them to tell which commits are the user's. `src/subjects.ts`: subjects fetched at a sighting, and `RunOnlyPulls`, which checks inbox pull requests with only failed-run notifications left (any others are done) at each sync (conditional GET, ETags in memory), since GitHub doesn't update those notifications on a merge, close, or push. `src/page.ts`: builds thread pages from stored timelines (changing page display needs no new GitHub requests) and computes row dots. `src/news.ts`: the line on an inbox row and the preview of a comment's text. `src/pulls.ts`: merge/auto-merge requests and in-memory repo merge settings.
- `src/api-diff.ts`: makes API diffs, by running the client generator and `oxfmt` as child processes on two versions of the schema. Diffs are kept in memory by base and head commit. What it reads from a pull request is untrusted: keep the checks on gitstubs and file names, the limits on size, time, and memory, and the empty environment. `src/schema-cache.ts`: the schema files on disk (`<stateDir>/schemas`, never in the database), by git blob sha, with a record of which ones each pull request uses. `ApiDiffs.sweep`, run after syncs, deletes those over a week old that no inbox pull request uses. `oxfmt` is a runtime dependency for this, pinned because its version decides what the diffs look like.
- `src/types.ts`: Zod schemas for API responses (also checked in the browser in dev). Put kind-specific thread data in `ThreadContent` sections like `pull` (null for non-PRs), not top-level fields.
- `web/state.ts`: long-polled `/api/inbox` state. `web/route.ts`: view and tab routing. `web/content.ts`: thread content and prefetching. `web/timeline.ts`: activity grouping. `web/files.tsx` and `web/api-diff.tsx`: the Files and API tabs.
- `e2e/`: Playwright tests against `src/fake-github.ts`. The phone (Chromium) and iphone (WebKit) projects run only `@touch` tests, and swipes run only in Chromium. `startup.e2e.ts` alone runs `src/main.ts`, with `fetch` stubbed (`e2e/github-stub.ts`).

## Adding a GitHub feature

Sema takes over GitHub actions one feature at a time. New features don't go in `Inbox`:

- **Read for a thread page** (such as checks or reviewers): add a `GitHubReads` method, call it from `Pages` or a new `Context`-taking module, and add a `ThreadContent` section. Store it only if a row or rule needs it between visits.
- **User write** (such as commenting or approving): add an `ALLOWED` entry, a dedicated write interface (like `PullWrites`), and a module that alone gets it (like `Pulls`). Refuse what GitHub would refuse, send at once, wake the sync, and store nothing — the result arrives at the next sighting. Syncs and rules never send these writes (they aren't on `Context`).
- `src/imports.test.ts` lists server modules lowest-first with their allowed imports. Update it for any new module or import; modules import only modules above them and nothing outside `src/`.

## Working here

- `npm run dev` rebuilds the page and restarts the server on changes.
- Run `npm run fmt`, then `npm run ci`, then `npm run e2e`. The browser tests need Playwright's browsers (`npx playwright install chromium webkit`). Run `ci` and `e2e` outside Claude Code's sandbox, which blocks binding a port. GitHub Actions runs both on pull requests and `main`.
- vitest's "expected fail" results are `test.fails` cases in `src/review2.test.ts` for known gaps.
- The server serves `dist/`; `npm run e2e` builds it first, or run `npm run build` before viewing `web/` changes another way.
- `Store.check` runs after every test opening a store (`src/test-setup.ts`, `e2e/sema.ts`). Add new stored-state invariants to `Store.check` and **Invariants** above. `src/invariants.test.ts` also fuzzes syncs, actions, restarts, 304s, and changes to `filters.json` against protocol and polling invariants (no `done`/`unsubscribe` for an unstored notification time, no rule action on a notification done elsewhere or without a fresh timeline, no `done` by a filter that `filters.json` no longer has or that a keep rule overrides, poll interval observed, no sync/rule merge, and every listed notification stored on quiet syncs).
- `src/sync-histories.test.ts` runs the real sync loop, rules, and store through every short history of GitHub activity, refusals, and restarts from a few starting states, and some long random ones. Only GitHub and the clock are fake. The expected answers (which Dones may be sent, and what the inbox ends up showing) are written separately in the test, without sema's code, so that it can catch a mistake in a rule. When it fails, replay the history it prints (`HISTORY="ci close refuse2" npx vitest run src/sync-histories.test.ts`) and decide whether sema or the expected answer is wrong. A change to a rule in `docs/rules.md` needs the same change in the test's `World`.
- Avoid new tables or stored state; when needed, store observations rather than derived conclusions and derive on read (for example, `sightings.found` stores what sema found; whether it adds something is derived).
- Keep page-specific details out of the header (top bar); thread details go in the page below.
- For UI changes, inspect desktop (dark mode) and phone (system theme) screenshots before reporting, using a Playwright script with `startSema` (`e2e/sema.ts`), `e2e/fixtures.ts`, and `deviceScaleFactor: 2`. Single-theme desktop mockups or screenshots should be dark.
- A live instance runs against real GitHub on another machine and changes only via `deploy/`. Don't deploy or send it a `POST` unless asked.
