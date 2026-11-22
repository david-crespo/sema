// Browser client for sema: inbox list, filtered view, thread view, swipe gestures,
// seen-item tracking, and undo toast. Plain ES module with no dependencies.

const app = document.getElementById("inbox-app")

const apiUrl = (path) => new URL(`/api${path}`, location.origin)

const ICONS = {
  "pr-open":
    '<path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"/>',
  "pr-draft":
    '<path d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z"/>',
  "pr-merged":
    '<path d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z"/>',
  "pr-closed":
    '<path d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 5.5a.75.75 0 0 1 .75.75v3.378a2.251 2.251 0 1 1-1.5 0V7.25a.75.75 0 0 1 .75-.75Zm-2.03-5.273a.75.75 0 0 1 1.06 0l.97.97.97-.97a.748.748 0 0 1 1.265.332.75.75 0 0 1-.205.729l-.97.97.97.97a.751.751 0 0 1-.018 1.042.751.751 0 0 1-1.042.018l-.97-.97-.97.97a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l.97-.97-.97-.97a.75.75 0 0 1 0-1.06ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"/>',
  "issue-open":
    '<path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"/>',
  "issue-closed":
    '<path d="M11.28 6.78a.75.75 0 0 0-1.06-1.06L7.25 8.69 5.78 7.22a.75.75 0 0 0-1.06 1.06l2 2a.75.75 0 0 0 1.06 0l3.5-3.5Z"/><path d="M16 8A8 8 0 1 1 0 8a8 8 0 0 1 16 0Zm-1.5 0a6.5 6.5 0 1 0-13 0 6.5 6.5 0 0 0 13 0Z"/>',
  "issue-skip":
    '<path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm9.78-2.22-5.5 5.5a.749.749 0 0 1-1.275-.326.749.749 0 0 1 .215-.734l5.5-5.5a.751.751 0 0 1 1.042.018.751.751 0 0 1 .018 1.042Z"/>',
  discussion:
    '<path d="M1.75 1h8.5c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 10.25 10H7.061l-2.574 2.573A1.458 1.458 0 0 1 2 11.543V10h-.25A1.75 1.75 0 0 1 0 8.25v-5.5C0 1.784.784 1 1.75 1ZM1.5 2.75v5.5c0 .138.112.25.25.25h1a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h3.5a.25.25 0 0 0 .25-.25v-5.5a.25.25 0 0 0-.25-.25h-8.5a.25.25 0 0 0-.25.25Zm13 2a.25.25 0 0 0-.25-.25h-.5a.75.75 0 0 1 0-1.5h.5c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 14.25 12H14v1.543a1.458 1.458 0 0 1-2.487 1.03L9.22 12.28a.749.749 0 0 1 .326-1.275.749.749 0 0 1 .734.215l2.22 2.22v-2.19a.75.75 0 0 1 .75-.75h1a.25.25 0 0 0 .25-.25Z"/>',
  release:
    '<path d="M1 7.775V2.75C1 1.784 1.784 1 2.75 1h5.025c.464 0 .91.184 1.238.513l6.25 6.25a1.75 1.75 0 0 1 0 2.474l-5.026 5.026a1.75 1.75 0 0 1-2.474 0l-6.25-6.25A1.752 1.752 0 0 1 1 7.775Zm1.5 0c0 .066.026.13.073.177l6.25 6.25a.25.25 0 0 0 .354 0l5.025-5.025a.25.25 0 0 0 0-.354l-6.25-6.25a.25.25 0 0 0-.177-.073H2.75a.25.25 0 0 0-.25.25ZM6 5a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z"/>',
  check:
    '<path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/>',
  "bell-slash":
    '<path d="M1.75 1.75a.75.75 0 0 0-1.06 1.06l12.5 12.5a.75.75 0 1 0 1.06-1.06l-1.928-1.928A1.75 1.75 0 0 0 14 10.75v-.5a.75.75 0 0 0-.22-.53L12.5 8.44V6a4.5 4.5 0 0 0-7.798-3.058L1.75 1.75ZM11 6v2.75c0 .199.079.39.22.53l1.28 1.28v.19a.25.25 0 0 1-.25.25h-.31l-6.18-6.18A3 3 0 0 1 11 6ZM3.75 11h5.06l1.5 1.5H3.75A1.75 1.75 0 0 1 2 10.75v-.5a.75.75 0 0 1 .22-.53L3.5 8.44V6c0-.328.035-.648.102-.956l1.266 1.266c-.044.224-.068.456-.068.69v1.75a.75.75 0 0 1-.22.53L3.5 10.36v.39a.25.25 0 0 0 .25.25Zm2.31 2.75a.75.75 0 0 1 1.06.04 1.25 1.25 0 0 0 1.76 0 .75.75 0 0 1 1.1 1.02 2.75 2.75 0 0 1-3.96 0 .75.75 0 0 1 .04-1.06Z"/>',
}

const SWIPE_EDGE_PX = 22
const SWIPE_LOCK_PX = 10
const SWIPE_THRESHOLD = 0.35
const SWIPE_FLICK_MIN_PX = 48
const SWIPE_FLICK_VX = 0.55
const TOAST_FLICK_MIN_X = 24
const TOAST_FLICK_MIN_Y = 16
const TOAST_FLICK_VY = 0.35
const UNDO_BAR_MS = 5000
const UNDO_MARGIN_MS = 300
const SEEN_DWELL_MS = 1000
const SEEN_BATCH_MS = 1500
const SEEN_RETRY_MS = 10_000

let view = null
let loadError = ""
const gone = new Set()
let routeState = parseHash() // { kind: "inbox" | "filtered" | "thread", id?: string }
let lastListMode = routeState.kind === "filtered" ? "filtered" : "inbox"
let navigatedFromList = false
let listScrollY = { inbox: 0, filtered: 0 }
let renderedThreadKey = ""
let loggedOpenThreadId = null
let threadLoadSeq = 0
let writes = Promise.resolve()
let seenTracker = null
const seenPending = new Map() // thread ID -> item keys the server hasn't acknowledged
let seenFlushTimer = null
let shownThread = null // { id, updatedAt } of the thread content on screen

let swipe = null
const animatingOut = new Set()
let listDrawPending = false
let suppressClickUntil = 0

let undoState = null // { text, canUndo, remainingMs, batch, deadline }
let undoTimer = null
let undoTimerStarted = 0
let undoMotionTimer = null
let undoGen = 0

const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c])
const shortRepo = (repo) => repo.split("/").pop() || repo

