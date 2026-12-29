# Rules and filters

At each sync, `sema` checks threads in the inbox against four rules, in this order, and marks a thread done when one matches. The Done tab shows which one it was.

1. **Merged:** you merged or closed the pull request or issue, and nobody has reopened it or acted on it since. A merge by auto-merge doesn't count as yours.
2. **Unsubscribed:** you unsubscribed, and nothing new mentions you.
3. **Own:** the only new activity is yours.
4. **Filter:** a rule in `filters.json` matches.

Your force-pushes count as your activity, including every commit on the branch when you pushed. So do the commits you opened a pull request with, meaning those dated no later than the pull request itself. For any other push, the timeline doesn't show who pushed, and a commit's Git author name isn't proof. `sema` treats those pushes as someone else's activity even when the author name matches yours. Neither Own nor an `itemActors` filter will clear that notification, so you may see notifications for your own regular pushes.

The first three never mark a thread done when the notification newly mentions you or your team, requests your review, assigns you, or is about a failed run of yours. The exception is a run that failed before you merged or closed the pull request. Filters ignore all of this unless the rule has `skipIfAddressed`.

Once a thread is in the inbox and another notification arrives for it, only Merged can still mark it done. The other three won't, because that would also clear the earlier notification, which you may not have seen.

A thread that a rule marked done comes back with the next notification that no rule matches. It then shows everything since you last marked it done yourself, including what the rule cleared.

## Filters

`filters.json` is in `~/.local/state/sema` by default. `sema` reloads it when it changes and also checks the threads already in the inbox against it. If the file is invalid, no filter runs, and the inbox shows the error.

To try out a filter, run `sema` in `simulate` mode and look at the Done tab.

With these two rules, an Omicron thread with "support bundle" in its title is marked done, unless it addresses you or is a pull request that changes the Nexus API schema:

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

### Fields

Each rule needs a unique `id`, a `name` to show in the Done tab, and at least one of `repo`, `authors`, `title`, `body`, `itemActors`, or `files`. A rule matches when all of its fields match.

Every field below takes a list, except `skipIfAddressed` and `keep`. `repo` can also be a single string. Unless noted, a field matches when any item in its list does. Terms match whole words. Terms, logins, and repository names match regardless of case.

| Field             | What it matches                                                                                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repo`            | The repository, as `owner/repo`                                                                                                                                  |
| `authors`         | The login of whoever opened the thread                                                                                                                           |
| `title`           | A term in the title                                                                                                                                              |
| `body`            | A term in the title, in the opening description until you first mark the thread done, or in anything new, such as a comment or the file path of a review comment |
| `itemActors`      | Everything new since the previous notification, other than your own activity, is by these logins                                                                 |
| `files`           | A pull request that changes a path matching one of these patterns, where `*` matches within a directory and `**` across directories                              |
| `excludeTitle`    | Doesn't match when `title` would with the same list                                                                                                              |
| `excludeBody`     | Doesn't match when `body` would with the same list                                                                                                               |
| `excludeFiles`    | Doesn't match when `files` would with the same list                                                                                                              |
| `skipIfAddressed` | With `true`, doesn't match a notification that addresses you (see below)                                                                                         |
| `keep`            | With `true`, no filter marks the thread done when this rule matches. The other three rules still can.                                                            |

`skipIfAddressed` covers mentions, review requests, assignments, and failed runs of yours. It also covers threads you opened or commented on, unless everything new is a push. A keep rule can't have it.

A renamed file matches `files` at its old or new path. `excludeFiles` has no effect on anything but pull requests, so a rule with `title` and `excludeFiles` still matches issues.

Rules with `body`, `excludeBody`, `itemActors`, or `skipIfAddressed` never match a Discussion, because `sema` doesn't fetch the activity on Discussions. When `sema` fails to get something a rule needs from GitHub, the thread stays in the inbox.
