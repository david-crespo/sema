// Single-touch axis-locked drag tracking and click/transition helpers.

/** Pointer travel in pixels before locking a drag to an axis. */
const LOCK_PX = 10

export type Axis = "x" | "y"

export interface Drag {
  locked: Axis | null
  /** Smoothed velocity in px/ms. */
  vx: number
  vy: number
}

interface Handlers {
  /** Return the axis to lock to, or null to wait for more movement. */
  lock(dx: number, dy: number): Axis | null
  move(drag: Drag, dx: number, dy: number): void
  end(drag: Drag, cancelled: boolean): void
  /** Release vertical drags to native page scrolling without pointer capture. */
  scrollsY?: boolean
}

let active = false
let suppressUntil = 0

/** Start tracking a touch drag from pointerdown if none is active. Returns whether tracking started. */
export function drag(e: PointerEvent, el: Element, h: Handlers): boolean {
  if (e.pointerType === "mouse" || !e.isPrimary || active) return false
  active = true
  const id = e.pointerId
  const d: Drag = { locked: null, vx: 0, vy: 0 }
  const scrolling = () => d.locked === "y" && h.scrollsY
  let last = { x: e.clientX, y: e.clientY, t: e.timeStamp }

  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== id || scrolling()) return
    const dx = ev.clientX - e.clientX
    const dy = ev.clientY - e.clientY
    if (!d.locked) {
      if (Math.hypot(dx, dy) < LOCK_PX) return
      d.locked = h.lock(dx, dy)
      if (!d.locked || scrolling()) return
      try {
        el.setPointerCapture(id)
      } catch {}
    }
    const dt = ev.timeStamp - last.t
    if (dt > 0) {
      d.vx = d.vx * 0.4 + ((ev.clientX - last.x) / dt) * 0.6
      d.vy = d.vy * 0.4 + ((ev.clientY - last.y) / dt) * 0.6
    }
    last = { x: ev.clientX, y: ev.clientY, t: ev.timeStamp }
    h.move(d, dx, dy)
  }
  const finish = (cancelled: boolean) => (ev: PointerEvent) => {
    if (ev.pointerId !== id) return
    active = false
    removeEventListener("pointermove", move)
    removeEventListener("pointerup", up)
    removeEventListener("pointercancel", cancel)
    // Suppress the synthetic click that follows a completed swipe.
    if (d.locked && !scrolling()) suppressUntil = Date.now() + 400
    h.end(d, cancelled)
  }
  const up = finish(false)
  const cancel = finish(true)
  addEventListener("pointermove", move)
  addEventListener("pointerup", up)
  addEventListener("pointercancel", cancel)
  return true
}

export const resetClickSuppression = () => (suppressUntil = 0)

/** Suppress the post-swipe click during the cooldown window. Returns whether it was swallowed. */
export function swallowSwipeClick(e: MouseEvent): boolean {
  if (Date.now() >= suppressUntil) return false
  e.preventDefault()
  e.stopPropagation()
  return true
}

/** Return whether a drag ended with enough distance and velocity in one direction to count as a flick. */
export const isFlick = (delta: number, v: number, minPx = 48, minV = 0.55) =>
  Math.abs(delta) >= minPx && Math.abs(v) >= minV && Math.sign(v) === Math.sign(delta)

export const prefersReducedMotion = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches

/** True for an unmodified primary-button click (should navigate in-app rather than open a tab). */
export const plainClick = (e: MouseEvent) =>
  e.button === 0 && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Resolve on the element's next transitionend event or after `ms`, whichever comes first. */
export const transitionEnd = (el: Element, ms: number) =>
  new Promise<void>((resolve) => {
    el.addEventListener("transitionend", () => resolve(), { once: true })
    setTimeout(resolve, ms)
  })
