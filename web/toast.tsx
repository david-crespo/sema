// The toast at the bottom of the page: its text, the Undo button while the
// server allows one, its timer, and the swipe that dismisses it.

import { signal } from "@preact/signals"
import {
  drag,
  isFlick,
  prefersReducedMotion,
  swallowSwipeClick,
  transitionEnd,
} from "./gesture.ts"
import { pausedMs, resumeMs } from "./logic.ts"

interface Toast {
  text: string
  canUndo: boolean
  batch: number | null
  /** When the server stops accepting an undo for the batch */
  deadline: number
}

export const toast = signal<Toast | null>(null)

/** Counts toasts shown, so stale timers and gestures can tell theirs is gone */
let gen = 0
export const toastGen = () => gen
let timer: ReturnType<typeof setTimeout> | undefined
let remaining = 0
let timerStarted = 0
/** Counts motions, so a settle that ends late leaves a newer one alone */
let motion = 0

function stopTimer() {
  clearTimeout(timer)
  timer = undefined
}

export function showToast(
  text: string,
  {
    canUndo = false,
    ms = 5000,
    batch = null,
  }: { canUndo?: boolean; ms?: number; batch?: number | null } = {},
) {
  stopTimer()
  gen++
  remaining = ms
  toast.value = { text, canUndo, batch, deadline: Date.now() + ms }
  still()
  if (ms > 0) startTimer()
}

export function hideToast() {
  stopTimer()
  gen++
  toast.value = null
  still()
}

function startTimer() {
  stopTimer()
  const t = toast.value
  if (!t) return
  remaining = resumeMs(t, remaining, Date.now())
  if (remaining <= 0) return
  timerStarted = Date.now()
  const g = gen
  timer = setTimeout(() => {
    timer = undefined
    if (g === gen) hideToast()
  }, remaining)
}

function pauseTimer() {
  if (!timer) return
  stopTimer()
  remaining = pausedMs(remaining, timerStarted, Date.now())
}

const bar = () => document.getElementById("undo-bar")

/** Drop any swipe motion from the bar */
function still(el = bar()) {
  motion++
  el?.classList.remove("swiping", "settling", "dismissing")
  el?.style.removeProperty("transform")
  el?.style.removeProperty("opacity")
}

/** Move the bar and fade it as it goes */
function place(el: HTMLElement, x: number, y: number, opacity: number) {
  el.style.transform = `translate3d(${x}px, ${y}px, 0)`
  el.style.opacity = String(opacity)
}

function grab(e: PointerEvent & { currentTarget: HTMLElement }) {
  const el = e.currentTarget
  if (!toast.value || el.classList.contains("dismissing")) return
  const g = gen
  const rect = el.getBoundingClientRect()
  const width = rect.width || innerWidth
  const height = rect.height || 44
  let dx = 0
  let dy = 0
  const dragging = drag(e, el, {
    lock(x, y) {
      const axis = Math.abs(x) >= Math.abs(y) ? "x" : y > 0 ? "y" : null
      if (axis) {
        el.classList.add("swiping")
        el.classList.remove("settling")
      }
      return axis
    },
    move(d, x, y) {
      if (g !== gen) return
      dx = d.locked === "x" ? x : 0
      dy = d.locked === "y" ? Math.max(0, y) : 0
      const fade = dx
        ? Math.min(1, Math.abs(dx) / Math.max(120, width * 0.6))
        : Math.min(1, dy / Math.max(60, height * 1.5))
      place(el, dx, dy, 1 - fade * 0.6)
    },
    async end(d, cancelled) {
      if (g !== gen) return
      if (!d.locked) return startTimer()
      el.classList.remove("swiping")
      const dismiss =
        !cancelled &&
        (d.locked === "x"
          ? Math.abs(dx) >= Math.min(80, Math.max(48, width * 0.25)) ||
            isFlick(dx, d.vx, 24)
          : dy >= Math.max(28, height * 0.55) || isFlick(dy, d.vy, 16, 0.35))
      if (!dismiss) {
        startTimer()
        if (prefersReducedMotion()) return still(el)
        const m = ++motion
        el.classList.add("settling")
        place(el, 0, 0, 1)
        await transitionEnd(el, 240)
        if (m === motion && g === gen) still(el)
        return
      }
      stopTimer()
      if (prefersReducedMotion()) return hideToast()
      el.classList.add("dismissing")
      if (d.locked === "x") place(el, dx > 0 ? innerWidth : -(width + 48), 0, 0)
      else place(el, 0, height + 48, 0)
      await transitionEnd(el, 220)
      if (g === gen) hideToast()
    },
  })
  if (!dragging) return
  pauseTimer()
  if (el.classList.contains("settling")) still(el)
}

export function UndoBar({ onUndo }: { onUndo: () => void }) {
  const t = toast.value
  return (
    <div
      id="undo-bar"
      hidden={!t}
      role="status"
      aria-live="polite"
      onPointerDown={grab}
      onClickCapture={swallowSwipeClick}
    >
      {t && <span class="undo-text">{t.text}</span>}
      {t?.canUndo && (
        <button type="button" class="undo-btn" onClick={onUndo}>
          Undo
        </button>
      )}
    </div>
  )
}
