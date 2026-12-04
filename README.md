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
   - `SEMA_NOTIFICATIONS_TOKEN`: a classic personal access token whose only scope is `notifications`. GitHub's notification endpoints accept only classic tokens. It is required in `live` mode. `sema` uses it to list notifications, to mark threads done or unsubscribe from them, and to read the repositories of owners with no `SEMA_READ_TOKEN_<OWNER>`, which works only for public ones.
   - `SEMA_READ_TOKEN_<OWNER>`: an optional fine-grained, read-only token for one owner's repositories, including private ones, with Actions, Issues, Pull requests, and Metadata set to read. `<OWNER>` is the owner's login in uppercase with each hyphen replaced by an underscore, so the token for `acme-corp` is `SEMA_READ_TOKEN_ACME_CORP`.
   - `SEMA_GITHUB_TOKEN`: an optional token for development in `simulate` mode, used for every request when `SEMA_NOTIFICATIONS_TOKEN` is unset. When both are unset in `simulate` mode, `sema` uses `gh auth token`.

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

During a sync, `sema` checks each new notification against four rules, in this order, and marks the thread done when one matches:

- merged: you merged or closed the pull request or issue, and nobody reopened it or acted on it at or after the close. A merge by auto-merge isn't yours, though GitHub records it under the name of whoever enabled auto-merge. It doesn't count as your own activity for this rule, the own rule, or a filter's `itemActors`, so the thread comes to the inbox when the pull request merges.
- unsubscribed: you unsubscribed from the thread, the notification's reason is `subscribed` or `state_change`, and nothing new mentions you.
- own: you acted since the previous notification, and nobody else did anything that the thread page shows. Events by others that it doesn't show, such as adding the thread to a project, don't count. On a pull request, nobody else has pushed to it since then. A commit counts as yours when its git author name is your GitHub profile name.
- filter: a rule in `filters.json` matches (see below).

The merged, unsubscribed, and own rules never mark a thread done when the notification newly mentions you, mentions your team, requests your review, assigns you, or is about a failed workflow run of yours. A filter rule has this exception only when its `skipIfAddressed` is `true`. The unsubscribed, own, and filter rules act only when the thread has no earlier notification since it was last marked done. A thread that a rule marked done comes back with its next notification that no rule marks done. It then shows everything since you last marked it done yourself. When a rule marks a thread done and GitHub refuses the request, or a throttle or a pending action of yours delays it, `sema` sends it again at the next sync if no new notification for the thread has arrived.

Some notifications have nothing new on the thread page. Either nothing it shows changed, as when someone links a pull request or adds the thread to a project, or only something it already had changed: someone resolved a review thread, or edited a comment, review, review comment, or the opening post. Such a notification leaves the thread as it was. The thread stays in or out of the inbox, its row's blue dot stays on or off, and no rule judges the notification. GitHub's timeline can lag the notification, so when nothing changed at all, `sema` looks again at a later sync, at least 30 seconds later. A comment that shows up by then counts as new activity. A notification also counts as new activity when it newly mentions or otherwise addresses you, or when `sema` doesn't have the thread as it was at the previous notification.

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

A keep rule stops only the filters, never the merged, unsubscribed, or own rule. A rule with `itemActors`, `body`, `excludeBody`, or `skipIfAddressed` uses the thread's timeline, so it never matches a Discussion. A rule with `files` matches only pull requests. When `sema` can't get a pull request's changed files, a keep rule with `files` keeps the thread. An ordinary rule with `files` doesn't match.

`sema` reloads `filters.json` at the next sync after it changes and checks the threads already in the inbox against the new rules too. While the file can't be read or parsed, no filter acts. The inbox shows the error.

## Writes to GitHub

In `live` mode, `sema` sends only two kinds of write request, both to `api.github.com`: marking a notification thread done and setting its subscription to ignored for Unsubscribe. GitHub keeps notifications as threads of its own. A thread in `sema` is about one issue, pull request, or release, or one notification of any other kind, and can have more than one of GitHub's threads. Done marks each of them done. Unsubscribe sets each subscription to ignored and marks each done. Neither sends a request that GitHub has already accepted since the notification's latest activity. When GitHub accepts some requests and refuses one, the thread stays in the inbox with the error. Choosing Done or Unsubscribe again sends only the rest. At startup in `live` mode, it checks the scopes GitHub returns for `SEMA_NOTIFICATIONS_TOKEN` and exits unless the only one is `notifications`, so the process never has a token that can write to a repository. Read tokens are used only for `GET` requests.

