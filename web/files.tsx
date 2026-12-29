// Pull request Files tab: changed files, line stats, and review-thread jump badges.

import type { Signal } from "@preact/signals"
import { useState } from "preact/hooks"
import { errorText } from "./api.ts"
import { fetchFiles } from "./content.ts"
import { Icon, Status } from "./parts.tsx"
import { fileLabel, fileThreads, type TimelineUnit } from "./timeline.ts"
import type { ChangedFile, PullFiles } from "../src/types.ts"

/** Line diff counts as `+N −M`, omitting a zero side unless both are zero. */
export const Lines = (props: { class: string; additions: number; deletions: number }) => (
  <span class={`lines ${props.class}`}>
    {(props.additions > 0 || !props.deletions) && (
      <span class="lines-added">{`+${props.additions}`}</span>
    )}
    {(props.deletions > 0 || !props.additions) && (
      <span class="lines-removed">{`−${props.deletions}`}</span>
    )}
  </span>
)

/** Number of files shown before the "Show all" button. */
const FILES_FIRST = 30

/** Changed file list with GitHub diff links, review-thread jump badges, and retry on load error. */
export function Files(props: {
  id: number
  url: string
  files: PullFiles | null
  units: TimelineUnit[]
  seenNow: Signal<ReadonlySet<string>>
  onJump: (root: string) => void
}) {
  const [all, setAll] = useState(false)
  // Retry result scoped to the failed `props.files` reference; cleared when thread content reloads.
  const [retried, setRetried] = useState<{
    of: PullFiles | null
    files: PullFiles | null
  }>()
  const loaded = retried?.of === props.files ? retried.files : props.files
  if (!loaded) return <Status text="Loading files…" />
  if ("error" in loaded) {
    const retry = () => {
      const of = props.files
      setRetried({ of, files: null })
      fetchFiles(props.id).then(
        (files) => setRetried({ of, files }),
        (e: unknown) => setRetried({ of, files: { error: errorText(e) } }),
      )
    }
    return <Status error text={`Couldn't load the files: ${loaded.error}`} retry={retry} />
  }
  const files = loaded.list
  if (!files) {
    return (
      <p class="files-none muted">
        {"GitHub gives no list of this pull request's files. "}
        <a href={`${props.url}/files`} target="_blank" rel="noreferrer">
          See them on GitHub ↗
        </a>
      </p>
    )
  }
  if (!files.length) return <Status text="No files changed." />
  const threads = fileThreads(props.units, props.seenNow.value)
  const shown = all ? files : files.slice(0, FILES_FIRST)
  return (
    <div class="file-list">
      {shown.map((f) => {
        const { dir, name } = fileLabel(f)
        const t = threads.get(f.path)
        return (
          <div key={f.path} class="file-row">
            <a class="file-link" href={f.url} target="_blank" rel="noreferrer">
              <FileStatus status={f.status} />
              <code class="file-path truncate">
                <bdi>
                  {dir}
                  <b>{name}</b>
                </bdi>
              </code>
              <Lines class="file-lines" additions={f.additions} deletions={f.deletions} />
            </a>
            {t && (
              <button
                type="button"
                class={t.unseen ? "file-threads row is-unseen" : "file-threads row"}
                title={`Go to the review thread${t.count === 1 ? "" : "s"}`}
                aria-label={`${t.count} review thread${t.count === 1 ? "" : "s"}${t.unseen ? ", new" : ""}`}
                onClick={() => props.onJump(t.target)}
              >
                <Icon name="comment" />
                {t.count}
              </button>
            )}
          </div>
        )
      })}
      {shown.length < files.length && (
        <button type="button" class="files-more muted" onClick={() => setAll(true)}>
          {`Show all ${files.length} files`}
        </button>
      )}
    </div>
  )
}

const STATUS_ICONS = {
  added: { name: "diff-added", color: "open" },
  removed: { name: "diff-removed", color: "closed" },
  modified: { name: "diff-modified", color: "gray" },
  renamed: { name: "diff-renamed", color: "gray" },
} as const

const FileStatus = ({ status }: { status: ChangedFile["status"] }) => (
  <span class="file-status row">
    <Icon {...STATUS_ICONS[status]} title={status} />
  </span>
)
