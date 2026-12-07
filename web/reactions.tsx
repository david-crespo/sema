// A comment's reactions and, under an open comment, a popover that lists who
// reacted with each. Sema stores only how many of each reaction a comment
// has, so the popover fetches who reacted from GitHub the first time it opens.

import { Fragment, type ComponentChildren } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import { api, checked, errorText, httpError } from "./api.ts"
import { threadId } from "./route.ts"
import { REACTION_LOOKS, reactionChips } from "./timeline.ts"
import type { Reactors, ThreadItem } from "../src/types.ts"

/** The most placeholders a row has while who reacted loads */
const PLACEHOLDERS = 12
/** How long a mouse pointer must stay on the reactions before the popover
 *  opens, so that passing over them fetches nothing */
const OPEN_MS = 200
/** How long the pointer may be off both the reactions and the popover before
 *  it closes, which is time to move from one to the other */
const CLOSE_MS = 150

async function fetchReactors(item: string): Promise<Reactors> {
  const res = await api.reactions.$get(
    { query: { id: String(threadId.value), item } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  return checked((s) => s.Reactors, await res.json())
}

/** A comment's reactions, each as its emoji and count, or nothing when it
 *  has none. With `who`, they are a button for a popover under them that
 *  lists who reacted (see WhoReacted). */
export function Reactions({ of, who }: { of: ThreadItem; who?: boolean }) {
  const { chips, label } = reactionChips(of.reactions)
  if (!chips.length) return null
  const list = chips.map((c) => (
    <span key={c.name} class="reaction">
      <span class="reaction-emoji">{c.emoji}</span>
      {c.count}
    </span>
  ))
  if (who)
    return (
      <WhoReacted item={of.key} chips={chips} label={label}>
        {list}
      </WhoReacted>
    )
  return (
    <span class="reactions" role="img" aria-label={label}>
      {list}
    </span>
  )
}

/** A button around `children`, the reactions of the comment with the key
 *  `item`, and the popover it opens, with a row for each reaction: its
 *  emoji, then the logins of those who reacted with it. With a mouse, the
 *  pointer staying on the button for OPEN_MS opens the popover. The pointer
 *  being off both for CLOSE_MS closes it. A click opens it too. Keyboard
 *  focus opens it, and blur closes it unless the pointer is over it. On a
 *  touch screen, a tap on the button opens or closes it. Opening it closes
 *  any other popover. A press outside both closes it, as do Escape and any
 *  page shortcut (see web/keys.tsx). Who reacted is fetched the first time
 *  it opens, and again after a failure. While it loads, each row has as many
 *  placeholders as its stored count, up to PLACEHOLDERS. */
function WhoReacted(props: {
  item: string
  chips: ReturnType<typeof reactionChips>["chips"]
  label: string
  children: ComponentChildren
}) {
  const [got, setGot] = useState<Reactors | Error | null>(null)
  const [open, setOpen] = useState(false)
  const loading = useRef(false)
  const button = useRef<HTMLButtonElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const load = () => {
    if (loading.current || (got && !(got instanceof Error))) return
    loading.current = true
    setGot(null)
    fetchReactors(props.item)
      .then(setGot, (e: unknown) => setGot(new Error(errorText(e))))
      .finally(() => (loading.current = false))
  }
  const show = () => {
    clearTimeout(timer.current)
    if (!pop.current || pop.current.matches(":popover-open")) return
    for (const other of document.querySelectorAll<HTMLElement>(":popover-open"))
      other.hidePopover()
    pop.current.showPopover()
  }
  const hide = () => {
    clearTimeout(timer.current)
    if (pop.current?.matches(":popover-open")) pop.current.hidePopover()
  }
  const later = (run: () => void, ms: number) => {
    clearTimeout(timer.current)
    timer.current = setTimeout(run, ms)
  }
  /** `run`, for a mouse's pointer only */
  const mouse = (run: () => void) => (e: PointerEvent) => e.pointerType === "mouse" && run()
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      const inside = [button.current, pop.current].some(
        (el) => e.target instanceof Node && el?.contains(e.target),
      )
      if (!inside) hide()
    }
    document.addEventListener("pointerdown", outside)
    return () => document.removeEventListener("pointerdown", outside)
  }, [open])
  // A dashed ident, which a key's colon isn't part of
  const anchor = `--reactions-${props.item.replace(/\W/g, "-")}`
  const id = `reactors-${props.item}`
  const rows =
    got && !(got instanceof Error)
      ? REACTION_LOOKS.flatMap((look) => {
          const logins = got[look.key]
          return logins?.length ? [{ ...look, logins, count: logins.length }] : []
        })
      : props.chips.map((c) => ({ ...c, logins: null }))
  return (
    <>
      <button
        ref={button}
        type="button"
        class="reactions"
        style={`anchor-name: ${anchor}`}
        aria-label={props.label}
        aria-describedby={id}
        onPointerEnter={mouse(() => later(show, OPEN_MS))}
        onPointerLeave={mouse(() => later(hide, CLOSE_MS))}
        onFocus={(e) => e.currentTarget.matches(":focus-visible") && show()}
        onBlur={() => !pop.current?.matches(":hover") && hide()}
        // On a device with hover, a click never closes the popover
        onClick={() => (open && !matchMedia("(hover: hover)").matches ? hide() : show())}
      >
        {props.children}
      </button>
      <div
        ref={pop}
        id={id}
        popover="manual"
        class="reactors"
        style={`position-anchor: ${anchor}`}
        role="tooltip"
        aria-label="Who reacted"
        aria-busy={got === null}
        onToggle={(e) => {
          setOpen(e.newState === "open")
          if (e.newState === "open") load()
        }}
        onPointerEnter={mouse(() => clearTimeout(timer.current))}
        onPointerLeave={mouse(() => later(hide, CLOSE_MS))}
      >
        <div class="reactors-list">
          {got instanceof Error ? (
            <p class="reactors-error" role="alert">
              <strong>Couldn't load who reacted</strong>
              <span class="muted">{got.message}</span>
            </p>
          ) : rows.length ? (
            rows.map((r) => (
              <div key={r.name} class="reactors-row">
                <span class="reactors-emoji" role="img" aria-label={r.name}>
                  {r.emoji}
                </span>
                <span>
                  {r.logins
                    ? r.logins.map((login, i, all) => (
                        // A line breaks only at the space after a comma
                        <Fragment key={i}>
                          {i > 0 && " "}
                          <span class="nowrap">
                            {i < all.length - 1 ? `${login},` : login}
                          </span>
                        </Fragment>
                      ))
                    : Array.from({ length: Math.min(r.count, PLACEHOLDERS) }, (_, i) => (
                        <Fragment key={i}>
                          {i > 0 && " "}
                          <span class="reactors-bar" aria-hidden="true" />
                        </Fragment>
                      ))}
                </span>
              </div>
            ))
          ) : (
            <p class="muted">No reactions</p>
          )}
        </div>
      </div>
    </>
  )
}
