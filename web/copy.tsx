// Clipboard copy button with brief checkmark confirmation.

import { useRef, useState } from "preact/hooks"
import { Icon } from "./parts.tsx"
import { showToast } from "./toast.tsx"

export function CopyButton(props: {
  /** Noun phrase for the copied item (e.g. "GitHub link" -> "Copy GitHub link"). */
  label: string
  /** Accessible label shown during the checkmark confirmation. */
  copiedLabel: string
  text: () => string
  shortcut?: string
}) {
  const { label, shortcut } = props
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
