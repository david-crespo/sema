// Small pieces shared by the list and thread views.

import { ICONS, type IconName } from "./icons.ts"
import { view } from "./state.ts"

const paths = (name: IconName) => ICONS[name].map((d) => <path key={d} d={d} />)

export function Icon({
  name,
  color,
  title,
}: {
  name: IconName
  color: string
  title: string
}) {
  return (
    <svg
      class={`icon state-${color}`}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <title>{title}</title>
      {paths(name)}
    </svg>
  )
}

export function SwipeIcon({ name }: { name: IconName }) {
  return (
    <svg class="swipe-icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      {paths(name)}
    </svg>
  )
}

export function ModePill() {
  if (view.value?.mode !== "simulate") return null
  return (
    <span class="mode-pill" title="Simulate mode (writes are simulated locally)">
      Simulate
    </span>
  )
}

export function Status(props: { text: string; error?: boolean; retry?: () => void }) {
  return (
    <div class={props.error ? "status-box error" : "status-box"}>
      {props.text}
      {props.retry && (
        <>
          <br />
          <button type="button" class="btn" onClick={props.retry}>
            Retry
          </button>
        </>
      )}
    </div>
  )
}
