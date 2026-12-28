# sema

`sema` is an inbox for GitHub notifications. It looks like the notification, pull request, and issue lists on GitHub. It keeps its own record of each thread, so when a thread comes back it shows you what happened since you last marked it done.

## Setup

Requires Node.js 24.8 or later.

1. Install the dependencies and build the page:

   ```bash
   npm install
   npm run build
   ```

2. Set the GitHub tokens in the environment, or in a `.env` file in the repo root, which `npm start` loads if it exists:
   - `SEMA_NOTIFICATIONS_TOKEN`: a classic personal access token whose only scope is `notifications`. GitHub's notification endpoints accept only classic tokens. It is required in `live` mode. `sema` uses it to list notifications, to mark threads done or unsubscribe from them, and to read the repositories of owners with no `SEMA_FG_TOKEN_<OWNER>`, which works only for public ones.
   - `SEMA_FG_TOKEN_<OWNER>`: an optional fine-grained (FG) token for one owner's repositories, including private ones, with Actions, Issues, Pull requests, and Metadata set to read. To merge pull requests from `sema` (see [Merge](#merge)), also set Contents to read and write. For auto-merge, set Pull requests to read and write too. `<OWNER>` is the owner's login in uppercase with each hyphen replaced by an underscore, so the token for `acme-corp` is `SEMA_FG_TOKEN_ACME_CORP`. These tokens used to be `SEMA_READ_TOKEN_<OWNER>`. `sema` refuses to start while a variable still has the old name.
   - `SEMA_GITHUB_TOKEN`: an optional token for development in `simulate` mode, used in place of `SEMA_NOTIFICATIONS_TOKEN` when that is unset. The fine-grained tokens are used as usual. When both are unset in `simulate` mode, `sema` uses `gh auth token`.

3. Start the server:

   ```bash
   npm start
   ```

By default, `sema` listens on `127.0.0.1:7440`, keeps its state in `~/.local/state/sema/` (`$XDG_STATE_HOME/sema/` when that is set), and writes its log to standard output and standard error. Run `npm run build` again after changing anything under `web/`.

In `simulate` mode, the default, `sema` reads from GitHub and records what you and the automatic rules do in its own database, without sending anything to GitHub. In `live` mode, it sends those actions to GitHub too. Each mode has its own database: `sema-simulate.db` or `sema-live.db` in the state directory, unless `dbPath` is set. `sema` exits at startup if the database was created in the other mode. If the database has an older schema version that `sema` can migrate, `sema` copies it to `<database path>.v<old schema version>` at startup and migrates it. If the database's schema version is too old to migrate or newer than `sema`'s, `sema` exits at startup. To start over, move the file aside. `sema` then creates a new one and fills it from GitHub at the next sync.

`sema` reads `$SEMA_CONFIG` (default: `<stateDir>/config.json`) if it exists. Environment variables override its fields. It syncs every minute while a page is in view and every `idleSyncSeconds` while none is, or less often when GitHub's poll interval or rate limit requires it. A page in a background tab or a minimized window isn't in view. When a page comes back into view, such as when you switch to its tab or window, `sema` syncs at once if GitHub's poll interval has passed since the last sync, or else when it has.

| Field (`config.json`) | Env var                                | Default                                                            |
| --------------------- | -------------------------------------- | ------------------------------------------------------------------ |
| `port`                | `SEMA_PORT`                            | `7440`                                                             |
| `stateDir`            | `SEMA_STATE_DIR`                       | `~/.local/state/sema`                                              |
| `mode`                | `SEMA_MODE`                            | `"simulate"` (`"simulate"` or `"live"`)                            |
| `skipRepos`           | `SEMA_SKIP_REPOS` (comma-separated)    | `[]`                                                               |
| `allowedHosts`        | `SEMA_ALLOWED_HOSTS` (comma-separated) | `[]` (`localhost`, `127.0.0.1`, and `[::1]` always allowed)        |
| `filtersPath`         | `SEMA_FILTERS_PATH`                    | `<stateDir>/filters.json`                                          |
| `dbPath`              | `SEMA_DB_PATH`                         | `<stateDir>/sema-<mode>.db`                                        |
| `idleSyncSeconds`     | `SEMA_IDLE_SYNC_SECONDS`               | `900` (`0` to sync only while a page is in view, or at least `60`) |

`sema` doesn't fetch notifications from the repositories in `skipRepos` and never sends anything for their threads. To reach `sema` through a proxy under another host name, add that name to `allowedHosts`.