function parseHash() {
  const m = location.hash.match(/^#thread\/(.+)$/)
  if (m) return { kind: "thread", id: decodeURIComponent(m[1]) }
  if (location.hash === "#filtered") return { kind: "filtered" }
  return { kind: "inbox" }
}

const openThreadId = () => (routeState.kind === "thread" ? routeState.id : null)

function ago(iso) {
  if (!iso) return ""
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000)
  if (mins < 1) return "now"
  if (mins < 60) return `${mins}m`
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h`
  if (mins < 7 * 24 * 60) return `${Math.round(mins / 1440)}d`
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

function fullTime(iso) {
  if (!iso) return ""
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  })
}

function kindInfo(row) {
  const s = row.state
  let icon = null
  if (row.kind === "PullRequest") {
    icon =
      s === "draft"
        ? "pr-draft"
        : s === "merged"
          ? "pr-merged"
          : s === "closed"
            ? "pr-closed"
            : "pr-open"
  } else if (row.kind === "Issue") {
    icon =
      s === "completed" ? "issue-closed" : s === "not planned" ? "issue-skip" : "issue-open"
  } else if (row.kind === "Discussion") {
    icon = "discussion"
  } else if (row.kind === "Release") {
    icon = "release"
  }
  const color =
    s === "open"
      ? "open"
      : s === "merged" || s === "completed"
        ? "done"
        : s === "closed"
          ? "closed"
          : "gray"
  const kindWord = row.kind === "PullRequest" ? "PR" : row.kind
  const stateWord =
    s === "completed" || s === "not planned" ? "closed" : s ? s.toLowerCase() : ""
  const label = [stateWord, kindWord].filter(Boolean).join(" ")
  return { icon, color, stateWord, kindWord, label }
}

function iconSvg(name, color, title) {
  if (!name || !ICONS[name]) return ""
  return `<svg class="icon state-${color}" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><title>${esc(title)}</title>${ICONS[name]}</svg>`
}

function modeBadgeHtml() {
  if (!view?.mode || view.mode === "live") return ""
  return `<span class="mode-pill" title="Simulate mode (writes are simulated locally)">Simulate</span>`
}

const rowFilter = (row) => row?.filteredBy ?? null

function partitionedRows() {
  const inbox = []
  const filtered = []
  for (const r of view?.rows ?? []) {
    if (gone.has(r.id)) continue
    const rule = rowFilter(r)
    if (rule) filtered.push({ row: r, rule })
    else inbox.push({ row: r, rule: null })
  }
  return { inbox, filtered }
}

function findRow(id) {
  return (view?.rows ?? []).find((r) => r.id === id) ?? null
}

function ensureLayout() {
  if (!app.querySelector("#view-root")) {
    app.innerHTML = `<div id="view-root"></div><div id="undo-bar" hidden role="status" aria-live="polite"></div>`
  }
}

function clearUndoMotion(bar) {
  clearTimeout(undoMotionTimer)
  undoMotionTimer = null
  if (!bar) return
  bar.classList.remove("swiping", "settling", "dismissing")
  bar.style.transform = ""
  bar.style.opacity = ""
}

function renderUndoBar() {
  ensureLayout()
  const bar = app.querySelector("#undo-bar")
  if (!undoState) {
    bar.hidden = true
    bar.innerHTML = ""
    return
  }
  bar.hidden = false
  bar.innerHTML = `<span class="undo-text">${esc(undoState.text)}</span>${
    undoState.canUndo
      ? `<button type="button" class="undo-btn" data-action="undo">Undo</button>`
      : ""
  }`
}

function hideUndoBar() {
  clearTimeout(undoTimer)
  undoTimer = null
  undoGen++
  if (swipe?.kind === "toast") swipe = null
  undoState = null
  clearUndoMotion(app.querySelector("#undo-bar"))
  renderUndoBar()
}

function startUndoTimer() {
  clearTimeout(undoTimer)
  undoTimer = null
  // Pausing never extends an undo past the server's deadline
  if (undoState?.canUndo) undoState.remainingMs = undoState.deadline - Date.now()
  if (!undoState || undoState.remainingMs <= 0) return
  undoTimerStarted = Date.now()
  const gen = undoGen
  undoTimer = setTimeout(() => {
    undoTimer = null
    if (undoGen === gen) hideUndoBar()
  }, undoState.remainingMs)
}

function pauseUndoTimer() {
  if (!undoTimer || !undoState) return
  clearTimeout(undoTimer)
  undoTimer = null
  undoState.remainingMs = Math.max(
    0,
    undoState.remainingMs - (Date.now() - undoTimerStarted),
  )
}

function showUndoBar(text, { canUndo = false, ms = UNDO_BAR_MS, batch = null } = {}) {
  clearTimeout(undoTimer)
  undoTimer = null
  undoGen++
  if (swipe?.kind === "toast") swipe = null
  undoState = { text, canUndo, remainingMs: ms, batch, deadline: Date.now() + ms }
  ensureLayout()
  clearUndoMotion(app.querySelector("#undo-bar"))
  renderUndoBar()
  if (ms > 0) startUndoTimer()
}

function renderList() {
  if ((swipe?.kind === "row" && swipe.locked === "x") || animatingOut.size > 0) {
    listDrawPending = true
    return
  }
  listDrawPending = false
  ensureLayout()
  renderedThreadKey = ""
  const root = app.querySelector("#view-root")
  const mode = routeState.kind === "filtered" ? "filtered" : "inbox"
  const { inbox, filtered } = partitionedRows()
  const entries = mode === "filtered" ? filtered : inbox
  document.title = view
    ? mode === "filtered"
      ? `Filtered (${filtered.length}) · Inbox`
      : `Inbox (${inbox.length})`
    : "Inbox"

  const header = `<header class="topbar">
    <nav class="view-tabs" aria-label="Views">
      <a class="view-tab${mode === "inbox" ? " active" : ""}" href="./" data-view="inbox"${mode === "inbox" ? ' aria-current="page"' : ""}>Inbox${view ? `<span class="tab-count">${inbox.length}</span>` : ""}</a>
      <a class="view-tab${mode === "filtered" ? " active" : ""}" href="#filtered" data-view="filtered"${mode === "filtered" ? ' aria-current="page"' : ""}>Filtered${view ? `<span class="tab-count">${filtered.length}</span>` : ""}</a>
    </nav>
    <span class="topbar-spacer"></span>
    ${view?.syncing ? `<span class="sync-note">Syncing…</span>` : ""}
    ${modeBadgeHtml()}
    <button type="button" class="btn" data-action="refresh"${view?.syncing ? " disabled" : ""}>Refresh</button>
  </header>`

  const errMsg = loadError || view?.error || view?.filterError || ""
  const errBanner = errMsg
    ? `<div class="banner-error"><span>${esc(errMsg)}</span><button type="button" class="btn" data-action="reload">Retry</button></div>`
    : ""
  const failureBanners = (view?.failures ?? [])
    .map((f) => {
      const what = f.github === "unknown" ? "Outcome unknown" : "Failed"
      const text = `${what}: ${f.call ?? "call"} on ${f.title}${f.error ? ` (${f.error})` : ""}`
      return `<div class="banner-error"><span>${esc(text)}</span></div>`
    })
    .join("")

  const checkSvg = `<svg class="swipe-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${ICONS.check}</svg>`
  const bellSlashSvg = `<svg class="swipe-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${ICONS["bell-slash"]}</svg>`

  let body
  if (!view) {
    body = loadError
      ? `<div class="status-box error">Couldn't load the inbox.</div>`
      : `<div class="status-box">Loading inbox…</div>`
  } else if (!entries.length) {
    body = `<div class="status-box">${
      view.syncing
        ? "Syncing inbox…"
        : mode === "filtered"
          ? "No filtered threads."
          : "Inbox is clear."
    }</div>`
  } else {
    body = `<div class="thread-list">${entries
      .map(({ row: r, rule }) => {
        const k = kindInfo(r)
        const num = r.number ? `#${r.number}` : k.kindWord.toLowerCase()
        const stateTag =
          k.stateWord && k.stateWord !== "open"
            ? `<span class="row-state state-${k.color}">${esc(k.stateWord)}</span>`
            : ""
        const ruleTag = rule
          ? `<div class="row-rule"><span class="rule-badge">${esc(rule.name)}</span></div>`
          : ""
        return `<div class="row-wrap" data-thread="${esc(r.id)}">
          <div class="swipe-bg swipe-done" aria-hidden="true"><span class="swipe-inner">${checkSvg}<span>Done</span></span></div>
          <div class="swipe-bg swipe-unsub" aria-hidden="true"><span class="swipe-inner"><span>Unsubscribe</span>${bellSlashSvg}</span></div>
          <a class="thread-row" href="#thread/${encodeURIComponent(r.id)}" data-thread="${esc(r.id)}">
            <span class="row-icon">${iconSvg(k.icon, k.color, k.label)}</span>
            <span class="row-main">
              <span class="row-top">
                <span class="row-repo" title="${esc(r.repo)}">${esc(shortRepo(r.repo))}</span>
                <span class="row-num">${esc(num)}</span>
                ${stateTag}
                <time class="row-time" title="${esc(fullTime(r.updatedAt))}">${esc(ago(r.updatedAt))}</time>
              </span>
              <div class="row-subject">${esc(r.title)}</div>
              ${ruleTag}
            </span>
          </a>
        </div>`
      })
      .join("")}</div>`
  }

  root.innerHTML = header + errBanner + failureBanners + body
}

function hasMessageBody(e) {
  return (
    (e.event === "commented" || e.event === "review_comment" || e.event === "reviewed") &&
    Boolean(e.bodyHtml?.trim() || e.body?.trim())
  )
}

function firstLine(text) {
  const line =
    String(text ?? "")
      .trim()
      .split(/\r?\n/, 1)[0] ?? ""
  return line.length > 100 ? `${line.slice(0, 99)}…` : line
}

function hunkHtml(hunk) {
  const lines = hunk.split("\n").filter((l) => !l.startsWith("@@"))
  const indents = lines
    .filter((l) => l.slice(1).trim())
    .map((l) => /^\s*/.exec(l.slice(1))[0].length)
  const indent = indents.length ? Math.min(...indents) : 0
  return `<pre class="diff-hunk">${lines
    .map((l) => {
      const cls = l[0] === "+" ? "add" : l[0] === "-" ? "del" : ""
      return `<span class="${cls}">${esc(`${l[0]} ${l.slice(1 + indent)}`)}</span>`
    })
    .join("\n")}</pre>`
}

function reviewStateText(state) {
  const s = (state ?? "").toLowerCase()
  if (s === "approved") return "approved"
  if (s === "changes_requested") return "requested changes"
  return "reviewed"
}

function oneLineDesc(e) {
  switch (e.event) {
    case "merged":
      return "merged"
    case "closed":
      return "closed"
    case "reopened":
      return "reopened"
    case "head_ref_force_pushed":
      return "force-pushed"
    case "ready_for_review":
      return "marked ready for review"
    case "convert_to_draft":
      return "converted to draft"
    case "renamed":
      return e.rename ? `renamed from "${e.rename.from}" to "${e.rename.to}"` : "renamed"
    case "review_requested":
      return `requested review from ${e.mentionsYou ? "you" : e.requested || "someone"}`
    case "reviewed":
      return reviewStateText(e.state)
    case "committed": {
      const msg = firstLine(e.body)
      return msg ? `committed: ${msg}` : "pushed a commit"
    }
    default:
      return e.event.replaceAll("_", " ")
  }
}

function messageActionSummaryHtml(e) {
  if (e.event === "review_comment") {
    const loc = `${e.path ?? "code"}${e.line ? `:${e.line}` : ""}`
    return `commented on <code class="file-ref">${esc(loc)}</code>`
  }
  if (e.event === "reviewed") return esc(reviewStateText(e.state))
  return "commented"
}

function renderNewsItems(items) {
  let prevHunk = null
  return items
    .map((e) => {
      const who = esc(e.who || e.name || "someone")
      const when = e.at
        ? `<time class="event-when" title="${esc(fullTime(e.at))}">${esc(ago(e.at))}</time>`
        : ""
      const seen = Boolean(e.seen)
      const hidden = Boolean(e.hiddenBy)
      const collapsed = seen || hidden
      const botTag = hidden
        ? `<span class="bot-label"${e.hiddenBy?.name ? ` title="${esc(e.hiddenBy.name)}"` : ""}>bot</span>`
        : ""
      const sentinel =
        !seen && !hidden && e.key
          ? `<span class="item-end" data-seen-key="${esc(e.key)}" aria-hidden="true"></span>`
          : ""
      if (!hasMessageBody(e)) {
        prevHunk = null
        return `<div class="event-line${seen ? " is-seen" : ""}${hidden ? " is-bot" : ""}"${e.key ? ` data-item-key="${esc(e.key)}"` : ""}>
          <span class="event-desc"><span class="event-who">${who}</span>${botTag}${esc(oneLineDesc(e))}</span>
          ${when}
          ${sentinel}
        </div>`
      }
      const showHunk = e.event === "review_comment" && e.diffHunk && e.diffHunk !== prevHunk
      prevHunk = e.event === "review_comment" ? e.diffHunk || null : null
      const bodyHtml = e.bodyHtml?.trim() ? e.bodyHtml : `<p>${esc(e.body ?? "")}</p>`
      const extLink = e.url
        ? `<a class="event-ext" href="${esc(e.url)}" target="_blank" rel="noreferrer" title="Open on GitHub" aria-label="Open on GitHub" data-open-github="item"${e.key ? ` data-open-item="${esc(e.key)}"` : ""}>↗</a>`
        : ""
      return `<article class="event-card${seen ? " is-seen" : ""}${hidden ? " is-bot" : ""}${collapsed ? " is-collapsed" : ""}"${e.key ? ` data-item-key="${esc(e.key)}"` : ""}>
        <div class="event-card-head">
          <button type="button" class="event-card-toggle" data-action="toggle-item" aria-expanded="${!collapsed}">
            <span class="event-chevron" aria-hidden="true"></span>
            <span class="event-who">${who}</span>
            ${botTag}
            <span class="event-action">${messageActionSummaryHtml(e)}</span>
            ${when}
          </button>
          ${extLink}
        </div>
        <div class="event-card-content">
          ${showHunk ? hunkHtml(e.diffHunk) : ""}
          <div class="event-body markdown-body">${bodyHtml}</div>
        </div>
        ${sentinel}
      </article>`
    })
    .join("")
}

function postBeacon(path, body, preferBeacon = true) {
  const payload = JSON.stringify(body)
  const url = apiUrl(path)
  if (preferBeacon && navigator.sendBeacon) {
    try {
      if (navigator.sendBeacon(url, new Blob([payload], { type: "application/json" }))) {
        return
      }
    } catch {}
  }
  void fetch(url, {
    method: "POST",
    keepalive: true,
    headers: { "content-type": "application/json" },
    body: payload,
  }).catch(() => {})
}

function recordOpen(threadId, what, item = null) {
  if (!threadId) return
  const body = item ? { thread: threadId, what, item } : { thread: threadId, what }
  postBeacon("/opened", body, what === "github")
}

function queueSeen(threadId, key) {
  if (!seenPending.has(threadId)) seenPending.set(threadId, new Set())
  seenPending.get(threadId).add(key)
  seenFlushTimer ??= setTimeout(() => flushSeen(false), SEEN_BATCH_MS)
}

/** Send pending seen keys, keeping each until the server acknowledges it. A
 *  4xx can never succeed, so only a server error or no response is retried. */
function flushSeen(keepalive = false) {
  clearTimeout(seenFlushTimer)
  seenFlushTimer = null
  for (const [thread, keys] of seenPending) {
    const items = [...keys]
    void fetch(apiUrl("/seen"), {
      method: "POST",
      keepalive,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ thread, items }),
    })
      .then((r) => {
        if (r.status >= 500) throw new Error(`HTTP ${r.status}`)
        for (const key of items) keys.delete(key)
        if (!keys.size) seenPending.delete(thread)
      })
      .catch(() => {
        seenFlushTimer ??= setTimeout(() => flushSeen(false), SEEN_RETRY_MS)
      })
  }
}

function stopSeenObserver({ flush = true } = {}) {
  if (!seenTracker) return
  if (flush) flushSeen(true)
  for (const timer of seenTracker.dwellTimers.values()) clearTimeout(timer)
  seenTracker.observer.disconnect()
  seenTracker = null
}

function scheduleSeenDwell(tracker, key, el) {
  if (
    document.visibilityState !== "visible" ||
    tracker.marked.has(key) ||
    tracker.dwellTimers.has(key)
  ) {
    return
  }
  const timer = setTimeout(() => {
    tracker.dwellTimers.delete(key)
    if (seenTracker !== tracker || document.visibilityState !== "visible") return
    if (!tracker.intersecting.has(key)) return
    tracker.marked.add(key)
    tracker.intersecting.delete(key)
    tracker.observer.unobserve(el)
    queueSeen(tracker.threadId, key)
  }, SEEN_DWELL_MS)
  tracker.dwellTimers.set(key, timer)
}

function startSeenObserver(threadId) {
  stopSeenObserver({ flush: true })
  const timeline = app.querySelector("#thread-timeline")
  if (!timeline) return
  const sentinels = [...timeline.querySelectorAll(".item-end[data-seen-key]")]
  if (!sentinels.length || typeof IntersectionObserver === "undefined") return

  const tracker = {
    threadId,
    elements: new Map(),
    intersecting: new Set(),
    dwellTimers: new Map(),
    marked: new Set(),
    observer: null,
  }
  const rootMargin = window.innerWidth < 700 ? "0px 0px -66px 0px" : "0px"
  tracker.observer = new IntersectionObserver(
    (entries) => {
      if (seenTracker !== tracker) return
      for (const entry of entries) {
        const key = entry.target.dataset.seenKey
        if (!key || tracker.marked.has(key)) continue
        if (entry.isIntersecting) {
          tracker.intersecting.add(key)
          scheduleSeenDwell(tracker, key, entry.target)
        } else {
          tracker.intersecting.delete(key)
          const t = tracker.dwellTimers.get(key)
          if (t) {
            clearTimeout(t)
            tracker.dwellTimers.delete(key)
          }
        }
      }
    },
    { rootMargin, threshold: 0 },
  )
  seenTracker = tracker
  for (const el of sentinels) {
    const key = el.dataset.seenKey
    if (!key) continue
    tracker.elements.set(key, el)
    tracker.observer.observe(el)
  }
}

function renderLatestComment(comment) {
  const who = esc(comment.author || "someone")
  const action = comment.url
    ? `<a href="${esc(comment.url)}" target="_blank" rel="noreferrer" data-open-github="detail">commented</a>`
    : "commented"
  const bodyHtml = comment.bodyHtml?.trim()
    ? comment.bodyHtml
    : `<p>${esc(comment.body ?? "")}</p>`
  return `<p class="timeline-label">Latest comment</p>
    <article class="event-card">
      <div class="event-card-head">
        <span class="event-who">${who}</span>
        <span>${action}</span>
      </div>
      <div class="event-body markdown-body">${bodyHtml}</div>
    </article>`
}

/** The thread's opening post, clamped when activity follows or full when it is
 *  the only content on the page */
function renderBodyPreview(data, { clamp = true } = {}) {
  if (!data.bodyHtml?.trim() && !data.body?.trim()) return ""
  const bodyHtml = data.bodyHtml?.trim() ? data.bodyHtml : `<p>${esc(data.body ?? "")}</p>`
  if (!clamp) {
    return `<div class="body-preview"><div class="event-body markdown-body">${bodyHtml}</div></div>`
  }
  return `<div class="body-preview is-clamped">
      <div class="event-body markdown-body">${bodyHtml}</div>
      <button type="button" class="body-more" data-action="toggle-body" aria-expanded="false">Show more</button>
    </div>`
}

/** Drop the cut-off from a body that already fits */
function fitBodyPreview(root) {
  const card = root.querySelector(".body-preview.is-clamped")
  const body = card?.querySelector(".event-body")
  if (!card || !body) return
  if (body.scrollHeight <= body.clientHeight + 4) {
    card.classList.remove("is-clamped")
    card.querySelector(".body-more")?.remove()
  }
}

async function fetchThread(id) {
  const url = apiUrl("/thread")
  url.searchParams.set("id", id)
  const res = await fetch(url, { cache: "no-store" })
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
  return res.json()
}

function renderThreadShell(
  root,
  headerHtml,
  thread,
  rule,
  canDone,
  timelineHtml,
  { openingHtml = "", solo = false } = {},
) {
  const k = kindInfo(thread)
  const num = thread.number ? `#${thread.number}` : ""
  root.innerHTML = `${headerHtml}
    <section class="thread-head${solo ? " is-solo" : ""}">
      <div class="thread-meta">
        <span class="thread-kind state-${k.color}">${iconSvg(k.icon, k.color, k.label)}${esc(k.label)}</span>
        <span>${esc(thread.repo)}${num ? ` ${esc(num)}` : ""}</span>
        ${thread.author ? `<span>by ${esc(thread.author)}</span>` : ""}
        <time title="${esc(fullTime(thread.updatedAt))}">${esc(ago(thread.updatedAt))}</time>
        ${rule ? `<span class="rule-badge">${esc(rule.name)}</span>` : ""}
      </div>
      <h1 class="thread-title">${esc(thread.title)}</h1>
      <div class="thread-body" id="thread-body">${openingHtml}</div>
      <div class="thread-actions">
        ${canDone ? `<button type="button" class="btn btn-primary" data-action="done">Done</button>` : ""}
        ${canDone ? `<button type="button" class="btn" data-action="unsubscribe">Unsubscribe</button>` : ""}
        <a class="btn btn-external" href="${esc(thread.url)}" target="_blank" rel="noreferrer" data-open-github="thread">Open on GitHub ↗</a>
      </div>
    </section>
    <section class="timeline" id="thread-timeline">${timelineHtml}</section>`
}

