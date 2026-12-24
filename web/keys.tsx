// Keyboard shortcuts for the lists and the thread view, and the dialog that
// lists them. One table has each key, its label, and what it does.

import { leave } from "./list.tsx"
import { goToList, list, showTab, tabs, threadId, type List, type Tab } from "./route.ts"
import {
  closePeek,
  current,
  listed,
  listRows,
  openId,
  openThread,
  peek,
  peekOrStep,
  showList,
  step,
  successor,
  undo,
  undoable,
} from "./state.ts"
import { markRead } from "./thread.tsx"
import type { UserAct } from "../src/types.ts"

/** The highlighted row */
const target = () => listRows.value.find((r) => r.id === current.value)

/** The open thread's control for a key, in its action bar or its merge menu,
 *  if it has one */
const control = (key: string) =>
  document.querySelector<HTMLElement>(`.thread-head [data-key="${key}"]`)

/** The link of the thread `id`'s row in the list */
const rowLink = (id: number) =>
  document.querySelector<HTMLElement>(`.row-wrap[data-thread="${id}"] .thread-row`)

/** Move the highlight `by` rows, to the first or last row when there is none */
function move(by: 1 | -1) {
  const ids = listRows.value.map((r) => r.id)
  const i = current.value === null ? -1 : ids.indexOf(current.value)
  const id =
    i < 0 ? ids.at(by > 0 ? 0 : -1) : ids[Math.max(0, Math.min(ids.length - 1, i + by))]
  if (!id) return
  current.value = id
  const link = rowLink(id)
  link?.focus({ preventScroll: true })
  link?.scrollIntoView({ block: "nearest" })
}

/** Act on the open thread through its action bar, or on the highlighted row,
 *  moving the highlight and focus to the row that takes its place. Done on an open
 *  thread with no Done button, as when it is already done, goes to the list,
 *  where Done would have gone. */
function act(kind: UserAct) {
  if (threadId.value !== null) {
    const button = control(kind === "done" ? "d" : "u")
    if (button) button.click()
    else if (kind === "done") goToList(true)
    return
  }
  const row = target()
  if (!row || (kind === "unsubscribe" && !row.unsubscribable)) return
  const ids = listed.value.map((r) => r.id)
  current.value = successor(
    ids,
    ids.filter((id) => id !== row.id),
    row.id,
  )
  // Enter goes to the link with focus, so it can't stay on the row going out
  if (current.value === null) rowLink(row.id)?.blur()
  else rowLink(current.value)?.focus({ preventScroll: true })
  void leave(row, kind)
}

/** A list, a thread, or a pull request's thread, which has tabs */
type Here = List | "thread" | "pull"
const LISTS: Here[] = ["inbox", "done"]
const THREADS: Here[] = ["thread", "pull"]
const here = (): Here =>
  threadId.value === null ? list.value : tabs.value.length ? "pull" : "thread"

/** The shortcuts. A `key` with a space is two keys pressed in turn. `chord`
 *  is another key that does the same, for the dialog to list. `only` has the
 *  views a key works in, when it isn't all of them, and `tab` a tab the
 *  thread must have. `when` returns whether it does something there now. */
const KEYS: {
  key: string
  chord?: string
  label: string
  only?: Here[]
  tab?: Tab
  when?: () => boolean
  run: () => void
}[] = [
  { key: "j", label: "Next row", only: LISTS, run: () => move(1) },
  { key: "k", label: "Previous row", only: LISTS, run: () => move(-1) },
  { key: "j", label: "Next thread", only: THREADS, run: () => peekOrStep(1) },
  { key: "k", label: "Previous thread", only: THREADS, run: () => peekOrStep(-1) },
  {
    key: "Enter",
    label: "Open thread",
    only: LISTS,
    run: () => {
      const row = target()
      if (row) void openThread(row)
    },
  },
  {
    key: "Enter",
    label: "Go to the thread shown",
    only: THREADS,
    when: () => peek.value !== null,
    run: () => peek.value && step(peek.value),
  },
  {
    key: "Escape",
    label: "Close the thread shown",
    only: THREADS,
    when: () => peek.value !== null,
    run: closePeek,
  },
  { key: "d", label: "Mark done", only: ["inbox", ...THREADS], run: () => act("done") },
  {
    key: "u",
    label: "Unsubscribe",
    only: ["inbox", ...THREADS],
    run: () => act("unsubscribe"),
  },
  { key: "r", label: "Mark read", only: THREADS, run: markRead },
  { key: "a", label: "Show activity", tab: "activity", run: () => showTab("activity") },
  { key: "f", label: "Show files", tab: "files", run: () => showTab("files") },
  { key: "i", label: "Show API diff", tab: "api", run: () => showTab("api") },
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
    key: "m",
    label: "Merge pull request",
    only: ["pull"],
    run: () => control("m")?.click(),
  },
  {
    key: "M",
    label: "Enable or disable auto-merge",
    only: ["pull"],
    run: () => control("M")?.click(),
  },
  {
    key: "y",
    label: "Copy GitHub link",
    only: THREADS,
    run: () => control("y")?.click(),
  },
  {
    key: "p",
    label: "Open Vercel preview",
    only: THREADS,
    run: () => {
      const url = control("p")?.getAttribute("href")
      if (url) open(url, "_blank", "noreferrer")
    },
  },
  { key: "g i", label: "Go to Inbox", run: () => showList("inbox") },
  { key: "g d", label: "Go to Done", run: () => showList("done") },
  {
    key: "z",
    // Either works anywhere. The dialog lists the one the platform uses.
    chord: navigator.userAgent.includes("Mac") ? "⌘Z" : "Ctrl+Z",
    label: "Undo",
    run: () => void undo(),
  },
  {
    key: "?",
    label: "Show shortcuts",
    run: () => {
      const help = document.querySelector<HTMLDialogElement>("dialog.keys")
      if (help?.open) help.close()
      else help?.showModal()
    },
  },
]

