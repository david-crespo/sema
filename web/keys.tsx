// Keyboard shortcuts for the list and thread views, and the dialog that
// lists them. One table has each key, its label, and what it does.

import { leave } from "./list.tsx"
import { current, listed, openThread, successor, threadId, undo } from "./state.ts"
import { toast } from "./toast.tsx"
import type { UserAct } from "../src/types.ts"

/** The highlighted row */
const target = () => listed.value.find((r) => r.id === current.value)

/** The open thread's action bar control for a key, if the bar has it */
const control = (key: string) =>
  document.querySelector<HTMLElement>(`.thread-actions [data-key="${key}"]`)

/** Move the highlight `by` rows, to the first or last row when there is none */
function move(by: 1 | -1) {
  const ids = listed.value.map((r) => r.id)
  const i = current.value === null ? -1 : ids.indexOf(current.value)
  const id =
    i < 0 ? ids.at(by > 0 ? 0 : -1) : ids[Math.max(0, Math.min(ids.length - 1, i + by))]
  if (!id) return
  current.value = id
  document
    .querySelector(`.row-wrap[data-thread="${CSS.escape(id)}"]`)
    ?.scrollIntoView({ block: "nearest" })
}

/** Act on the open thread through its action bar, or on the highlighted row,
 *  moving the highlight to the row that takes its place */
function act(kind: UserAct) {
  if (threadId.value !== null) return control(kind === "done" ? "d" : "u")?.click()
  const row = target()
  if (!row || (kind === "unsubscribe" && row.kind === "Release")) return
  const ids = listed.value.map((r) => r.id)
  current.value = successor(
    ids,
    ids.filter((id) => id !== row.id),
    row.id,
  )
  void leave(row, kind)
}

/** The shortcuts. `only` is the one view a key works in, when it isn't both. */
const KEYS: { key: string; label: string; only?: "list" | "thread"; run: () => void }[] = [
  { key: "j", label: "Next row", only: "list", run: () => move(1) },
  { key: "k", label: "Previous row", only: "list", run: () => move(-1) },
  {
    key: "Enter",
    label: "Open thread",
    only: "list",
    run: () => {
      if (current.value !== null) openThread(current.value)
    },
  },
  { key: "d", label: "Mark done", run: () => act("done") },
  { key: "u", label: "Unsubscribe", run: () => act("unsubscribe") },
  {
    key: "o",
    label: "Open on GitHub",
    run: () => {
      const url =
        threadId.value === null ? target()?.url : control("o")?.getAttribute("href")
      if (url) open(url, "_blank", "noreferrer")
    },
  },
  {
    key: "y",
    label: "Copy GitHub link",
    only: "thread",
    run: () => control("y")?.click(),
  },
  {
    key: "z",
    label: "Undo",
    run: () => {
      if (toast.value?.batch) void undo()
    },
  },
  {
    key: "?",
    label: "Show shortcuts",
    run: () => {
      const help = document.querySelector("dialog")
      if (help?.open) help.close()
      else help?.showModal()
    },
  },
]

export function onKey(e: KeyboardEvent) {
  const t = e.target
  const editing =
    t instanceof HTMLElement &&
    (t.isContentEditable || t.matches("input, textarea, select"))
  if (editing || e.isComposing) return
  // A key pressed in a thread leaves its row highlighted when the list is back
  if (threadId.value !== null) current.value = threadId.value
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (document.querySelector("dialog")?.open && e.key !== "?") return
  const here = threadId.value === null ? "list" : "thread"
  const k = KEYS.find((k) => k.key === e.key && (k.only ?? here) === here)
  if (!k || (e.repeat && !"jk".includes(k.key))) return
  e.preventDefault()
  k.run()
}

/** The shortcuts for the view on screen, opened with `?` */
export function KeyHelp() {
  const here = threadId.value === null ? "list" : "thread"
  return (
    <dialog
      class="keys"
      aria-labelledby="keys-title"
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div class="keys-body">
        <h2 id="keys-title">Keyboard</h2>
        <dl>
          {KEYS.filter((k) => (k.only ?? here) === here).map((k) => (
            <div key={k.key}>
              <dt>
                <kbd>{k.key}</kbd>
              </dt>
              <dd>{k.label}</dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  )
}
