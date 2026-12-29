# sema

> [σῆμα](https://www.perseus.tufts.edu/hopper/text?doc=Perseus:text:1999.04.0057:entry=sh=ma): **1.** Sign, mark, token. **2.** Sign from heaven, omen, portent. **3.** Sign to do or begin something. **4.** Sign by which a grave is known.

`sema` is an inbox for GitHub notifications that combines features of email and the native [notification UI](https://github.com/notifications) in one package that's way better than either one. It's a Node app I run in an [Oxide](https://oxide.computer/) VM and serve with [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) to my laptop and phone. It's fast as hell, has keyboard shortcuts for everything I want to do, and supports sophisticated content-aware deterministic filtering.

Like [ah](https://github.com/david-crespo/ah) and [jjack](https://github.com/david-crespo/jjack), this is personal software that is shared more as a reference than as something anyone should use directly off the shelf. Also like those, this was entirely vibe-coded with a variety of frontier models. I use this tool every day, but I have not read any of the code and do not plan to.

In addition to being immediately useful, I also see this project as helping me understand my own desiderata for any future git forge. I think one-size-fits-all UI is going away. As long as there is a well-designed API and maybe a reference UI and building blocks to draw from, there's no reason for people doing completely different kinds of work to use the same UI. In building this, I relied quite a bit on my expertise as a UI developer, but I can imagine all kinds of ways for a forge to make it easier, from providing better APIs and UI components to more advanced forms of extensibility like plugins.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/inbox-dark.png">
  <img width="49%" alt="The sema inbox: a list of pull requests and issues, each with a line that says what is new" src="docs/images/inbox-light.png">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/thread-dark.png">
  <img width="49%" alt="The page for a pull request: its description, then a new approval and review comment, with older comments collapsed" src="docs/images/thread-light.png">
</picture>

## Why?

I've been using Gmail as my GitHub inbox for something like 12 years. I like how it keeps track of what events in a thread I've seen and only shows me the new ones. I also like being able to filter out notifications from my primary inbox based on their contents, though in email you mostly have to go on the title, which isn't much. (GitHub has [custom filters](https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters) but they are limited to the point of being useless.)

I have four big frustrations with email after trying to keep an eye on the firehose of events from [omicron](https://github.com/oxidecomputer/omicron):

- **Unsubscribe takes multiple clicks and opens a pointless GitHub tab:** there are plenty of issues and PRs I'm glad to see once, but I don't want any more notifications for them. I need to be able to unsubscribe in a single keypress or click from both the list and detail view.
- **Can only filter on message contents:** the strongest signal of whether a PR in a big repo is relevant to me is the list of files changed, and it's pretty hard to filter on this in email. Only the initial email for the PR opening contains a file list.
- **Working in both Gmail and GitHub is even slower than GitHub alone:** anything I see in my email that I want to dig further into requires me to open that item on GitHub. That page could well take a full 3 seconds to load, and longer to figure out where I am and what I'm doing. Doing _anything_ on GitHub is slow. A custom app can be very fast.
- **Hard to use LLMs for filtering:** I mention this because it was a big reason I started building sema in the first place, but once I did, I was surprised to find I don't actually need LLMs for filtering if I have good enough traditional filtering based on structured data about issues and PRs. That said, I do expect to add AI features eventually, whether it's filtering or cooler stuff like extracting relevant info about a PR and presenting it in a fancy way.

My first attempt at building this was more of a local client for GitHub's notifications API with LLM filtering, but I quickly saw that it could not replace email for me unless I added viewed state alongside GitHub's concept of marking as done. I only made real progress once I started thinking of it as a persistent server app with its own state rather than a GitHub client with a data cache. Concretely, I had to get the Tailscale/Node/Sqlite stack working on a VM first rather than last so I could really picture myself relying on it.

## What it does

### Inbox

Each row in the inbox summarizes what's new on an issue or PR. GitHub's notifications only say that something was updated, so sema fetches the full timeline and compares it with the stored copy to figure out what's actually new. A row has an unread dot until you've seen everything new in the thread. Updates like comment edits or label changes don't count as new activity unless they newly mention you.

Clicking a row opens sema's own page for the issue or PR. It has the description and activity you'd see on GitHub, but it loads immediately because it comes from sema's stored copy. Like Gmail, sema tracks what you've seen as you read and collapses it on later visits, so anything new is easy to spot when a thread comes back.

From either the list or the detail page, you can press `d` to mark an item done or `u` to unsubscribe. On mobile, you can swipe left and right on list items. Press `?` for the full list of shortcuts. The Done tab lists everything that was cleared and why.

### Filters

You can write rules in `filters.json` that mark threads done automatically based on repo, title, author, text, or changed files. One of my omicron rules marks a PR done if it changes `sled-hardware/**` or any of about 50 other paths I don't work on. I like to review API changes, so another rule keeps PRs in my inbox if they change the public API, even when another filter would mark them done.

There are also three built-in rules. Issues and PRs you merged or closed yourself get marked done. So do threads you've unsubscribed from, unless something new mentions you, and notifications that are only about something you did, like posting a comment. See [docs/rules.md](docs/rules.md) for details.

### Pull requests

You can merge a PR or turn on auto-merge from sema, but currently you have to go to GitHub to comment or review. There's a tab that lists changed files, but there is no built-in diff viewer yet. (I'm thinking about how to integrate [skepsis](https://github.com/oxidecomputer/skepsis).) CI status is also shown.

One feature is pretty specific to my job: I review a lot of API changes in omicron, and a diff of the generated TypeScript client is more readable than a diff of the JSON schema. When an omicron PR changes the API schema, sema shows the diff of the TS client in a dedicated tab.

## Setup

Requires Node.js 24.8 or later and an authenticated [GitHub CLI](https://cli.github.com) (`gh`).

By default, sema runs in `simulate` mode using your `gh` token. It shows your real notifications, and you can mark them done and try out filters, but it doesn't change anything on GitHub.

```bash
git clone https://github.com/david-crespo/sema.git
cd sema
npm install
npm run build
npm start
```

Then open <http://127.0.0.1:7440>.

To use it for real, create a dedicated notifications token and switch to `live` mode. To see activity in private repos or merge pull requests from sema, you also need a fine-grained token for each repo owner. See [docs/setup.md](docs/setup.md) for details. [deploy/README.md](deploy/README.md) covers my VM setup.

The server is a Node app with a SQLite database, and the frontend is Preact. See [AGENTS.md](AGENTS.md) for commands, architecture notes, and codebase terminology.

## Security

**Don't put this app on the public internet!** There's no login. Anyone who can connect can read your inbox, including private threads, and do anything you can do in sema.

The server listens only on `127.0.0.1`, so run it on a machine where you trust everyone who can run code. If you use Tailscale Serve, [check who can reach the HTTPS port](deploy/README.md#check-access-before-enabling-serve) first and limit access to the devices you use for sema.

Browsers can't embed sema pages in frames. Sema answers requests other than `GET` and `HEAD` with `403` unless they have [`Sec-Fetch-Site: same-origin`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site). Browsers send that header on loopback and HTTPS, so make sure any proxy preserves it. Non-browser clients can set the header themselves, so you still need to restrict network access.

There isn't much the app itself can do on GitHub. In `simulate` mode, it only reads. In `live` mode, it can mark notifications done, unsubscribe, merge PRs, and turn auto-merge on or off. Every write is checked against [a list of what's allowed](src/github.ts) right before it's sent. `live` mode refuses to start if the notifications token has any scopes other than `notifications`. A token that can merge can also push commits to every repo it covers, so limit it to the repos you need.