After you choose Done or Unsubscribe, the page shows Undo for about four seconds. Then `sema` sends the action to GitHub in `live` mode, or records it in `simulate` mode, unless the thread has newer activity or its repository is in `skipRepos`.

## Done

The Done tab, at `/done`, lists the threads that aren't in the inbox, the most recently marked done first. Each row has a badge with who marked the thread done and why, such as `You · unsubscribed` or `Filter "omicron: internals" · title has "wicket"`. The row's time is when the thread was marked done. A done thread's page has "Done", who and why, and that time in a box under its title. A thread that comes back leaves the list until it is marked done again.

## Files

A pull request's page has two tabs under its description: Activity and Files, at `/thread/<id>/files`. Files lists the changed files in GitHub's order, each with whether it was added, removed, modified, or renamed and its lines added and removed. A file links to its place in the pull request's diff on GitHub. A file with review threads has a badge with their count, blue while one has a comment you haven't seen, that goes to the first of them under Activity. The page has no diffs.

`sema` fetches a pull request's file list once for each head commit and keeps it, and the `files` filter rule uses the same list. GitHub gives no list for a pull request that changes 3,000 files or more, and the tab then links to the files on GitHub.

## Failed CI

When a workflow run you started fails, GitHub sends a separate notification for that failure, of the kind `CheckSuite`. Its title has the workflow and the branch, such as "CI workflow run failed for fix branch". At each new one, `sema` lists the repository's 100 most recent completed runs, once per sync, and stores them. It finds the notification's run: the failed run of that workflow on that branch that ended nearest before the notification, within five minutes. When it finds no run, it looks again at the next sync. After three syncs list the runs without finding a match, the notification is a thread of its own.

When the run is for a pull request, the notification goes in the pull request's thread, which `sema` starts if it has none. The pull request is the one GitHub lists for the run, or else one that `sema` has seen with the run's head commit. Otherwise, the failures of a workflow on a branch, such as CI on main, are one thread. Its title has the workflow, the branch, and the newest failed run's commit. Its row and page link to that run. A notification that is already in a pull request's thread stays there at its later updates, even when `sema` finds no run.

A pull request whose newest completed run of a workflow failed has a red ✕ beside its number in the list. Its page has a line under the title with each workflow that failed, linking to the run on GitHub. While such a pull request is in the inbox, `sema` lists its repository's runs at each sync, so the ✕ goes away once a re-run or a newer run passes.

A failed run brings a done thread back. Since it counts as addressing you, the own and unsubscribed rules never mark it done. Filters judge it like any other notification. Done marks a thread's failed-run notifications done with the rest. Unsubscribe applies to the pull request's own notifications, so a thread with only failed-run notifications doesn't offer it.

## Keyboard

In a thread, `d`, `u`, and `o` act on that thread. In the inbox, they act on the highlighted thread. In the Done list, `o` does.

In a thread, `j` brings up a card at the bottom of the window with the next thread in the list, and `k` with the previous one. Pressed again, the same key goes to that thread and the card stays up with the one after it. The other key turns the card around without moving. `Enter` also goes to the thread on the card. `Escape`, a scroll, a click outside the card, or any other shortcut closes it, and it goes away by itself two seconds after the last of these keys unless the pointer is over it. Back returns to the list with the last thread highlighted. At phone width, two lines at the end of the page, just above the action bar, have the previous and next threads. A tap on a line goes to its thread, and so do `j` and `k`, at once.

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
| `o`                    | Opens the thread on GitHub in a new tab                         |
| `y`                    | Copies the open thread's GitHub link                            |
| `p`                    | Opens the thread's Vercel preview in a new tab                  |
| `a`, `f`               | Shows a pull request's Activity or Files                        |
| `z`, `Cmd+Z`, `Ctrl+Z` | Undoes the last action while Undo is showing                    |
| `?`                    | Shows these shortcuts                                           |

## Development

```bash
npm install
npm run dev   # rebuilds the page and restarts the server on changes
npm run fmt   # formats the code
npm run ci    # typecheck, lint, format check, tests, and build
npm run e2e   # builds the page and runs the browser tests
```

`npm run dev` builds the page in development mode, so the page also checks each API response against the server's Zod schemas.
