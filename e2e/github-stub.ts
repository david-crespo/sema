// Preloaded into src/main.ts by startup.e2e.ts to stub GitHub API calls without
// touching the network. Logs each request path and any timer longer than one minute.

// Start with a permissive mask even if the test runner has a private one.
process.umask(0o022)

const updated = (minutesAgo: number) =>
  new Date(Date.now() - minutesAgo * 60_000).toISOString().replace(/\.\d+Z$/, "Z")

const notification = (id: string, repo: string, title: string) => ({
  id,
  reason: "subscribed",
  updated_at: updated(Number(id)),
  repository: { full_name: repo, private: false },
  subject: {
    title,
    type: "PullRequest",
    url: `https://api.github.com/repos/${repo}/pulls/${id}`,
    latest_comment_url: null,
  },
})

const answers: [path: RegExp, body: unknown][] = [
  [/^\/user$/, { login: "me", name: "Me Myself" }],
  [
    /^\/notifications$/,
    [
      notification("1", "acme/widgets", "Fix the widget"),
      notification("2", "acme/widgets", "Bump the widget"),
      notification("3", "acme/secret", "Skip the widget"),
    ],
  ],
  [/^\/repos\/acme\/widgets$/, { allow_squash_merge: true }],
  [
    /^\/repos\/acme\/widgets\/pulls\/\d+$/,
    {
      state: "open",
      user: { login: "alice" },
      head: { sha: "abc", ref: "fix", repo: { full_name: "acme/widgets" } },
    },
  ],
  [/^\/repos\/acme\/widgets\/activity$/, []],
  [/^\/repos\/acme\/widgets\/(issues|pulls)\/\d+\/(timeline|comments|files)$/, []],
]

globalThis.fetch = async (input, init) => {
  const { origin, pathname } = new URL(input instanceof Request ? input.url : input)
  const method = init?.method ?? "GET"
  console.log(`github ${method} ${pathname}`)
  // GraphQL review-thread query is the only read sent via POST.
  if (pathname === "/graphql")
    return Response.json({ errors: [{ message: "not stubbed" }] })
  const answer = answers.find(([path]) => path.test(pathname))
  if (origin !== "https://api.github.com" || method !== "GET" || !answer)
    throw new Error(`The stub has no answer for ${method} ${origin}${pathname}`)
  return Response.json(answer[1])
}

const startTimer = globalThis.setTimeout
globalThis.setTimeout = ((f: () => void, ms = 0) => {
  if (ms > 60_000) console.log(`timer ${Math.round(ms / 1000)}s`)
  return startTimer(f, ms)
}) as typeof setTimeout
