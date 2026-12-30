// Toast notification bar with auto-dismiss timer and swipe-to-dismiss gestures.

import { effect, signal } from "@preact/signals"
import {
  drag,
  isFlick,
  prefersReducedMotion,
  swallowSwipeClick,
  transitionEnd,
} from "./gesture.ts"
import { list, threadId } from "./route.ts"

interface Toast {
  text: string
  /** ID to undo the action with, or null if the toast has no Undo button. */
  undoId: string | null
  redo?: () => void
  /** Expiration timestamp (`Date.now()`); held toasts dismiss on pointer release. */
  deadline: number
}

export const toast = signal<Toast | null>(null)

/** Incremented on each toast change so stale gesture callbacks bail out. */
let gen = 0
export const toastGen = () => gen
let timer: ReturnType<typeof setTimeout> | undefined
/** True while a pointer is holding the toast. */
let held = false
/** Incremented on animation changes so late settle completions don't clobber newer drags. */
let motion = 0

/** Show a toast for `ms` milliseconds, or indefinitely when `ms` is 0. */
export function showToast(
  text: string,
  {
    ms = 5000,
    undoId = null,
    redo,
  }: { ms?: number; undoId?: string | null; redo?: () => void } = {},
) {
  clearTimeout(timer)
  gen++
  toast.value = { text, undoId, redo, deadline: ms > 0 ? Date.now() + ms : Infinity }
  still()
  if (ms > 0) timer = setTimeout(expire, ms)
}

export function hideToast() {
  clearTimeout(timer)
  gen++
  toast.value = null
  still()
}

// Dismiss non-Undo toasts when navigating to another view.
effect(() => {
  void [threadId.value, list.value]
  if (toast.peek()?.undoId === null) hideToast()
})

/** Hide the toast at its deadline unless a pointer is currently holding it. */
function expire() {
  if (!held) hideToast()
}

const bar = () => document.getElementById("undo-bar")

/** Clear swipe classes and inline transform/opacity styles from the bar. */
function still(el = bar()) {
  motion++
  el?.classList.remove("swiping", "settling", "dismissing")
  el?.style.removeProperty("transform")
  el?.style.removeProperty("opacity")
}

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
      held = false
      // Dismiss expired toasts on release; delay after a tap so Undo/Redo clicks still fire.
      if (Date.now() >= (toast.value?.deadline ?? Infinity)) {
        if (d.locked) return hideToast()
        clearTimeout(timer)
        timer = setTimeout(hideToast, 300)
        return
      }
      if (g !== gen || !d.locked) return
      el.classList.remove("swiping")
      const dismiss =
        !cancelled &&
        (d.locked === "x"
          ? Math.abs(dx) >= Math.min(80, Math.max(48, width * 0.25)) ||
            isFlick(dx, d.vx, 24)
          : dy >= Math.max(28, height * 0.55) || isFlick(dy, d.vy, 16, 0.35))
      if (!dismiss) {
        if (prefersReducedMotion()) return still(el)
        const m = ++motion
        el.classList.add("settling")
        place(el, 0, 0, 1)
        await transitionEnd(el, 240)
        if (m === motion && g === gen) still(el)
        return
      }
      if (prefersReducedMotion()) return hideToast()
      el.classList.add("dismissing")
      if (d.locked === "x") place(el, dx > 0 ? innerWidth : -(width + 48), 0, 0)
      else place(el, 0, height + 48, 0)
      await transitionEnd(el, 220)
      if (g === gen) hideToast()
    },
  })
  if (!dragging) return
  held = true
  if (el.classList.contains("settling")) still(el)
}

export function UndoBar({ onUndo }: { onUndo: () => void }) {
  const t = toast.value
  return (
    <div
      id="undo-bar"
      class="row"
      hidden={!t}
      role="status"
      aria-live="polite"
      onPointerDown={grab}
      onClickCapture={swallowSwipeClick}
    >
      {t && <span class="undo-text truncate">{t.text}</span>}
      {t?.redo && (
        <button type="button" class="undo-btn shrink-0" onClick={t.redo}>
          Redo
        </button>
      )}
      {t && t.undoId !== null && (
        <button type="button" class="undo-btn shrink-0" onClick={onUndo}>
          Undo
        </button>
      )}
    </div>
  )
}
