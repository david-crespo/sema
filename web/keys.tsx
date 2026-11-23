// Keyboard shortcuts for the list and thread views, and the dialog that
// lists them. One table has each key, its label, and what it does.

import { leave } from "./list.tsx"
import { current, listed, openThread, successor, threadId, undo } from "./state.ts"
import { toast } from "./toast.tsx"
import type { UserAct } from "../src/types.ts"

/** The highlighted row */
const target = () => listed.value.find((r) => r.id === current.value)

/** Press a control of the open thread's action bar, if the bar has it */
const press = (control: string) =>
  document.querySelector<HTMLElement>(`.thread-actions ${control}`)?.click()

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
  if (threadId.value !== null)
    return press(kind === "done" ? ".btn-primary" : "button:not(.btn-primary)")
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

const KEYS: { key: string; label: string; listOnly?: true; run: () => void }[] = [
  { key: "j", label: "Next row", listOnly: true, run: () => move(1) },
  { key: "k", label: "Previous row", listOnly: true, run: () => move(-1) },
  {
    key: "Enter",
    label: "Open thread",
    listOnly: true,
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
        threadId.value === null
          ? target()?.url
          : document.querySelector<HTMLAnchorElement>(".thread-actions .btn-external")?.href
      if (url) open(url, "_blank", "noreferrer")
    },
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
  const k = KEYS.find((k) => k.key === e.key && !(k.listOnly && threadId.value !== null))
  if (!k || (e.repeat && !"jk".includes(k.key))) return
  e.preventDefault()
  k.run()
}

/** The shortcuts for the view on screen, opened with `?` */
export function KeyHelp() {
  const inThread = threadId.value !== null
  return (
    <dialog
      class="keys"
      aria-labelledby="keys-title"
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div class="keys-body">
        <h2 id="keys-title">Keyboard</h2>
        <dl>
          {KEYS.filter((k) => !(k.listOnly && inThread)).map((k) => (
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
