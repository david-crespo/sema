// Browser client for sema: renders the list or thread view for the current
// route, the toast, and the shortcuts dialog, starting from the inbox view in
// the page, listens for keys, and keeps the inbox current with a long-poll.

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
    // The Done list does it once its rows load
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
// The page sets the scroll position at each load and route change itself. Left to the
// browser, going back from Files to Activity would restore Activity's earlier
// position after a file's badge had scrolled to its review thread.
history.scrollRestoration = "manual"
addEventListener("popstate", onPopState)
document.addEventListener("keydown", onKey)
// A click or touch ends the keyboard's highlight
document.addEventListener("pointerdown", () => (current.value = null))
addEventListener("pagehide", () => {
  seenQueue.flush(true)
  saveScroll()
})
// A phone can discard a tab in the background without a pagehide
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") saveScroll()
})
void watch()
