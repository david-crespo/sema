# sema

A single-user inbox for GitHub notifications. The README covers setup, tokens, modes, the automatic rules, filters, and the keyboard.

## What each view shows

- **Inbox** (`/`): threads with a sighting newer than their last done that adds something (see **Found**), sorted by most recent activity, newest first. A thread the user just acted on is hidden while its undo window runs. A row has a blue dot unless the thread page was opened at or after the sighting the row shows and every item on the page has been seen, so only items with text to read keep the dot once the page has opened.
- **Done** (`/done`): the other threads that have been marked done, sorted by when they were last marked done, newest first. Each row shows what marked it done (the user or a rule) and why.
- **Thread page** (`/thread/<id>`): the thread's activity, newest first, so earlier activity is below. Items from before the last clear are collapsed to one line. Later items are open unless already seen. The page has up to the newest 50 items (20 until the thread's first clear). The page stands in for the issue or pull request page on GitHub, so the user rarely has to go there. It isn't meant to match GitHub: build the small part that covers most visits and leave out the rest. List all activity the page can show, including the user's own. Whether an item has been seen only affects whether it is collapsed.
- **Files tab** (`/thread/<id>/files`): on a pull request's page, the tabs Activity (the activity above) and Files. Files lists the changed files, each with its status, its lines added and removed, a link to its place in GitHub's diff, and a badge for its review threads that goes to the first under Activity. No diffs are fetched or stored. Items with text to read aren't marked seen while Files is on screen.

The server fetches a thread's whole timeline from GitHub and stores all of it. `Inbox.thread` picks the items for the page from the stored timeline, so changing how much of a thread the page shows needs no new GitHub requests. The server fetches a pull request's changed files at each new head commit and stores them in `pull_files`, which the Files tab and the `files` filter rule both read. An uploaded image or video in GitHub's HTML has a signed address that stops working within minutes. For a public repo, `Inbox.thread` rewrites each signed address to the upload's permanent address. That address doesn't load for a private repo, so for any other repo it fetches fresh HTML for the opening post and each listed item whose stored HTML has a signed address, and stores none of it.

## Vocabulary

- **Sighting**: one listing of a thread by GitHub at a new `updatedAt`. A thread has many.
- **Action**: a `done` or `unsubscribe`, written to the database once GitHub accepts it, or in `simulate` mode once it would have been sent. A user's action is held in memory until its undo window ends, and an undone one is never written. Stored actions are never changed or deleted. Each has an actor: `user`, or a rule (`merged`, `own`, `unsubscribed`, `filter`).
- **Done**: the thread is out of the inbox. It comes back with its next sighting that adds something and that no rule marks done.
- **Found**: what sema found since the thread's previous sighting, stored in `sightings.found`: `activity` when someone other than the user acted, `own` when only the user did, `changed` when nothing is new but a review thread was resolved or an item's text or the opening post was edited, and `same` when nothing differs. It is null when sema couldn't judge the sighting. Sema finds `changed` and `same` by comparing the fresh timeline and opening post with the stored ones. A sighting that found `changed` and doesn't newly address the user adds nothing: the thread stays in or out of the inbox, its row keeps the sighting it shows, and no rule judges it. Whether a sighting adds nothing is computed from `found` and the stored reasons wherever state is derived. Every other sighting adds something, including one that found `same`.
- **Clear**: a done by `user`, `own`, or `merged`. New activity is counted from the last clear. A done by the `filter` or `unsubscribed` rule isn't a clear, so a thread that a filter marked done still has its activity as new.
- **Seen**: for an item with text to read (a comment, a review with a body, or a comment in a review thread), its end was on screen on the thread page for half a second. Any other item, such as a commit, a label change, or an approval with no body, is seen once the thread page opens. Seen is stored per item. Marking a thread done doesn't mark its items seen, but the page treats items from before the last clear as seen.
- **News**: the timeline events that the rules check, the user's own included. The thread page lists all news, with the user's own marked as already seen.

## Where things are

- `src/github.ts`: every GitHub request.
- `src/store.ts`: the SQLite schema and queries. Use the best schema for the data. There is one user and one live instance, so don't bend a design to avoid a migration. When changing `TABLES`, increment `SCHEMA_VERSION` and add a step in `MIGRATIONS` to upgrade from the previous version. The server refuses to start on a database it can't migrate. `thread_state` is derived from sightings and actions by `#refresh`, and nothing else writes to it.
- `src/inbox.ts`: the sync loop, the rules, held actions, and thread content.
- `src/types.ts`: the Zod schemas for what `src/server.ts` sends, which the page also checks in development.
- `web/state.ts`: page state, kept current by a long-poll of `/api/inbox`. `web/route.ts`: which view and tab are on screen, and moving between them. `web/content.ts`: a thread's content, and fetching it before the thread opens. `web/timeline.ts`: how the thread page groups items.
- `e2e/`: Playwright tests against a fake GitHub (`src/fake-github.ts`). The phone project runs only the tests tagged `@touch`.

## Working here

- Run `npm run fmt`, then `npm run ci`, then `npm run e2e`. Run `npm run ci` and `npm run e2e` outside Claude Code's sandbox, which blocks binding a port, as the server tests and the browser tests do.
- vitest reports some tests as "expected fail". They are `test.fails` cases in `src/review2.test.ts` for known gaps.
- The server serves the built page from `dist/`. `npm run e2e` builds it first. Run `npm run build` before looking at a change to `web/` any other way.
- Before adding stored state or a new table, make sure to consider ways to avoid it. When stored state is needed, store what was observed instead of the one conclusion today's code draws from it, and derive the conclusion where it is read. For example, `sightings.found` has what sema found in a sighting, and whether that sighting adds something is derived from it.
- Put nothing specific to a page in the header (the top bar). What a thread page says about its thread, such as its repo and number, goes in the page below.
- For a UI change, look at it before reporting: take screenshots at desktop and phone widths with a small Playwright script that uses `startSema` from `e2e/sema.ts` and the fixtures in `e2e/fixtures.ts`.
- A live instance runs against real GitHub on another machine and changes only through `deploy/`. Don't deploy, and don't send it a `POST`, unless asked.
