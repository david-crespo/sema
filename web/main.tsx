// Client entrypoint: mounts the app, restores scroll, binds global listeners, and starts long-polling.

import { render } from "preact"
import { useLayoutEffect } from "preact/hooks"
import { resetClickSuppression } from "./gesture.ts"
import { KeyHelp, onKey } from "./keys.tsx"
import { ListView } from "./list.tsx"
import { applyScroll, list, onPopState, saveScroll, threadId } from "./route.ts"
import { applyPageView, current, doneList, seenQueue, undo, watch } from "./state.ts"
import { ThreadView } from "./thread.tsx"
import { UndoBar } from "./toast.tsx"

function App() {
  useLayoutEffect(() => {
    // DoneList applies its own scroll once rows finish loading.
    if (threadId.value !== null || list.value !== "done" || doneList.value) applyScroll()
  })
  return (
    <>
      <div id="view-root">
        {threadId.value === null ? <ListView /> : <ThreadView id={threadId.value} />}
      </div>
      <UndoBar onUndo={() => void undo()} />
      <KeyHelp />
    </>
  )
}

applyPageView()
const root = document.getElementById("inbox-app")
if (root) {
  root.addEventListener("pointerdown", resetClickSuppression)
  render(<App />, root)
}
// Manage scroll restoration manually so returning from Files to Activity
// doesn't clobber a jump to a review thread.
history.scrollRestoration = "manual"
addEventListener("popstate", onPopState)
document.addEventListener("keydown", onKey)
// Pointer interaction clears the keyboard highlight.
document.addEventListener("pointerdown", () => (current.value = null))
addEventListener("pagehide", () => {
  seenQueue.flush(true)
  saveScroll()
})
// Mobile browsers may discard background tabs without firing pagehide.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveScroll()
})
void watch()