function renderThread(force = false) {
  ensureLayout()
  const root = app.querySelector("#view-root")
  const id = openThreadId()
  const row = findRow(id)
  const rule = rowFilter(row)
  const backMode = navigatedFromList ? lastListMode : rule ? "filtered" : "inbox"
  const backLabel = backMode === "filtered" ? "← Filtered" : "← Inbox"

  const headerHtml = `<header class="topbar">
    <button type="button" class="btn btn-back" data-action="back">${backLabel}</button>
    <span class="topbar-spacer"></span>
    ${modeBadgeHtml()}
  </header>`

  if (!view && !row) {
    renderedThreadKey = ""
    document.title = "Loading… · Inbox"
    root.innerHTML =
      headerHtml +
      (loadError
        ? `<div class="status-box error">${esc(loadError)}<br><button type="button" class="btn" data-action="reload">Retry</button></div>`
        : `<div class="status-box">Loading thread…</div>`)
    return
  }

  const key = row
    ? `${row.id}@${row.updatedAt}@${view?.mode ?? ""}@${rule?.id ?? ""}@${backMode}`
    : `direct:${id}@${view?.mode ?? ""}@${backMode}`
  if (!force && renderedThreadKey === key) return
  stopSeenObserver({ flush: true })
  renderedThreadKey = key
  shownThread = null

  if (row) {
    if (loggedOpenThreadId !== row.id) {
      loggedOpenThreadId = row.id
      recordOpen(row.id, "thread")
    }
    document.title = `${row.title} · Inbox`
    renderThreadShell(
      root,
      headerHtml,
      row,
      rule,
      !gone.has(row.id),
      `<div class="status-box">Loading activity…</div>`,
    )
  } else {
    document.title = "Loading… · Inbox"
    root.innerHTML = headerHtml + `<div class="status-box">Loading thread…</div>`
  }

  void loadThreadContent(id, row, headerHtml)
}

