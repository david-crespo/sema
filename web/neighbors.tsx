// The threads before and after the open one in its list: a card at the
// bottom of the window that j and k bring up, and at phone width a line for
// each at the end of the page.

import type { ComponentChildren } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import { fetchAhead } from "./content.ts"
import { plainClick } from "./gesture.ts"
import { FailedMark, Icon, kindInfo, RowSummary } from "./parts.tsx"
import { list, threadPath } from "./route.ts"
import {
  closePeek,
  holdPeek,
  type Direction,
  neighbors,
  peek,
  peekExpired,
  step,
} from "./state.ts"
import type { DoneRow, InboxRow } from "../src/types.ts"

/** What the neighbor in direction `by` is: its row, or at an end of the
 *  list, words that say so */
function neighbor(by: Direction) {
  const n = neighbors.value
  const row = n && (by > 0 ? n.next : n.prev)
  const end = `${by > 0 ? "Last" : "First"} in ${list.value === "inbox" ? "the inbox" : "Done"}`
  return { row, end }
}

/** A link to the neighbor in direction `by` that moves to it */
function ToNeighbor(props: {
  row: InboxRow | DoneRow
  by: Direction
  class: string
  children: ComponentChildren
}) {
  return (
    <a
      class={props.class}
      href={threadPath(props.row.id)}
      onPointerEnter={() => void fetchAhead(props.row)}
      onClick={(e) => {
        if (!plainClick(e)) return
        e.preventDefault()
        step(props.by)
      }}
    >
      {props.children}
    </a>
  )
}

/** At phone width, the threads before and after the open one in its list,
 *  each a line that goes to it. They are at the end of the page, or at the
 *  bottom of the window when the page is shorter. */
export function Strip() {
  if (!neighbors.value) return null
  return (
    <nav class="strip" aria-label="Threads before and after">
      {([-1, 1] as const).map((by) => {
        const { row, end } = neighbor(by)
        const chevron = <Icon name={by > 0 ? "chevron-down" : "chevron-up"} />
        if (!row) {
          return (
            <div key={by} class="strip-line row muted">
              {chevron}
              {end}
            </div>
          )
        }
        const k = kindInfo(row)
        return (
          <ToNeighbor key={by} row={row} by={by} class="strip-line row">
            {chevron}
            {k.icon && <Icon name={k.icon} color={k.color} title={k.label} />}
            {row.failedRuns.length > 0 && <FailedMark row={row} />}
            {"unseen" in row && row.unseen && (
              <span class="row-unseen shrink-0" role="img" aria-label="Unseen activity" />
            )}
            <span class="strip-title truncate">{row.title}</span>
          </ToNeighbor>
        )
      })}
    </nav>
  )
}

/** A card at the bottom of the window with the thread that j or k goes to
 *  next, as its row in the list has it. Cards swap as in a stack: after j
 *  the old one steps back and the new one comes up over it, and after k the
 *  reverse. At an end of the list it is a short notice. A
 *  scroll or a click anywhere else closes it, and it stays up while the
 *  pointer is over it. */
export function Peek() {
  // The direction last shown, which the card keeps while it fades out
  const last = useRef<Direction | null>(null)
  const [, redraw] = useState(0)
  const dock = useRef<HTMLDivElement>(null)
  const shown = useRef<PeekCard | null>(null)
  const replaced = useRef<PeekCard | null>(null)
  useEffect(() => {
    const outside = (e: Event) =>
      !(e.target instanceof Node && dock.current?.contains(e.target)) && closePeek()
    addEventListener("wheel", closePeek, { passive: true })
    addEventListener("touchmove", closePeek, { passive: true })
    document.addEventListener("pointerdown", outside)
    return () => {
      removeEventListener("wheel", closePeek)
      removeEventListener("touchmove", closePeek)
      document.removeEventListener("pointerdown", outside)
    }
  }, [])
  if (peek.value) last.current = peek.value
  if (!neighbors.value) last.current = null
  const by = last.current
  if (!by) {
    shown.current = replaced.current = null
    return null
  }
  const now: PeekCard = { by, row: neighbor(by).row ?? null, swap: false }
  // A card keeps how it came in, so that its animation doesn't start again
  if (shown.current)
    now.swap = keyOf(shown.current) === keyOf(now) ? shown.current.swap : true
  // The card that this one takes the place of leaves as this one comes in
  if (shown.current && keyOf(shown.current) !== keyOf(now)) replaced.current = shown.current
  if (replaced.current && keyOf(replaced.current) === keyOf(now)) replaced.current = null
  shown.current = now
  const leaving = peek.value
    ? ""
    : peekExpired.value
      ? " is-leaving is-expired"
      : " is-leaving"
  const draw = (c: PeekCard, live: boolean) => (
    <aside
      key={keyOf(c)}
      class={`peek${by < 0 ? " is-backward" : ""}${c.swap ? " is-swap" : ""}${c.row ? "" : " is-end"}${live ? leaving : " is-leaving is-replaced"}`}
      aria-label={c.by > 0 ? "Next thread" : "Previous thread"}
      aria-hidden={!live}
      onAnimationEnd={(e) => {
        if (live && e.animationName !== "peek-out") return
        if (live) last.current = null
        else replaced.current = null
        redraw((n) => n + 1)
      }}
    >
      {c.row ? (
        <ToNeighbor row={c.row} by={c.by} class="peek-row">
          <RowSummary row={c.row} />
        </ToNeighbor>
      ) : (
        <p class="peek-end">Already at {c.by > 0 ? "last" : "first"} item</p>
      )}
    </aside>
  )
  return (
    <div
      ref={dock}
      class="peek-dock"
      onPointerEnter={() => holdPeek(true)}
      onPointerLeave={() => holdPeek(false)}
    >
      {replaced.current && draw(replaced.current, false)}
      {draw(now, true)}
    </div>
  )
}

interface PeekCard {
  by: Direction
  row: InboxRow | DoneRow | null
  /** Whether it came in place of another card */
  swap: boolean
}

/** A key for each thread a card shows, so that each is a new element */
const keyOf = (c: PeekCard) => `${c.by}:${c.row?.id ?? "end"}`
