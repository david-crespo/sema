// The merge menu of an open pull request's state pill, and the dialog that
// confirms a merge: what GitHub says the merge would meet, the merge method,
// and GitHub's error when it refuses. Merging or enabling auto-merge then
// marks the thread done, as Done does.

import { signal } from "@preact/signals"
import type { ComponentChildren } from "preact"
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks"
import { api, checked, errorText, httpError } from "./api.ts"
import { Icon } from "./parts.tsx"
import { threadId } from "./route.ts"
import { commitAction, listed } from "./state.ts"
import { showToast } from "./toast.tsx"
import type {
  MergeInfo,
  MergeMethod,
  MergeState,
  RepoMerge,
  ThreadRow,
} from "../src/types.ts"

/** The threads with a merge or auto-merge request in flight. Merge and
 *  Auto-merge are disabled on a thread while it has one. */
const sendingFor = signal<ReadonlySet<number>>(new Set())

function setSending(id: number, on: boolean) {
  const next = new Set(sendingFor.value)
  if (on) next.add(id)
  else next.delete(id)
  sendingFor.value = next
}

/** Send a merge or auto-merge request for `thread` with `send`, unless one
 *  is in flight for it already, and act on GitHub's answer whether or not
 *  the view that sent it is still open. `send` resolves to the note for the
 *  toast when the thread is now done, as after a merge, or else to null.
 *  Then the thread is marked done, as with Done, and the page goes to the
 *  list if the thread is still the one on screen. When the inbox no longer
 *  lists the thread, as after Done while the request was in flight, only the
 *  note shows. A failure shows in `onError` when that returns true, as the
 *  open merge dialog does, and otherwise in a toast that starts with
 *  "Couldn't `verb`". */
async function sendForMerge(
  thread: ThreadRow,
  verb: string,
  send: () => Promise<string | null>,
  onError?: (text: string) => boolean,
) {
  const { id } = thread
  if (sendingFor.value.has(id)) return
  setSending(id, true)
  let note: string | null
  try {
    note = await send()
  } catch (e) {
    const text = `Couldn't ${verb}: ${errorText(e)}`
    if (!onError?.(text)) showToast(text, { ms: 5000 })
    return
  } finally {
    setSending(id, false)
  }
  if (note === null) return
  if (listed.value.some((r) => r.id === id))
    void commitAction(thread, "done", threadId.value === id, note)
  else showToast(`${note}: ${thread.title}`, { ms: 5000 })
}

/** The status line for each state, and whether Merge is offered in it.
 *  GitHub decides for the states it may still merge in. */
const STATES: Record<MergeState, { text: string; mergeable: boolean }> = {
  clean: { text: "Ready to merge.", mergeable: true },
  unstable: { text: "Some checks are failing or still running.", mergeable: true },
  blocked: { text: "Blocked by a required review or check.", mergeable: true },
  behind: { text: "Behind its base branch.", mergeable: true },
  dirty: { text: "Has conflicts with its base branch.", mergeable: false },
  draft: { text: "Still a draft.", mergeable: false },
  unknown: { text: "GitHub hasn't said yet whether it can merge.", mergeable: true },
  merged: { text: "Already merged.", mergeable: false },
  closed: { text: "Already closed.", mergeable: false },
}

/** Each method's name, as on GitHub's merge button */
const METHODS: Record<MergeMethod, string> = {
  squash: "Squash and merge",
  merge: "Create a merge commit",
  rebase: "Rebase and merge",
}

const NO_METHOD = { text: "The repository allows no merge method.", mergeable: false }