async function loadThreadContent(id, row, headerHtml) {
  const seq = ++threadLoadSeq
  let data = null
  let err = null
  try {
    data = await fetchThread(id)
  } catch (e) {
    err = e
  }
  if (seq !== threadLoadSeq || openThreadId() !== id) return

  const root = app.querySelector("#view-root")
  if (!root) return

  if (err || !data) {
    const timeline = root.querySelector("#thread-timeline")
    const errBox = `<div class="status-box error">Couldn't load thread: ${esc(err?.message ?? "Not found")}<br><button type="button" class="btn" data-action="retry-thread">Retry</button></div>`
    if (timeline) timeline.innerHTML = errBox
    else root.innerHTML = headerHtml + errBox
    return
  }

  if (loggedOpenThreadId !== data.id) {
    loggedOpenThreadId = data.id
    recordOpen(data.id, "thread")
  }

  shownThread = { id: data.id, updatedAt: data.updatedAt }
  document.title = `${data.title} · Inbox`
  const hasItems = Array.isArray(data.items) && data.items.length > 0
  const hasComment =
    !hasItems && Boolean(data.comment?.bodyHtml?.trim() || data.comment?.body?.trim())
  const hasBody = Boolean(data.bodyHtml?.trim() || data.body?.trim())
  const solo = !hasItems && !hasComment && hasBody
  const openingHtml = hasBody ? renderBodyPreview(data, { clamp: !solo }) : ""
  const timelineHtml = hasItems
    ? `<p class="timeline-label">New activity</p>` + renderNewsItems(data.items)
    : hasComment
      ? renderLatestComment(data.comment)
      : solo
        ? ""
        : `<div class="status-box">No unseen activity.</div>`

  if (!row) {
    renderThreadShell(
      root,
      headerHtml,
      data,
      rowFilter(data),
      Boolean(data.inbox) && !gone.has(data.id),
      timelineHtml,
      { openingHtml, solo },
    )
  } else {
    root.querySelector(".thread-head")?.classList.toggle("is-solo", solo)
    const bodyEl = root.querySelector("#thread-body")
    if (bodyEl) bodyEl.innerHTML = openingHtml
    const timeline = root.querySelector("#thread-timeline")
    if (timeline) timeline.innerHTML = timelineHtml
  }

  fitBodyPreview(root)
  if (hasItems) {
    startSeenObserver(data.id)
  }
}

