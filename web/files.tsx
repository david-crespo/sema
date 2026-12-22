// A pull request's Files tab: its changed files, each with its status, its
// lines added and removed, and a badge for its review threads.

import type { Signal } from "@preact/signals"
import { useState } from "preact/hooks"
import { errorText } from "./api.ts"
import { fetchFiles } from "./content.ts"
import { Icon, Status } from "./parts.tsx"
import { fileLabel, fileThreads, type TimelineUnit } from "./timeline.ts"
import type { ChangedFile, PullFiles } from "../src/types.ts"

/** Lines added and removed, as `+12 −3`, without a side that is 0 unless both are */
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

/** How many files the Files tab lists before "Show all" */
const FILES_FIRST = 30

/** A pull request's changed files, each a link to it in the diff on GitHub,
 *  with a badge for its review threads that goes to the first unseen one, or the first when all are seen. Files
 *  that failed to load have a retry, which fetches them again. */
export function Files(props: {
  id: number
  url: string
  files: PullFiles | null
  units: TimelineUnit[]
  seenNow: Signal<ReadonlySet<string>>
  onJump: (root: string) => void
}) {
  const [all, setAll] = useState(false)
  /** A retry after `props.files` failed to load: the `props.files` it was
   *  for, and its result, null while it loads. It no longer applies once the
   *  page has fetched the content again. */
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

/** A square that says whether a file was added, removed, modified, or renamed */
const FileStatus = ({ status }: { status: ChangedFile["status"] }) => (
  <span class="file-status row">
    <Icon {...STATUS_ICONS[status]} title={status} />
  </span>
)