## Automatic rules

At each sync, `sema` checks each thread in the inbox against four rules, in this order, and marks the thread done when one matches:

- merged: you merged or closed the pull request or issue, and nobody reopened it or acted on it at or after the close. A merge by auto-merge isn't yours, though GitHub records it under the name of whoever enabled auto-merge. It doesn't count as your own activity for this rule, the own rule, or a filter's `itemActors`, so the thread comes to the inbox when the pull request merges.
- unsubscribed: you unsubscribed from the thread, the notification's reason is `subscribed` or `state_change`, and nothing new mentions you.
- own: you acted since the previous notification, and nobody else did anything that the thread page shows, other than a label or milestone change (GitHub sends no notification for those) or something with no text to read that counts as read on GitHub (see below). Someone else's new comment, review with a body, or review comment keeps the rule from acting, even one you read, since you may reply again. The thread then comes to the inbox, with no blue dot when nothing on it is unread. Events by others that the page doesn't show, such as adding the thread to a project, don't count. At a thread's first notification, the thread is also one you opened, or one whose opening post counts as read on GitHub. On a pull request, nobody else has pushed to it since then. A commit counts as yours when its git author name is your GitHub profile name.
- filter: a rule in `filters.json` matches (see below).

The merged, unsubscribed, and own rules never mark a thread done when the notification newly mentions you, mentions your team, requests your review, assigns you, or is about a failed workflow run of yours. A filter rule skips such a notification only when its `skipIfAddressed` is `true`. The merged rule has one exception: it marks the thread done when the notification is about a run that failed before you merged or closed the pull request, since you were on its page then. The unsubscribed, own, and filter rules act only when the thread has no earlier notification since it was last marked done. A thread that a rule marked done comes back with its next notification that no rule marks done. It then shows everything since you last marked it done yourself. When a rule marks a thread done and GitHub refuses the request, or a throttle or a pending action of yours delays it, `sema` sends it again at the next sync if no new notification for the thread has arrived. For a pull request with only failed-run notifications, it also drops the request when the check described under Failed CI finds that the pull request changed. The rules then judge the thread again.

`sema` checks a notification against the own rule only in the sync where the notification arrives. It checks every thread in the inbox against the other rules at every sync, so a thread whose activity couldn't be fetched at first is checked once a later sync fetches it. A rule that depends on a thread's activity uses only activity fetched in that sync. When `sema` already has the activity stored, it fetches the activity again before marking the thread done, so that a reply GitHub hasn't sent a notification for yet keeps the thread in the inbox.

Some notifications have nothing new on the thread page. Either nothing it shows changed, as when someone links a pull request or adds the thread to a project, or only something it already had changed: someone resolved a review thread, or edited a comment, review, review comment, or the opening post. A notification whose only new items are someone else's label or milestone changes counts the same way. GitHub sends no notification for those changes, so `sema` finds them only with a notification for something else. Such a notification leaves the thread as it was. The thread stays in or out of the inbox, its row's blue dot stays on or off, and no rule judges the notification. By itself, someone else's unseen label or milestone change never turns on the row's blue dot. GitHub's timeline can lag the notification, so when nothing changed at all, `sema` looks again at a later sync, at least 30 seconds later. A comment that shows up by then counts as new activity. A notification also counts as new activity when it newly mentions or otherwise addresses you, or when `sema` doesn't have the thread as it was at the previous notification.

When you comment, review, comment in a review thread, close, merge, or transfer an issue on GitHub, you were on the thread's page there, so `sema` counts earlier items by others as read. An item with text to read (a comment, a review with a body, or a review comment) counts only when it is more than two minutes older than your action, since it may have arrived while you were writing. The opening post counts as read when it is more than two minutes older than your action too. A comment in a pending review dates from when the review was submitted, since nobody else sees it before then. Read items are seen on the thread page. They don't count as new activity either, except commits, which can be pushed after they were written. A row whose notification is more than two minutes older than your action has no blue dot once every item on its page is seen, even if you never opened the page in `sema`.

An inbox row has a line under its title that says what happened, such as `carol approved: Looks good` or `bob opened this`. It is about what you haven't seen since you last cleared the thread, or once you have seen everything, about all activity since then. Mentions (including in the opening post), review requests, and assignments addressed to you come first. When GitHub reports a new mention without a matching item, as it can for an edit, the line says `someone mentioned you`. Next comes the newest comment, review, or decision by a person, such as a merge, then the opening post. Until you visit the thread, the opening post takes priority over its author’s follow-up comments. A push or a bot's comment is on the line only when there is nothing else. `+2 more` counts the other unseen items, without pushes, bots' comments, and the like. A row whose newest notification is for a failed run says which workflows failed. A release has no line.

