// Browser client for sema: renders the list or thread view for the current
// route and the toast, starting from the inbox view in the page, and keeps the
// inbox current with a long-poll.

import { render } from "preact"
import { useLayoutEffect } from "preact/hooks"
import { match } from "ts-pattern"
import { resetClickSuppression } from "./gesture.ts"
import { ListView } from "./list.tsx"
import {
  applyPageView,
  nav,
  onRouteChange,
  route,
  seenQueue,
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
        {match(route.value)
          .with({ kind: "thread" }, ({ id }) => <ThreadView id={id} />)
          .with({ kind: "inbox" }, { kind: "filtered" }, ({ kind }) => (
            <ListView mode={kind} />
          ))
          .exhaustive()}
      </div>
      <UndoBar onUndo={() => void undo()} />
    </>
  )
}

applyPageView()
const root = document.getElementById("inbox-app")
if (root) {
  root.addEventListener("pointerdown", resetClickSuppression)
  render(<App />, root)
}
addEventListener("hashchange", onRouteChange)
addEventListener("popstate", onRouteChange)
addEventListener("pagehide", () => seenQueue.flush(true))
void watch()
