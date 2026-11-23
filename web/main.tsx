// Browser client for sema: renders the list or thread view for the current
// route, the toast, and the shortcuts dialog, starting from the inbox view in
// the page, listens for keys, and keeps the inbox current with a long-poll.

import { render } from "preact"
import { useLayoutEffect } from "preact/hooks"
import { resetClickSuppression } from "./gesture.ts"
import { KeyHelp, onKey } from "./keys.tsx"
import { ListView } from "./list.tsx"
import {
  applyPageView,
  current,
  nav,
  onRouteChange,
  seenQueue,
  threadId,
  undo,
  watch,
} from "./state.ts"
import { ThreadView } from "./thread.tsx"
import { UndoBar } from "./toast.tsx"

function App() {
  useLayoutEffect(() => {
    if (nav.pendingScroll === null) return
    scrollTo(0, nav.pendingScroll)
    nav.pendingScroll = null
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
addEventListener("popstate", onRouteChange)
document.addEventListener("keydown", onKey)
// A click or touch ends the keyboard's highlight
document.addEventListener("pointerdown", () => (current.value = null))
addEventListener("pagehide", () => seenQueue.flush(true))
void watch()