/** Whether a key works in the view on screen */
const works = (k: (typeof KEYS)[number]) =>
  (k.only?.includes(here()) ?? true) && (!k.tab || tabs.value.includes(k.tab))

/** The time allowed between the keys of a two-key shortcut */
const PREFIX_MS = 1500
/** The first key of a two-key shortcut, and when it was pressed */
let prefix = { key: "", at: 0 }

export function onKey(e: KeyboardEvent) {
  const t = e.target
  const editing =
    t instanceof HTMLElement &&
    (t.isContentEditable || t.matches("input, textarea, select"))
  if (editing || e.isComposing) return
  if (
    threadId.value === null &&
    e.key === "Enter" &&
    t instanceof Element &&
    t.closest("a,button")
  )
    return
  // A key pressed in a thread leaves its row highlighted when the list is back
  if (openId.value !== null) current.value = openId.value
  // No shortcut works while a dialog is open, but ? closes the shortcuts
  const dialog = document.querySelector("dialog[open]")
  if (dialog && !(dialog.matches(".keys") && e.key === "?")) return
  // Cmd+Z or Ctrl+Z undoes as z does, and is left to the browser otherwise.
  // Caps Lock gives Z with no Shift.
  const undoChord =
    e.key.toLowerCase() === "z" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey
  if (undoChord && undoable()) {
    e.preventDefault()
    closePeek()
    if (!e.repeat) void undo()
    return
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return
  const popover = document.querySelector<HTMLElement>(":popover-open")
  if (popover?.matches(".merge-menu") && moveInMenu(popover, e.key))
    return e.preventDefault()
  // With a popover open, Escape closes it and does nothing else
  if (popover && e.key === "Escape") return popover.hidePopover()
  const after = prefix.key && Date.now() - prefix.at < PREFIX_MS ? prefix.key : ""
  prefix = { key: "", at: 0 }
  if (!after && KEYS.some((k) => k.key.startsWith(`${e.key} `) && works(k))) {
    prefix = { key: e.key, at: Date.now() }
    return e.preventDefault()
  }
  const k = KEYS.find(
    (k) =>
      k.key === (after ? `${after} ${e.key}` : e.key) && works(k) && (k.when?.() ?? true),
  )
  // A scroll closes the thread shown, as does any key here but j, k, and Enter
  if (SCROLL_KEYS.has(e.key) || (k && !["j", "k", "Enter"].includes(k.key))) closePeek()
  // Only a list's highlight moves while j or k is held
  if (!k || (e.repeat && !("jk".includes(k.key) && k.only === LISTS))) return
  e.preventDefault()
  popover?.hidePopover()
  k.run()
}

/** When `key` is ArrowDown, ArrowUp, Home, or End, focus the item of the
 *  open merge `menu` it moves to, even if none has focus, and return true.
 *  Otherwise return false. */
function moveInMenu(menu: HTMLElement, key: string) {
  const items = [...menu.querySelectorAll<HTMLElement>("[role=menuitem]:enabled")]
  const at = items.findIndex((b) => b === document.activeElement)
  const last = items.length - 1
  const moves: Record<string, number> = {
    ArrowDown: at < last ? at + 1 : 0,
    ArrowUp: at > 0 ? at - 1 : last,
    Home: 0,
    End: last,
  }
  const to = moves[key]
  if (to === undefined) return false
  items[to]?.focus()
  return true
}

const SCROLL_KEYS = new Set([
  " ",
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
])

/** The shortcuts for the view on screen, opened with `?` */
export function KeyHelp() {
  return (
    <dialog
      class="dialog keys"
      aria-labelledby="keys-title"
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div class="dialog-body">
        <h2 id="keys-title">Keyboard</h2>
        <dl>
          {KEYS.filter(works).map((k) => (
            <div key={k.key}>
              <dt>
                {k.key.split(" ").map((key) => (
                  <kbd key={key}>{key}</kbd>
                ))}
                {k.chord && (
                  <>
                    {" "}
                    <span class="muted">or</span> <kbd>{k.chord}</kbd>
                  </>
                )}
              </dt>
              <dd>{k.label}</dd>
            </div>
          ))}
        </dl>
      </div>
    </dialog>
  )
}