function draw() {
  if (openThreadId()) renderThread()
  else renderList()
}

function post(path, body) {
  const res = writes.then(async () => {
    const r = await fetch(apiUrl(path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!r.ok) {
      const message = (await r.text()) || `HTTP ${r.status}`
      throw Object.assign(new Error(message), { status: r.status })
    }
    return r
  })
  writes = res.catch(() => {})
  return res
}

function listUrl(mode) {
  const base = location.pathname + location.search
  return mode === "filtered" ? `${base}#filtered` : base
}

function goToList(useHistoryBack = false, targetMode = null) {
  stopSeenObserver({ flush: true })
  loggedOpenThreadId = null
  if (useHistoryBack && navigatedFromList) {
    navigatedFromList = false
    history.back()
    return
  }
  const row = openThreadId() ? findRow(openThreadId()) : null
  const mode =
    targetMode ?? (navigatedFromList ? lastListMode : rowFilter(row) ? "filtered" : "inbox")
  navigatedFromList = false
  lastListMode = mode
  routeState = { kind: mode }
  renderedThreadKey = ""
  history.replaceState(null, "", listUrl(mode))
  draw()
  window.scrollTo(0, listScrollY[mode] ?? 0)
}

const ACT_LABELS = {
  done: { past: "Marked done", verb: "mark done" },
  unsubscribe: { past: "Unsubscribed", verb: "unsubscribe" },
}

async function commitAction(id, act, { fromThread = false } = {}) {
  const row = findRow(id)
  const updatedAt =
    fromThread && shownThread?.id === id ? shownThread.updatedAt : row?.updatedAt
  const { past, verb } = ACT_LABELS[act]
  gone.add(id)
  if (fromThread) {
    const targetMode = navigatedFromList
      ? lastListMode
      : row && rowFilter(row)
        ? "filtered"
        : "inbox"
    goToList(false, targetMode)
  } else {
    draw()
  }
  const text = row ? `${past}: ${row.title}` : past
  showUndoBar(text, { ms: 0 })
  const gen = undoGen
  const started = Date.now()
  try {
    const res = await post("/act", { threads: [{ id, updatedAt }], act })
    const { batch, undoMs } = await res.json()
    if (undoGen !== gen) return
    // Offer undo only until the server may start sending, less the round trip
    // and the time an undo request takes to arrive
    const ms = undoMs - (Date.now() - started) - UNDO_MARGIN_MS
    showUndoBar(text, ms > 0 ? { canUndo: true, ms, batch } : {})
  } catch (e) {
    gone.delete(id)
    if (e.status !== 409) {
      showUndoBar(`Couldn't ${verb}: ${e.message}`, { canUndo: false, ms: 5000 })
      draw()
      return
    }
    // The thread changed since it was shown: show it again instead of acting
    await load().catch(() => {})
    if (fromThread) {
      history.replaceState(null, "", `#thread/${encodeURIComponent(id)}`)
      onRouteChange()
    } else draw()
    showUndoBar(`New activity, not changed: ${row?.title ?? "thread"}`, { ms: 5000 })
  }
}

function actOnThread(act) {
  const id = openThreadId()
  if (!id) return
  void commitAction(id, act, { fromThread: true })
}

function flushListDraw() {
  if (
    listDrawPending &&
    !openThreadId() &&
    !(swipe?.kind === "row" && swipe.locked === "x") &&
    animatingOut.size === 0
  ) {
    renderList()
  }
}

function resetSwipeRow(wrap, row, animate) {
  wrap.classList.remove("swiping", "armed", "committing")
  if (!animate || prefersReducedMotion()) {
    wrap.classList.remove("settling", "swiping-right", "swiping-left")
    row.style.transform = ""
    flushListDraw()
    return
  }
  wrap.classList.add("settling")
  row.style.transform = "translate3d(0, 0, 0)"
  let done = false
  const finish = () => {
    if (done) return
    done = true
    wrap.classList.remove("settling", "swiping-right", "swiping-left")
    row.style.transform = ""
    flushListDraw()
  }
  row.addEventListener("transitionend", finish, { once: true })
  setTimeout(finish, 240)
}

function commitSwipeRow(wrap, row, id, act) {
  if (prefersReducedMotion()) {
    wrap.classList.remove("swiping", "swiping-right", "swiping-left", "armed")
    row.style.transform = ""
    void commitAction(id, act, { fromThread: false })
    return
  }
  animatingOut.add(id)
  const dir = act === "done" ? 1 : -1
  wrap.classList.remove("swiping")
  wrap.classList.add("committing", "armed", dir > 0 ? "swiping-right" : "swiping-left")
  row.style.transform = `translate3d(${dir * 100}%, 0, 0)`

  const startCollapse = () => {
    if (!wrap.isConnected) {
      animatingOut.delete(id)
      void commitAction(id, act, { fromThread: false })
      return
    }
    const h = wrap.getBoundingClientRect().height
    wrap.style.height = `${h}px`
    void wrap.offsetHeight
    wrap.classList.add("collapsing")
    wrap.style.height = "0px"
    wrap.style.borderBottomWidth = "0px"
    setTimeout(() => {
      animatingOut.delete(id)
      void commitAction(id, act, { fromThread: false })
    }, 170)
  }

  setTimeout(startCollapse, 150)
}

function resetUndoBar(bar, animate) {
  clearTimeout(undoMotionTimer)
  undoMotionTimer = null
  bar.classList.remove("swiping", "dismissing")
  if (!animate || prefersReducedMotion()) {
    clearUndoMotion(bar)
    return
  }
  const gen = undoGen
  bar.classList.add("settling")
  bar.style.transform = "translate3d(0, 0, 0)"
  bar.style.opacity = "1"
  let done = false
  const finish = () => {
    if (done) return
    done = true
    if (undoGen !== gen) return
    clearUndoMotion(bar)
  }
  bar.addEventListener("transitionend", finish, { once: true })
  undoMotionTimer = setTimeout(finish, 240)
}

function dismissUndoBar(s) {
  const { bar, gen } = s
  clearTimeout(undoTimer)
  undoTimer = null
  if (prefersReducedMotion()) {
    hideUndoBar()
    return
  }
  bar.classList.remove("swiping", "settling")
  bar.classList.add("dismissing")
  if (s.locked === "x") {
    const x = s.dx > 0 ? window.innerWidth : -(s.width + 48)
    bar.style.transform = `translate3d(${x}px, 0, 0)`
  } else {
    bar.style.transform = `translate3d(0, ${s.height + 48}px, 0)`
  }
  bar.style.opacity = "0"
  let done = false
  const finish = () => {
    if (done) return
    done = true
    if (undoGen !== gen) return
    hideUndoBar()
  }
  bar.addEventListener("transitionend", finish, { once: true })
  undoMotionTimer = setTimeout(finish, 220)
}

const isFlick = (delta, v, minPx = SWIPE_FLICK_MIN_PX, minV = SWIPE_FLICK_VX) =>
  Math.abs(delta) >= minPx && Math.abs(v) >= minV && Math.sign(v) === Math.sign(delta)

app.addEventListener("pointerdown", (e) => {
  suppressClickUntil = 0
  if (e.pointerType === "mouse" || !e.isPrimary || swipe) return
  const target = e.target
  if (!(target instanceof Element)) return

  const bar = target.closest("#undo-bar")
  if (bar && !bar.hidden && !bar.classList.contains("dismissing")) {
    pauseUndoTimer()
    if (bar.classList.contains("settling")) clearUndoMotion(bar)
    const rect = bar.getBoundingClientRect()
    swipe = {
      kind: "toast",
      pointerId: e.pointerId,
      bar,
      gen: undoGen,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      lastTime: e.timeStamp,
      vx: 0,
      vy: 0,
      dx: 0,
      dy: 0,
      width: rect.width || window.innerWidth,
      height: rect.height || 44,
      locked: null,
    }
    return
  }

  if (openThreadId()) return
  if (e.clientX <= SWIPE_EDGE_PX || e.clientX >= window.innerWidth - SWIPE_EDGE_PX) return
  const row = target.closest("a.thread-row")
  const wrap = row?.closest(".row-wrap")
  if (!row || !wrap) return
  const id = wrap.dataset.thread
  if (!id || animatingOut.has(id)) return

  swipe = {
    kind: "row",
    pointerId: e.pointerId,
    id,
    wrap,
    row,
    startX: e.clientX,
    startY: e.clientY,
    lastX: e.clientX,
    lastY: e.clientY,
    lastTime: e.timeStamp,
    vx: 0,
    vy: 0,
    dx: 0,
    dy: 0,
    width: wrap.getBoundingClientRect().width || window.innerWidth,
    locked: null,
  }
})

window.addEventListener("pointermove", (e) => {
  if (!swipe || e.pointerId !== swipe.pointerId) return
  const dx = e.clientX - swipe.startX
  const dy = e.clientY - swipe.startY

  if (swipe.kind === "row") {
    if (swipe.locked === "y") return
    if (swipe.locked === null) {
      if (Math.hypot(dx, dy) < SWIPE_LOCK_PX) return
      if (Math.abs(dy) >= Math.abs(dx)) {
        swipe.locked = "y"
        return
      }
      swipe.locked = "x"
      swipe.wrap.classList.add("swiping")
      swipe.wrap.classList.remove("settling")
      try {
        swipe.wrap.setPointerCapture(e.pointerId)
      } catch {}
    }
  } else if (swipe.locked === null) {
    if (Math.hypot(dx, dy) < SWIPE_LOCK_PX) return
    if (Math.abs(dx) >= Math.abs(dy)) swipe.locked = "x"
    else if (dy > 0) swipe.locked = "y"
    else return
    swipe.bar.classList.add("swiping")
    swipe.bar.classList.remove("settling")
    try {
      swipe.bar.setPointerCapture(e.pointerId)
    } catch {}
  }

  const dt = e.timeStamp - swipe.lastTime
  if (dt > 0) {
    swipe.vx = swipe.vx * 0.4 + ((e.clientX - swipe.lastX) / dt) * 0.6
    swipe.vy = swipe.vy * 0.4 + ((e.clientY - swipe.lastY) / dt) * 0.6
  }
  swipe.lastX = e.clientX
  swipe.lastY = e.clientY
  swipe.lastTime = e.timeStamp

  if (swipe.kind === "toast") {
    if (swipe.locked === "x") {
      swipe.dx = dx
      swipe.dy = 0
      swipe.bar.style.transform = `translate3d(${dx}px, 0, 0)`
      const fade = Math.min(1, Math.abs(dx) / Math.max(120, swipe.width * 0.6))
      swipe.bar.style.opacity = String(1 - fade * 0.6)
    } else {
      const clampedY = Math.max(0, dy)
      swipe.dx = 0
      swipe.dy = clampedY
      swipe.bar.style.transform = `translate3d(0, ${clampedY}px, 0)`
      const fade = Math.min(1, clampedY / Math.max(60, swipe.height * 1.5))
      swipe.bar.style.opacity = String(1 - fade * 0.6)
    }
    return
  }

  const clamped = Math.max(-swipe.width, Math.min(swipe.width, dx))
  swipe.dx = clamped
  swipe.row.style.transform = `translate3d(${clamped}px, 0, 0)`
  swipe.wrap.classList.toggle("swiping-right", clamped > 0)
  swipe.wrap.classList.toggle("swiping-left", clamped < 0)
  swipe.wrap.classList.toggle("armed", Math.abs(clamped) >= swipe.width * SWIPE_THRESHOLD)
})

function finishSwipe(e, cancelled) {
  if (!swipe || e.pointerId !== swipe.pointerId) return
  const s = swipe
  swipe = null

  if (s.kind === "toast") {
    if (s.gen !== undoGen) return
    if (!s.locked) {
      startUndoTimer()
      return
    }
    suppressClickUntil = Date.now() + 400
    if (cancelled) {
      resetUndoBar(s.bar, true)
      startUndoTimer()
      return
    }
    const dismiss =
      s.locked === "x"
        ? Math.abs(s.dx) >= Math.min(80, Math.max(48, s.width * 0.25)) ||
          isFlick(s.dx, s.vx, TOAST_FLICK_MIN_X, SWIPE_FLICK_VX)
        : s.dy >= Math.max(28, s.height * 0.55) ||
          isFlick(s.dy, s.vy, TOAST_FLICK_MIN_Y, TOAST_FLICK_VY)
    if (dismiss) dismissUndoBar(s)
    else {
      resetUndoBar(s.bar, true)
      startUndoTimer()
    }
    return
  }

  if (s.locked !== "x") return
  suppressClickUntil = Date.now() + 400
  if (cancelled) {
    resetSwipeRow(s.wrap, s.row, true)
    return
  }
  const passed = Math.abs(s.dx) >= s.width * SWIPE_THRESHOLD
  if (passed || isFlick(s.dx, s.vx)) {
    commitSwipeRow(s.wrap, s.row, s.id, s.dx > 0 ? "done" : "unsubscribe")
  } else {
    resetSwipeRow(s.wrap, s.row, true)
  }
}

window.addEventListener("pointerup", (e) => finishSwipe(e, false))
window.addEventListener("pointercancel", (e) => finishSwipe(e, true))

function undoMessage(threads) {
  if (threads.some((t) => t.outcome === "alreadySent")) {
    const where = view?.mode === "simulate" ? "simulated" : "sent to GitHub"
    return `Already ${where}, restored in sema only`
  }
  if (threads.every((t) => t.outcome === "nothing")) return "Nothing to undo"
  return "Undone"
}

async function undoToast() {
  const { batch, deadline } = undoState ?? {}
  if (!batch || Date.now() >= deadline) {
    hideUndoBar()
    return
  }
  showUndoBar("Undoing…", { canUndo: false, ms: 0 })
  try {
    const res = await post("/undo", { batch })
    const { threads } = await res.json()
    for (const t of threads) gone.delete(t.id)
    await load().catch(() => {})
    showUndoBar(undoMessage(threads), { canUndo: false, ms: 2500 })
    draw()
  } catch (e) {
    showUndoBar(`Couldn't undo: ${e.message}`, { canUndo: false, ms: 5000 })
  }
}

function apply(next) {
  if (view && next.boot === view.boot && next.version < view.version) return
  view = next
  loadError = ""
  const ids = new Set(view.rows.map((r) => r.id))
  for (const id of gone) {
    if (!ids.has(id)) gone.delete(id)
  }
  draw()
}

async function load(since = null) {
  const url = apiUrl("/inbox")
  if (since !== null) url.searchParams.set("since", String(since))
  const res = await fetch(url, { cache: "no-store" })
  if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`)
  apply(await res.json())
}

async function watch() {
  for (;;) {
    try {
      await load(view ? view.version : null)
    } catch (e) {
      loadError = `Can't reach inbox: ${e.message}`
      if (!openThreadId()) renderList()
      else if (!view) renderThread()
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
}

async function triggerRefresh() {
  try {
    await post("/refresh", {})
  } catch (e) {
    showUndoBar(`Couldn't refresh: ${e.message}`, { canUndo: false, ms: 4000 })
  }
}

function onRouteChange() {
  const next = parseHash()
  if (next.kind === routeState.kind && next.id === routeState.id) return
  stopSeenObserver({ flush: true })
  loggedOpenThreadId = null
  if (undoState && !undoState.canUndo) {
    hideUndoBar()
  }
  if (routeState.kind === "inbox" || routeState.kind === "filtered") {
    listScrollY[routeState.kind] = window.scrollY
  }
  routeState = next
  if (next.kind === "inbox" || next.kind === "filtered") lastListMode = next.kind
  renderedThreadKey = ""
  draw()
  if (next.kind === "thread") window.scrollTo(0, 0)
  else window.scrollTo(0, listScrollY[next.kind] ?? 0)
}

function onGithubLinkClick(target) {
  const ghLink = target.closest("a[data-open-github]")
  if (!ghLink) return false
  const id = openThreadId()
  if (id) recordOpen(id, "github", ghLink.dataset.openItem || null)
  return true
}

app.addEventListener("auxclick", (e) => {
  if (e.button !== 1 || !(e.target instanceof Element)) return
  onGithubLinkClick(e.target)
})

app.addEventListener("click", (e) => {
  const target = e.target
  if (!(target instanceof Element)) return

  if (Date.now() < suppressClickUntil && target.closest("a.thread-row, #undo-bar")) {
    e.preventDefault()
    e.stopPropagation()
    return
  }

  if (onGithubLinkClick(target)) return

  const viewLink = target.closest("a[data-view]")
  if (viewLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
    e.preventDefault()
    const targetMode = viewLink.dataset.view
    if (targetMode !== routeState.kind) {
      if (routeState.kind === "inbox" || routeState.kind === "filtered") {
        listScrollY[routeState.kind] = window.scrollY
      }
      history.pushState(null, "", listUrl(targetMode))
      onRouteChange()
    }
    return
  }

  const rowLink = target.closest("a.thread-row")
  if (rowLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
    if (routeState.kind === "inbox" || routeState.kind === "filtered") {
      listScrollY[routeState.kind] = window.scrollY
      lastListMode = routeState.kind
    }
    navigatedFromList = true
    return
  }

  const btn = target.closest("[data-action]")
  if (!btn) return
  const action = btn.dataset.action
  if (action === "toggle-item") {
    const card = btn.closest(".event-card")
    if (card) {
      const collapsed = card.classList.toggle("is-collapsed")
      btn.setAttribute("aria-expanded", String(!collapsed))
    }
  } else if (action === "toggle-body") {
    const card = btn.closest(".body-preview")
    if (card) {
      const clamped = card.classList.toggle("is-clamped")
      btn.setAttribute("aria-expanded", String(!clamped))
      btn.textContent = clamped ? "Show more" : "Show less"
    }
  } else if (action === "back") goToList(true)
  else if (action === "done") actOnThread("done")
  else if (action === "unsubscribe") actOnThread("unsubscribe")
  else if (action === "undo") void undoToast()
  else if (action === "refresh") void triggerRefresh()
  else if (action === "reload") void load().catch(() => {})
  else if (action === "retry-thread") renderThread(true)
})

document.addEventListener("visibilitychange", () => {
  if (!seenTracker) return
  if (document.visibilityState !== "visible") {
    for (const timer of seenTracker.dwellTimers.values()) clearTimeout(timer)
    seenTracker.dwellTimers.clear()
    flushSeen(true)
  } else {
    for (const key of seenTracker.intersecting) {
      const el = seenTracker.elements.get(key)
      if (el) scheduleSeenDwell(seenTracker, key, el)
    }
  }
})
window.addEventListener("pagehide", () => flushSeen(true))

window.addEventListener("hashchange", onRouteChange)
window.addEventListener("popstate", onRouteChange)

draw()
void watch()