async function fetchInfo(id: number): Promise<MergeInfo> {
  const res = await api.merge.$get(
    { query: { id: String(id) } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  return checked((s) => s.MergeInfo, await res.json())
}

/** The dialog for merging `thread`, open from when it mounts until it calls
 *  `onClose`. It fetches what the merge needs as it opens. Escape and Cancel
 *  close it, except while the merge is being sent. */
function MergeDialog(props: { thread: ThreadRow; onClose: () => void; auto?: () => void }) {
  // Compare with the page as it was when the dialog opened, even if the
  // page underneath it updates while GitHub is answering.
  const thread = useRef(props.thread).current
  const { auto } = props
  const dialog = useRef<HTMLDialogElement>(null)
  const mergeButton = useRef<HTMLButtonElement>(null)
  const [info, setInfo] = useState<MergeInfo | null>(null)
  const [method, setMethod] = useState<MergeMethod | null>(null)
  const sending = sendingFor.value.has(thread.id)
  const [error, setError] = useState("")
  // Whether it is still on the page, which a request it started may outlast
  const mounted = useRef(true)

  useLayoutEffect(() => {
    dialog.current?.showModal()
    // Nothing in it can be chosen until what the merge needs arrives
    dialog.current?.focus()
    if (auto) return
    fetchInfo(thread.id).then(
      (i) => {
        if (!mounted.current) return
        setInfo(i)
        setMethod(i.methods[0] ?? null)
      },
      (e: unknown) =>
        mounted.current && setError(`Couldn't check the pull request: ${errorText(e)}`),
    )
    return () => void (mounted.current = false)
  }, [])

  const changed = !!auto || (!!info && info.headSha !== thread.headSha)
  const ready =
    !sending && (!!auto || (!!info && STATES[info.state].mergeable && method !== null))
  useEffect(() => {
    if (ready && !changed) mergeButton.current?.focus()
  }, [ready, changed])

  /** Close it at once, since the browser's close event comes a moment later,
   *  when another dialog may already be open */
  const close = () => {
    dialog.current?.close()
    props.onClose()
  }
  const merge = async () => {
    if (!info || !method) return
    const json = { thread: thread.id, sha: info.headSha, method }
    await sendForMerge(
      thread,
      "merge",
      async () => {
        setError("")
        const res = await api.merge.$post({ json })
        if (!res.ok) throw await httpError(res)
        checked((s) => s.Merged, await res.json())
        if (mounted.current) close()
        return "Merged"
      },
      (text) => {
        if (!mounted.current) return false
        setError(text)
        return true
      },
    )
  }

  // A repo that allows no merge method can't merge, whatever its state
  const status = info && (info.methods.length ? STATES[info.state] : NO_METHOD)
  return (
    <dialog
      ref={dialog}
      class="dialog merge"
      aria-labelledby="merge-title"
      tabIndex={-1}
      onCancel={(e) => {
        e.preventDefault()
        if (!sending) close()
      }}
      // When the browser closes it anyway, as it may on a second Escape
      onClose={() => dialog.current && props.onClose()}
      onClick={(e) => e.target === e.currentTarget && !sending && close()}
    >
      <div class="dialog-body">
        <h2 id="merge-title">{auto ? "Enable auto-merge" : "Merge pull request"}</h2>
        <p class="merge-ref muted">{`${thread.repo} #${thread.number}`}</p>
        <p class="merge-title">{thread.title}</p>
        {changed && (
          <p class="merge-status is-warning" role="status">
            {thread.headSha
              ? "New commits since you opened this PR."
              : "This page has no commit to compare."}{" "}
            <a class="nowrap" href={`${thread.url}/files`} target="_blank" rel="noreferrer">
              Review changes ↗
            </a>
          </p>
        )}
        {!auto && !info && !error && (
          <p class="merge-status muted">Checking with GitHub…</p>
        )}
        {status && (
          <p class={`merge-status${status === STATES.clean ? " is-clean" : " is-warning"}`}>
            {status.text}
          </p>
        )}
        {info && info.methods.length > 1 && (
          <fieldset class="merge-methods" disabled={sending}>
            <legend class="muted">Merge method</legend>
            {info.methods.map((m) => (
              <label key={m} class="row">
                <input
                  type="radio"
                  name="merge-method"
                  value={m}
                  checked={m === method}
                  onChange={() => setMethod(m)}
                />
                {METHODS[m]}
              </label>
            ))}
          </fieldset>
        )}
        {error && (
          <p class="merge-error" role="alert">
            {error}
          </p>
        )}
        <div class="dialog-actions row">
          <button type="button" class="btn" disabled={sending} onClick={close}>
            Cancel
          </button>
          <button
            ref={mergeButton}
            type="button"
            class="btn btn-primary"
            disabled={!ready}
            onClick={auto ?? (() => void merge())}
          >
            {sending
              ? "Merging…"
              : auto
                ? "Enable auto-merge"
                : METHODS[method ?? "squash"]}
          </button>
        </div>
      </div>
    </dialog>
  )
}

/** An open pull request's state pill as a button for its merge actions,
 *  which are about the pull request where the bar's are about the
 *  notification. It opens a menu under it with Merge, which opens
 *  MergeDialog, and Enable auto-merge, or Disable auto-merge once auto-merge
 *  is enabled. Enabling asks first if the head differs from the page. Merge has the name of the repo's merge
 *  method when it allows only one, and Enable auto-merge is left out when
 *  the repo doesn't allow auto-merge. While auto-merge is enabled, a hairline
 *  and a lightning bolt sit between the word and the caret. After a merge or
 *  enabling auto-merge, the thread is marked done, as with Done. `autoMerge`
 *  is from the stored timeline, so after Disable the pill shows the state the
 *  server answered until the timeline changes. Each item has its shortcut key
 *  in `data-key`, and the key clicks it whether or not the menu is open.
 *  ArrowDown, ArrowUp, Home, and End move between the items (see
 *  web/keys.tsx). */
export function MergeMenu(props: {
  thread: ThreadRow
  autoMerge: boolean
  repo: RepoMerge | null
  children: ComponentChildren
}) {
  const { thread, autoMerge, repo } = props
  const [merging, setMerging] = useState(false)
  const [confirmSha, setConfirmSha] = useState<string | null>(null)
  const sending = sendingFor.value.has(thread.id)
  // Whether it can still ask to confirm a head that differs, which it can't
  // once the page has moved on
  const mounted = useRef(true)
  useLayoutEffect(() => () => void (mounted.current = false), [])
  // Disabled on this visit, until new activity comes with a newer timeline,
  // where someone else may have enabled it again
  const [disabledHere, setDisabledHere] = useState(false)
  useEffect(() => setDisabledHere(false), [autoMerge, thread.arrived])
  const enabled = autoMerge && !disabledHere
  const setAutoMerge = (enable: boolean, sha = thread.headSha) =>
    sendForMerge(thread, `${enable ? "enable" : "disable"} auto-merge`, async () => {
      const json = { thread: thread.id, enable, sha: enable ? sha : null }
      const res = await api["auto-merge"].$post({ json })
      if (!res.ok) throw await httpError(res)
      const result = checked((s) => s.AutoMerge, await res.json())
      if ("changed" in result) {
        if (!mounted.current)
          throw new Error(
            `${thread.repo} #${thread.number} ${thread.headSha ? "has new commits" : "has no commit to compare"}`,
          )
        setConfirmSha(result.changed)
        return null
      }
      const { method } = result
      if (method) return `Auto-merge enabled (${method})`
      setDisabledHere(true)
      showToast("Auto-merge disabled", { ms: 3000 })
      return null
    })
  const menu = useRef<HTMLDivElement>(null)
  const choose = (run: () => void) => () => {
    if (menu.current?.matches(":popover-open")) menu.current.hidePopover()
    run()
  }
  // Opened from the keyboard, the menu has its first item focused
  const toggled = (state: string) => {
    const pill = menu.current?.previousElementSibling
    if (state === "open" && pill?.matches(":focus-visible"))
      menu.current?.querySelector<HTMLElement>("[role=menuitem]:enabled")?.focus()
  }
  const only = repo?.methods.length === 1 ? repo.methods[0]! : null
  const id = `merge-menu-${thread.id}`
  return (
    <>
      <button
        type="button"
        class="state-pill pill-open pill-menu row"
        popovertarget={id}
        aria-haspopup="menu"
        // The bolt is the only sign of auto-merge on screen, so it is in words too
        aria-label={enabled ? "Open, auto-merge enabled" : undefined}
        title={enabled ? "Open, auto-merge enabled" : "Merge or auto-merge"}
      >
        {props.children}
        {enabled && (
          <span class="pill-auto row">
            <Icon name="zap" />
          </span>
        )}
        <Icon name="chevron-down" />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        class="merge-menu"
        role="menu"
        aria-label="Merge"
        onToggle={(e) => toggled(e.newState)}
      >
        <button
          type="button"
          role="menuitem"
          data-key="m"
          aria-keyshortcuts="m"
          disabled={sending}
          onClick={choose(() => setMerging(true))}
        >
          <Icon name="git-merge" />
          <span>{only ? `${METHODS[only]}…` : "Merge…"}</span>
          <kbd aria-hidden="true">m</kbd>
        </button>
        {(enabled || repo?.autoMergeAllowed !== false) && (
          <button
            type="button"
            role="menuitem"
            data-key="M"
            aria-keyshortcuts="Shift+M"
            disabled={sending}
            onClick={choose(() => void setAutoMerge(!enabled))}
          >
            <Icon name="zap" />
            <span>{enabled ? "Disable auto-merge" : "Enable auto-merge"}</span>
            <kbd aria-hidden="true">M</kbd>
          </button>
        )}
      </div>
      {merging && <MergeDialog thread={thread} onClose={() => setMerging(false)} />}
      {confirmSha && (
        <MergeDialog
          thread={thread}
          auto={() => {
            setConfirmSha(null)
            void setAutoMerge(true, confirmSha)
          }}
          onClose={() => setConfirmSha(null)}
        />
      )}
    </>
  )
}
