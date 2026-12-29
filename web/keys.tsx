// Keyboard shortcuts for list and thread views, plus the `?` help dialog.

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

/** Highlighted row in the active list. */
const target = () => listRows.value.find((r) => r.id === current.value)

/** Find a control by `data-key` in the open thread's header or merge menu. */
const control = (key: string) =>
  document.querySelector<HTMLElement>(`.thread-head [data-key="${key}"]`)

const rowLink = (id: number) =>
  document.querySelector<HTMLElement>(`.row-wrap[data-thread="${id}"] .thread-row`)

/** Move the row highlight by `by`, starting at the first or last row if none is highlighted. */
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

/** Trigger Done or Unsubscribe on the open thread or highlighted row.
 *  Pressing Done on an already-done thread returns to the list. */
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
  // Move focus off the leaving row so Enter won't open it.
  if (current.value === null) rowLink(row.id)?.blur()
  else rowLink(current.value)?.focus({ preventScroll: true })
  void leave(row, kind)
}

/** Active view context for scoping shortcuts (`pull` is a PR thread with tabs). */
type Here = List | "thread" | "pull"
const LISTS: Here[] = ["inbox", "done"]
const THREADS: Here[] = ["thread", "pull"]
const here = (): Here =>
  threadId.value === null ? list.value : tabs.value.length ? "pull" : "thread"

/** Shortcut registry. Space-separated `key` values are two-key sequences; `chord` is an
 *  alias shown in the help dialog; `only`, `tab`, and `when` restrict availability. */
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
    // Both shortcuts work everywhere; show the platform convention in the help dialog.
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

/** True if shortcut `k` applies to the current view and tabs. */
const works = (k: (typeof KEYS)[number]) =>
  (k.only?.includes(here()) ?? true) && (!k.tab || tabs.value.includes(k.tab))

/** Timeout in ms for completing a two-key sequence. */
const PREFIX_MS = 1500
/** Pending first key of a two-key sequence and its timestamp. */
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
  // Keep the current thread highlighted when returning to the list.
  if (openId.value !== null) current.value = openId.value
  // Ignore shortcuts while a modal dialog is open, except `?` to close help.
  const dialog = document.querySelector("dialog[open]")
  if (dialog && !(dialog.matches(".keys") && e.key === "?")) return
  // Handle Cmd/Ctrl+Z when an undoable action exists; otherwise leave to the browser. Lowercase handles Caps Lock.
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
  // Escape closes an open popover without triggering view shortcuts.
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
  // Scrolling or any shortcut except j, k, and Enter dismisses the neighbor peek.
  if (SCROLL_KEYS.has(e.key) || (k && !["j", "k", "Enter"].includes(k.key))) closePeek()
  // Only allow key repeat for j/k navigation in list views.
  if (!k || (e.repeat && !("jk".includes(k.key) && k.only === LISTS))) return
  e.preventDefault()
  popover?.hidePopover()
  k.run()
}

/** Handle ArrowUp, ArrowDown, Home, and End navigation inside the open merge menu. */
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

/** Modal listing shortcuts available in the current view, toggled with `?`. */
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
