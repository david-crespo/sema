// Comment reaction chips and lazy-loaded popover listing who reacted.

import { Fragment, type ComponentChildren } from "preact"
import { useEffect, useRef, useState } from "preact/hooks"
import { api, checked, errorText, httpError } from "./api.ts"
import { threadId } from "./route.ts"
import { REACTION_LOOKS, reactionChips } from "./timeline.ts"
import type { Reactors, ThreadItem } from "../src/types.ts"

/** Maximum skeleton bars per reaction row while loading reactors. */
const PLACEHOLDERS = 12
/** Hover delay before opening the popover, avoiding fetches on pass-through. */
const OPEN_MS = 200
/** Grace period after pointer leave so the user can move into the popover. */
const CLOSE_MS = 150

async function fetchReactors(item: string): Promise<Reactors> {
  const res = await api.reactions.$get(
    { query: { id: String(threadId.value), item } },
    { init: { cache: "no-store" } },
  )
  if (!res.ok) throw await httpError(res)
  return checked((s) => s.Reactors, await res.json())
}

/** Reaction chips with emoji and count; when `who` is true, wraps them in a reactors popover trigger. */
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

/** Button and popover listing who reacted to `item`.
 *  Fetches reactors on first open (and retries after errors), showing count-sized placeholders while loading. */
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
  /** Run `run` only for mouse pointers (touch uses click/tap). */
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
  // CSS anchor names must be dashed idents; strip colons and other punctuation.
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
        // On hover-capable devices, clicking keeps the popover open rather than toggling it closed.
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
                        // Wrap only after commas, never inside a login or before its trailing comma.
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
