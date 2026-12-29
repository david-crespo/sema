// Pull request API tab showing Nexus TypeScript client diffs.
// Prefetched on page open so the tab badge has a line count immediately.

import { useEffect, useState } from "preact/hooks"
import { match, P } from "ts-pattern"
import { api, checked, errorText, httpError } from "./api.ts"
import { threadVersion } from "./content.ts"
import { CopyButton } from "./copy.tsx"
import { Lines } from "./files.tsx"
import { Status } from "./parts.tsx"
import { hunkLines } from "./timeline.ts"
import type { ApiDiff, ThreadContent } from "../src/types.ts"

async function fetchApiDiff(id: number) {
  const res = await api["api-diff"].$get(
    { query: { id: `${id}` } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  const diff: ApiDiff | null = checked((s) => s.ApiDiff.nullable(), await res.json())
  return diff
}

export type LoadedApiDiff = { diff: ApiDiff } | { error: string } | "loading"

/** Load the PR's API diff, refetching when thread content changes while keeping the previous diff visible. */
export function useApiDiff(data: ThreadContent | null) {
  const [loaded, setLoaded] = useState<LoadedApiDiff | null>("loading")
  const [attempt, setAttempt] = useState(0)
  const outlook = data?.pull?.apiDiff ?? null
  useEffect(() => {
    if (!data || !outlook) return
    let live = true
    fetchApiDiff(data.id).then(
      (diff) => live && setLoaded(diff && { diff }),
      (e: unknown) => live && setLoaded({ error: errorText(e) }),
    )
    return () => {
      live = false
    }
  }, [data && threadVersion(data), attempt])
  const retry = () => {
    setLoaded("loading")
    setAttempt((n) => n + 1)
  }
  return {
    apiDiff: data && !outlook ? null : loaded,
    expected: outlook === "expected",
    retry,
  }
}

const count = ({ hunks }: ApiDiff, sign: "+" | "-") =>
  hunks.flatMap((h) => h.lines).filter((l) => l.startsWith(sign)).length

/** Total added and removed lines in a loaded diff, or null if unavailable. */
export const changedLines = (loaded: LoadedApiDiff | null) =>
  loaded && loaded !== "loading" && "diff" in loaded
    ? count(loaded.diff, "+") + count(loaded.diff, "-")
    : null

export function ApiDiffPanel(props: { apiDiff: LoadedApiDiff; retry: () => void }) {
  return match(props.apiDiff)
    .with("loading", () => <Status text="Comparing the API clients…" />)
    .with({ error: P.string }, ({ error }) => (
      <Status error text={`Couldn't make the API diff: ${error}`} retry={props.retry} />
    ))
    .with({ diff: { hunks: [] } }, ({ diff: { from, to } }) => (
      <Status
        text={`No changes to the API client ${from === to ? `in ${to}` : `from ${from} to ${to}`}.`}
      />
    ))
    .with({ diff: P.any }, ({ diff }) => <Diff diff={diff} />)
    .exhaustive()
}

/** Format the diff as a fenced Markdown code block for pasting into GitHub comments. */
function markdown({ hunks }: ApiDiff) {
  const text = hunks
    .flatMap(({ within, lines }, i) => [
      ...(within || i > 0 ? [`@@ ${within ?? "..."} @@`] : []),
      ...lines,
    ])
    .join("\n")
  // Use a fence longer than any backtick run in the diff.
  const runs = text.match(/`{3,}/g) ?? []
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)))
  return `${fence}diff\n${text}\n${fence}\n`
}

function Diff({ diff }: { diff: ApiDiff }) {
  const { from, to, hunks } = diff
  return (
    <div class="api-diff">
      <div class="api-diff-head row muted">
        {from === to ? `${to} edited in place` : `${from} → ${to}`}
        <Lines
          class="api-diff-size"
          additions={count(diff, "+")}
          deletions={count(diff, "-")}
        />
        <CopyButton label="diff" copiedLabel="Diff copied" text={() => markdown(diff)} />
      </div>
      {hunks.map((h, i) => (
        <div key={i} class="api-diff-hunk">
          {h.within && <div class="api-diff-within muted">{h.within}</div>}
          <pre class="diff-hunk is-wrapped">
            {hunkLines(h.lines.join("\n")).map((l) => (
              <span class={l.cls} style={{ "--hang": `${hang(l.text)}ch` }}>
                {l.text}
              </span>
            ))}
          </pre>
        </div>
      ))}
    </div>
  )
}

/** Hanging-indent width in characters for wrapped diff lines, aligned to code or comment text. */
const hang = (line: string) => /^. *(?:\/\*\* |\* )?/.exec(line)![0].length
