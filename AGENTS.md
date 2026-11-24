# sema

A single-user inbox for GitHub notifications. The README covers setup, tokens, modes, the automatic rules, filters, and the keyboard.

## What each view shows

- **Inbox** (`/`): threads with a sighting newer than their last done that adds something (see **Found**), sorted by most recent activity, newest first. A thread the user just acted on is hidden while its undo window runs. A row has a blue dot unless every item on the thread page has been seen and the page was opened at or after the last to arrive of the sightings that put the thread in the inbox and didn't find only the user's own activity (or of all of them, when each found only that). Once the page opens, only items with text to read keep the dot. A pull request's row has a red ✕ beside its number when the newest completed run of a workflow for it failed.
- **Done** (`/done`): the other threads that have been marked done, sorted by when they were last marked done, newest first. Each row shows what marked it done (the user or a rule) and why.
- **Thread page** (`/thread/<id>`): the thread's activity, newest first, so earlier activity is below. When a pull request's row has the ✕, its page has a line under its title that links to each of those failed runs. Items from before the last clear are collapsed to one line. Later items are open unless already seen. The page has up to the newest 50 items (20 until the thread's first clear). The page stands in for the issue or pull request page on GitHub, so the user rarely has to go there. It isn't meant to match GitHub: build the small part that covers most visits and leave out the rest. List all activity the page can show, including the user's own. Whether an item has been seen only affects whether it is collapsed.
- **Files tab** (`/thread/<id>/files`): on a pull request's page, the tabs Activity (the activity above) and Files. Files lists the changed files, each with its status, its lines added and removed, a link to its place in GitHub's diff, and a badge for its review threads that goes to the first under Activity. No diffs are fetched or stored. Items with text to read aren't marked seen while Files is on screen.

The server fetches a thread's whole timeline from GitHub and stores all of it. `Inbox.thread` picks the items for the page from the stored timeline, so changing how much of a thread the page shows needs no new GitHub requests. The server fetches a pull request's changed files at each new head commit and stores them in `pull_files`, which the Files tab and the `files` filter rule both read. At each new sighting of a `CheckSuite` notification, which GitHub sends when a workflow run the user started fails, and at each sync while an inbox pull request shows a failed run, the server lists that repo's recent completed runs, once per sync, and stores them in `workflow_runs`. A `CheckSuite` notification goes in the thread of the pull request its run is for, or else in a thread for its workflow and branch (see `Inbox.#runOf` and `subjectKey`). Which runs a pull request's row shows is derived where it is read. An uploaded image or video in GitHub's HTML has a signed address that stops working within minutes. For a public repo, `Inbox.thread` rewrites each signed address to the upload's permanent address. That address doesn't load for a private repo, so for any other repo it fetches fresh HTML for the opening post and each listed item whose stored HTML has a signed address, and stores none of it.

## Vocabulary

- **Thread**: sema's record of one subject, with an integer id of its own that the page's address and the API use. A subject is an issue or pull request by its repo and number, a release by its id, or anything else by its notification (see `subjectKey`).
- **Notification**: one of GitHub's notification threads, keyed by GitHub's id. Each belongs to one thread. A thread has one or more. A request to GitHub to mark done or unsubscribe is for one notification.
- **Sighting**: one listing of a notification by GitHub at a new `updatedAt`, with an integer id in the order sema stores it. A sighting is in its notification's thread, so a thread's sightings are those of all its notifications. Sema has no other record of a notification, and stores its first sighting in the same transaction as any new thread for it.
- **Time order** and **arrival order**: sightings sorted by `updatedAt` (then id) for time order, and by id for arrival order. The two differ when a sighting arrives with an `updatedAt` earlier than that of a stored sighting of another notification. Time order determines what a done covers and which sighting a row shows. Arrival order determines whether anything arrived since a page showed a thread (`arrived` in the API), since the thread page opened, or since a rule judged the thread. `Store.unchanged` is the only check of arrival order.
- **Action**: a `done` or `unsubscribe` of one notification at its newest sighting, written to the database once GitHub accepts the request, or in `simulate` mode once it would have been sent. A user's Done or Unsubscribe on a thread is held in memory until its undo window ends. Then, if no sighting has arrived on the thread since the page showed it, sema sends a `done`, or an `unsubscribe` and then a `done`, for each notification that has no action of that kind at its newest sighting. Undoing it sends and writes nothing. When GitHub accepts some of a thread's requests and refuses one, the accepted ones are written, the thread stays in the inbox with the error, and acting on it again sends only the rest. Stored actions are never changed or deleted. Each has an actor: `user`, or a rule (`merged`, `own`, `unsubscribed`, `filter`).
- **Done**: the thread is out of the inbox: each of its sightings that adds something is at or before a done of its notification. It comes back with a later sighting of any of its notifications that adds something and that no rule marks done.
- **Found**: what sema found since the thread's previous sighting, stored in `sightings.found`: `activity` when someone other than the user acted, `own` when only the user did, `changed` when nothing is new but a review thread was resolved or an item's text or the opening post was edited, and `same` when nothing differs. It is null when sema couldn't judge the sighting. A sighting of a failed run's notification (reason `ci_activity`) found `activity`, whatever the timeline has. Sema finds `changed` and `same` by comparing the fresh timeline and opening post with the stored ones. A sighting that found `changed` and doesn't newly address the user adds nothing: the thread stays in or out of the inbox, its row keeps the sighting it shows, and no rule judges it. Whether a sighting adds nothing is computed from `found` and the stored reasons wherever state is derived. Every other sighting adds something, including one that found `same`.
- **Clear**: a done by `user`, `own`, or `merged`. New activity is counted from the newest sighting with a clear. A done by the `filter` or `unsubscribed` rule isn't a clear, so a thread that a filter marked done still has its activity as new.
- **Seen**: for an item with text to read (a comment, a review with a body, or a comment in a review thread), its end was on screen on the thread page for half a second. Any other item, such as a commit, a label change, or an approval with no body, is seen once the thread page opens. Seen is stored per item. Marking a thread done doesn't mark its items seen, but the page treats items from before the last clear as seen.
- **News**: the timeline events that the rules check, the user's own included. The thread page lists all news, with the user's own marked as already seen.

## Invariants

`Store.check`, an audit that only tests run, lists each of these that the database fails:

- Every thread has a sighting.
- All sightings of a notification are in one thread.
- An action's sighting is in the action's thread.
- No unsubscribe is for a release or for a failed run's notification, which have no subscription.
- A thread's kind and number fit its subject key (see `subjectKey`). A thread keyed by an issue's or pull request's number has that number. A release's thread is a release. A thread keyed by a workflow and branch is a `CheckSuite`. A thread keyed by its notification has only that notification and is a `CheckSuite` when the notification is of a failed run. (Schema 14 keyed an issue's or pull request's thread by its notification when an earlier thread already had its number.)
- Each thread's `thread_state` row matches what `#derive` computes from its sightings and actions.
- Each request `Store.pending` returns for a thread is for a notification in that thread.
- Foreign keys hold.

## Where things are

- `src/github.ts`: every GitHub request.
- `src/store.ts`: the SQLite schema and queries, and `subjectKey`, which decides the thread a new notification joins. Use the best schema for the data. There is one user and one live instance, so don't bend a design to avoid a migration. When changing `TABLES`, increment `SCHEMA_VERSION` and add a step in `MIGRATIONS` to upgrade from the previous version. The server refuses to start on a database it can't migrate. `thread_state` is derived from sightings and actions by `#refresh`, and nothing else writes to it.
- `src/inbox.ts`: the sync loop, the rules, held actions, and thread content.
- `src/types.ts`: the Zod schemas for what `src/server.ts` sends, which the page also checks in development.
- `web/state.ts`: page state, kept current by a long-poll of `/api/inbox`. `web/route.ts`: which view and tab are on screen, and moving between them. `web/content.ts`: a thread's content, and fetching it before the thread opens. `web/timeline.ts`: how the thread page groups items.
- `e2e/`: Playwright tests against a fake GitHub (`src/fake-github.ts`). The phone project runs only the tests tagged `@touch`.

## Working here

- Run `npm run fmt`, then `npm run ci`, then `npm run e2e`. Run `npm run ci` and `npm run e2e` outside Claude Code's sandbox, which blocks binding a port, as the server tests and the browser tests do.
- vitest reports some tests as "expected fail". They are `test.fails` cases in `src/review2.test.ts` for known gaps.
- The server serves the built page from `dist/`. `npm run e2e` builds it first. Run `npm run build` before looking at a change to `web/` any other way.
- `Store.check` runs after every test that opens a store: in `src/test-setup.ts` for vitest, and in `e2e/sema.ts` when a test's server closes. When adding stored state, add its invariants to `Store.check` and to **Invariants** above.
- Before adding stored state or a new table, make sure to consider ways to avoid it. When stored state is needed, store what was observed instead of the one conclusion today's code draws from it, and derive the conclusion where it is read. For example, `sightings.found` has what sema found in a sighting, and whether that sighting adds something is derived from it.
- Put nothing specific to a page in the header (the top bar). What a thread page says about its thread, such as its repo and number, goes in the page below.
- For a UI change, look at it before reporting: take screenshots at desktop and phone widths with a small Playwright script that uses `startSema` from `e2e/sema.ts` and the fixtures in `e2e/fixtures.ts`.
- A live instance runs against real GitHub on another machine and changes only through `deploy/`. Don't deploy, and don't send it a `POST`, unless asked.