## Filters

`filters.json` has an object with a `rules` list. Each rule has an `id`, a `name`, and at least one of `repo`, `authors`, `itemActors`, `title`, `body`, or `files`. A rule matches when all of its fields match. For `repo`, `authors`, `title`, `body`, and `files`, a list matches when any of its entries does. Terms match whole words, regardless of case.

| Field             | Matches                                                                                                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo`            | The repository (`owner/repo`), or any of a list of them                                                                                                                             |
| `authors`         | The login of whoever opened the thread                                                                                                                                              |
| `title`           | A term in the title                                                                                                                                                                 |
| `body`            | A term in the title, in the opening description until you first mark the thread done, or in anything new, such as a comment or the file path of a review comment                    |
| `itemActors`      | New activity since the previous notification, when all of it that isn't your own is by these logins                                                                                 |
| `files`           | A pull request that changes a path matching one of these patterns, where `*` matches within a directory and `**` across directories. A renamed file matches at its old or new path. |
| `excludeTitle`    | Doesn't match when a term is in the title                                                                                                                                           |
| `excludeBody`     | Doesn't match when a term appears anywhere that `body` matches                                                                                                                      |
| `excludeFiles`    | Doesn't match a pull request that changes a path matching one of these patterns, as in `files`                                                                                      |
| `skipIfAddressed` | With `true`, doesn't match a notification that addresses you, such as a mention, a review request, or an assignment                                                                 |
| `keep`            | With `true`, the rule is a keep rule: when it matches, no filter marks the thread done. It can't have `skipIfAddressed`.                                                            |

The first rule that matches marks the thread done, unless a keep rule matches too. With these rules, a thread in omicron with "support bundle" in its title is marked done, unless it is a pull request that changes the Nexus API schema:

```json
{
  "rules": [
    {
      "id": "omicron-support-bundles",
      "name": "omicron: support bundles",
      "repo": "oxidecomputer/omicron",
      "title": ["support bundle"],
      "skipIfAddressed": true
    },
    {
      "id": "omicron-nexus-api",
      "name": "omicron: Nexus API changes",
      "keep": true,
      "repo": "oxidecomputer/omicron",
      "files": ["openapi/nexus/*"]
    }
  ]
}
```

A keep rule stops only the filters, never the merged, unsubscribed, or own rule. A rule with `itemActors`, `body`, `excludeBody`, or `skipIfAddressed` uses the thread's timeline, so it never matches a Discussion. If a timeline fetch fails for an issue or pull request and a keep rule needs that timeline to decide, filtering waits until the read succeeds. A rule with `files` matches only pull requests. `excludeFiles` has no effect on anything else, so a rule with `title` and `excludeFiles` still matches issues. When `sema` can't get a pull request's changed files, a keep rule with `files` or `excludeFiles` keeps the thread. An ordinary rule with either doesn't match.

`sema` reloads `filters.json` at the next sync after it changes and checks the threads already in the inbox against the new rules too. Before sending a delayed Done from a filter, `sema` checks the current rules and activity again. While the file can't be read or parsed, no filter acts. The inbox shows the error.

## Writes to GitHub

In `live` mode, `sema` sends five kinds of write request, all to `api.github.com`: marking a notification thread done, setting its subscription to ignored for Unsubscribe, merging a pull request when you choose Merge, and the two GraphQL mutations that enable and disable a pull request's auto-merge when you choose Enable auto-merge or Disable auto-merge. GitHub keeps notifications as threads of its own. A thread in `sema` is about one issue, pull request, or release, or one notification of any other kind, and can have more than one of GitHub's threads. Done marks each of them done. Unsubscribe sets each subscription to ignored and marks each done. Neither sends a request that GitHub has already accepted since the notification's latest activity. When GitHub accepts some requests and refuses one, the thread stays in the inbox with the error. Choosing Done or Unsubscribe again sends only the rest.

At startup in `live` mode, `sema` checks the scopes GitHub returns for `SEMA_NOTIFICATIONS_TOKEN` and exits unless the only one is `notifications`, so that token can't write to a repository. A `SEMA_FG_TOKEN_<OWNER>` with Contents set to read and write can. Beyond merging the owner's pull requests, it can push commits to the owner's repositories and do anything else that Contents write allows. `sema` sends a fine-grained token only on `GET` requests, the GraphQL query for a pull request's review threads, pull request merges, and the two auto-merge mutations, each for that token's owner. Before each request, `checkRequest` in `src/github.ts` refuses every request but a `GET`, the two notification writes, that GraphQL query, a merge, and the two auto-merge mutations. `checkToken` refuses a fine-grained token on any other request. It also refuses the notifications token on a merge or a GraphQL request. The auto-merge mutations have the pull request's GraphQL id and no owner, so `checkToken` can only check that their token is a fine-grained one. `sema` sends the owner's token. GitHub refuses a token for another owner.

After you choose Done or Unsubscribe, a notice shows the thread title and an Undo button for four seconds. Click Undo or press `z` to undo the action. `z` keeps working after the notice disappears. Each press undoes the newest unsent action from this tab. A new notice then says what was undone and has a Redo button, which repeats the action if the thread hasn't changed. Without a keyboard, as on a phone, you can only undo the newest action while its four-second notice is showing.

After 15 seconds, `sema` sends the action to GitHub in `live` mode, or records it in `simulate` mode, unless the thread has newer activity or its repository is in `skipRepos`. A notification with only your own activity, such as the one for a merge you just made, isn't newer activity unless it newly mentions or otherwise addresses you. The Done covers it. When `sema` stops, as for a restart, it sends or records every unsent action right away, so it can no longer be undone. An action blocked by GitHub's rate limit is dropped.

## Merge

When a pull request in the inbox is open, its repository isn't in `skipRepos`, and `sema` has a fine-grained token for its owner, its state pill, "Open", is a button with a caret. It opens a menu under the pill with Merge… and Enable auto-merge. The keys `m` and `M` choose them whether or not the menu is open. In the menu, the up and down arrow keys move between them. Any other shortcut closes the menu. Done, Unsubscribe, and the GitHub link stay in the action bar, since they are about the notification.

When the repository allows only one merge method, the menu has that method in place of Merge…, such as "Squash and merge…", which still opens the dialog. When the repository doesn't allow auto-merge, the menu leaves out Enable auto-merge, and `M` does nothing unless auto-merge is already enabled. `sema` keeps each repository's merge settings in memory only. It reads them from GitHub when you open a pull request's page from within `sema` and they are unknown or more than an hour old, and again each time the dialog opens or auto-merge is enabled. A thread page loaded directly in the browser has only what `sema` already has, and a failed read isn't tried again for an hour. Until `sema` has the settings, as after a restart, the menu has Merge… and Enable auto-merge.

Merge…, or `m`, opens a dialog that fetches from GitHub whether the pull request can merge and which merge methods the repository allows. The dialog has a status line, such as "Ready to merge." or "Has conflicts with its base branch.", and a choice of method when the repository allows more than one. Its merge button is disabled when the pull request has conflicts, is a draft, or is already merged or closed, and when the repository allows no merge method. In any other state, such as with failing checks or a missing review, the button is enabled and GitHub decides. The merge is for the head commit GitHub reported when the dialog opened, so GitHub refuses it when someone has pushed since. It uses the repository's default commit message.

If the commit GitHub reports differs from the one on the page, or the page has no commit to compare, the dialog warns you and links to the current diff. Pressing Enter as the dialog opens won’t confirm it.

Enable auto-merge, or `M`, acts immediately when the commits match. Otherwise you get the same warning and a choice to enable auto-merge for the new commit. If the commit changes again before you confirm, you’ll need to review the new one. GitHub then merges the pull request once its required reviews and checks pass. `sema` reads the pull request and the repository from GitHub first and picks the first merge method the repository allows, in the order squash, merge commit, and rebase. It refuses with a message when the repository doesn't allow auto-merge or the pull request has conflicts, is a draft, is merged or closed, or can merge now. GitHub refuses auto-merge for a pull request that can merge now too, since there is nothing to wait for. When auto-merge is already enabled, it sends nothing. Otherwise GitHub decides. Like a merge, auto-merge is for the head commit GitHub reported, so GitHub refuses it when someone has pushed since.

When the pull request's timeline, as `sema` last fetched it, has auto-merge enabled, a thin vertical line and a lightning-bolt icon appear in the pill between "Open" and the caret. The menu then has Disable auto-merge, even when the repository doesn't allow auto-merge. Disable auto-merge, or `M`, disables it at once and leaves the thread in the inbox. `sema` stores nothing about Disable auto-merge, so the page shows auto-merge as disabled only until you leave it or new activity arrives. A reload shows it as enabled again until `sema` fetches the timeline again at the pull request's next notification. Auto-merge events change the page but aren't listed in the activity.

`sema` can't tell what a fine-grained token's permissions are. Merge… and Enable auto-merge show even when the owner's token lacks the write permissions they need. GitHub then refuses them with a 403. When GitHub refuses a merge for any reason, the dialog shows GitHub's message and stays open. When enabling or disabling auto-merge is refused, the message shows in a notice at the bottom of the page.

After a merge, or after auto-merge is enabled, `sema` marks the thread done as Done does, with Undo for the Done. The merge or auto-merge itself can't be undone from Undo. `sema` stores nothing about either. The merge shows up in the pull request's activity at its next notification. Merge and the auto-merge item are disabled while a merge or auto-merge request for the thread is in flight. When GitHub answers after you have left the thread, `sema` still marks the thread done after a merge or after auto-merge is enabled, but leaves you on the page you are on. A refusal then shows in a notice at the bottom of the page. So does an auto-merge that needs you to confirm a new commit, which isn't enabled. In `simulate` mode, `sema` still reads from GitHub and sends nothing. Merge… and Enable auto-merge still mark the thread done.

## Done

The Done tab, at `/done`, lists the threads that aren't in the inbox, the most recently marked done first. A row has a badge with who marked the thread done and why, unless you marked it done with Done, such as `You · unsubscribed` or `Filter "omicron: internals" · title has "wicket"`. The row's time is when the thread was marked done. A done thread's page has "Done", who and why, and that time in a box under its title. A thread that comes back leaves the list until it is marked done again.

## Files

A pull request's page has tabs under its description: Activity, Files, at `/thread/<id>/files`, and for some pull requests API (see API diff). Files lists the changed files in GitHub's order, each with whether it was added, removed, modified, or renamed and its lines added and removed. A file links to its place in the pull request's diff on GitHub. A file with review threads has a badge with their count, blue while one has a comment you haven't seen, that goes to the first unread conversation under Activity, or the first conversation when all are read. When older activity is omitted, a link at the bottom shows how many items are on GitHub beyond the ones shown here. The tab has no diffs.

`sema` fetches a pull request's file list once for each head commit and keeps it, and the `files` filter rule uses the same list. GitHub gives no list for a pull request that changes 3,000 files or more, and the tab then links to the files on GitHub.

## API diff

A pull request in `oxidecomputer/omicron` that changes the schemas of the Nexus external API, in `openapi/nexus/`, has a third tab, API, at `/thread/<id>/api`. It has a diff of the TypeScript client, generated with `@oxide/openapi-gen-ts` and formatted with `oxfmt`. It compares the latest version of the schema at the pull request's head commit with the version before it, and shows both versions. When the pull request edits the latest version in place instead of adding one, the diff is from that version as it was where the pull request's branch left its base, and says "edited in place". The change of the client's `apiVersion` is left out. The tab has the number of lines the diff adds and removes, which is 0 when nothing in the client changes. The copy button over the diff copies it as a `diff` code block, to paste into a comment on GitHub.

The page shows without waiting for the diff, which takes a few seconds the first time, and the number appears when it is ready. When the changed files `sema` has stored for the pull request include no schemas, as before a push that adds one, the tab appears only once there is a diff. On a pull request without one, the tab's address goes to Activity. Each time you open the page of an Omicron pull request, and when new activity arrives while it is open, `sema` asks GitHub for the pull request's head commit, so the diff is right after a push that GitHub sent no notification for. If the diff can't be made, the tab says why, with Retry.

`sema` keeps the schema files it downloads, about 100 KB each compressed, in `<stateDir>/schemas`. It deletes a file once it is over a week old and no pull request in the inbox uses it. When the files take more than 50 MB, it deletes the oldest, those not in use first. You can delete the directory at any time.

## Failed CI

When a workflow run you started fails, GitHub sends a separate notification for that failure, of the kind `CheckSuite`. Its title has the workflow and the branch, such as "CI workflow run failed for fix branch". At each new one, `sema` lists the repository's 100 most recent completed runs, once per sync, and stores them. It finds the notification's run: the failed run of that workflow on that branch that ended nearest before the notification, within five minutes. When it finds no run, it looks again at the next sync. After three syncs list the runs without finding a match, the notification is a thread of its own.

When the run is for a pull request, the notification goes in the pull request's thread, which `sema` starts if it has none. The pull request is the one GitHub lists for the run, or else one that `sema` has seen with the run's head commit. Otherwise, the failures of a workflow on a branch, such as CI on main, are one thread. Its title has the workflow, the branch, and the newest failed run's commit. Its row and page link to that run. A notification that is already in a pull request's thread stays there at its later updates, even when `sema` finds no run.

A pull request whose newest completed run of a workflow failed has a red ✕ beside its number in the list. Its page has a line under the title with each workflow that failed, linking to the run on GitHub. While such a pull request is in the inbox, `sema` lists its repository's runs at each sync, so the ✕ goes away once a re-run or a newer run passes.

GitHub doesn't update a failed-run notification when its pull request is merged, closed, or pushed to, and it sends no other notification when you merge your own pull request. While an inbox pull request has only failed-run notifications, `sema` sends a conditional request for it at each sync with the ETag of the last response. A 304 response changes nothing and doesn't count against GitHub's primary rate limit. Otherwise `sema` stores the pull request's state, title, labels, size, and opening post, and fetches its activity again if its state or head commit changed. When any request of a check fails, `sema` stores nothing from that check and repeats it in full at the next sync. If you merged or closed the pull request, the merged rule marks the thread done. Someone else's merge or close only updates the state on its row and page, and the thread stays in the inbox. `sema` keeps the ETags in memory only, so the first request for each pull request after a restart gets the whole pull request.

A failed run brings a done thread back. Since it counts as addressing you, the own and unsubscribed rules never mark it done, and the merged rule marks it done only when you merged or closed the pull request after the failure. Filters judge it like any other notification. Done marks a thread's failed-run notifications done with the rest. Unsubscribe applies to the pull request's own notifications, so a thread with only failed-run notifications doesn't offer it.

## Keyboard

In a thread, `d`, `u`, and `o` act on that thread. In the inbox, they act on the highlighted thread. In the Done list, `o` does.

In a thread, `j` brings up a card at the bottom of the window with the next thread in the list, and `k` with the previous one. Pressed again, the same key goes to that thread and the card stays up with the one after it. The other key turns the card around without moving. `Enter` also goes to the thread on the card. `Escape`, a scroll, a click outside the card, or any other shortcut closes it, and it goes away by itself two seconds after the last of these keys unless the pointer is over it. Back returns to the list with the last thread highlighted. At phone width, the previous and next threads appear just above the action bar when available. A tap on a line goes to its thread, and so do `j` and `k`, at once.

| Key                    | What it does                                                    |
| ---------------------- | --------------------------------------------------------------- |
| `j`, `k`               | In a list, highlights the next or previous row                  |
| `Enter`                | Opens the highlighted thread                                    |
| `j`, `k`               | In a thread, shows the next or previous thread, then goes to it |
| `Enter`, `Escape`      | Goes to the thread on the card, or closes the card              |
| `g` `i`                | Goes to the inbox                                               |
| `g` `d`                | Goes to the Done list                                           |
| `d`                    | Marks the thread done, or leaves a thread that is already done  |
| `u`                    | Unsubscribes from the thread                                    |
| `r`                    | Marks everything on the open thread's page as seen              |
| `o`                    | Opens the thread on GitHub in a new tab                         |
| `y`                    | Copies the open thread's GitHub link                            |
| `p`                    | Opens the thread's Vercel preview in a new tab                  |
| `m`                    | Opens the dialog to merge a pull request (see Merge)            |
| `M`                    | Enables or disables a pull request's auto-merge (see Merge)     |
| `a`, `f`, `i`          | Shows a pull request's Activity, Files, or API                  |
| `z`, `Cmd+Z`, `Ctrl+Z` | Undoes the newest unsent action from this tab                   |
| `?`                    | Shows these shortcuts                                           |

## Development

```bash
npm install
npm run dev   # rebuilds the page and restarts the server on changes
npm run fmt   # formats the code
npm run ci    # typecheck, lint, format check, tests, and build
npm run e2e   # builds the page and runs the browser tests
```

The browser tests need Playwright's own browsers: `npx playwright install chromium webkit`.

`npm run dev` builds the page in development mode, so the page also checks each API response against the server's Zod schemas.
