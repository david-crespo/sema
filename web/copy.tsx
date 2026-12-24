// A button that copies text, and shows a check for a moment once it has.

import { useRef, useState } from "preact/hooks"
import { Icon } from "./parts.tsx"
import { showToast } from "./toast.tsx"

export function CopyButton(props: {
  /** What it copies: `GitHub link` makes the button "Copy GitHub link" */
  label: string
  /** The button's name while it shows the check */
  copiedLabel: string
  text: () => string
  /** Its shortcut */
  shortcut?: string
}) {
  const { label, shortcut } = props
  // True for 1.5 s after a copy, while the button shows a check
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text())
    } catch {
      return showToast(`Couldn't copy the ${label}`, { ms: 4000 })
    }
    setCopied(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setCopied(false), 1500)
  }
  return (
    <button
      type="button"
      class={copied ? "btn btn-copy is-copied" : "btn btn-copy"}
      data-key={shortcut}
      title={shortcut ? `Copy ${label} (${shortcut})` : `Copy ${label}`}
      aria-label={copied ? props.copiedLabel : `Copy ${label}`}
      onClick={() => void copy()}
    >
      <Icon key={String(copied)} name={copied ? "check" : "copy"} />
    </button>
  )
}
