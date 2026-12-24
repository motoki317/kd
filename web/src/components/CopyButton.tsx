import { createSignal } from 'solid-js'

export default function CopyButton(props: {
  text: () => string
  title?: string
  altText?: () => string
  altTitle?: string
  disabled?: boolean
}) {
  const [copied, setCopied] = createSignal(false)
  const copy = async (e: MouseEvent) => {
    const useAlt = e.shiftKey && !!props.altText
    const text = useAlt ? props.altText!() : props.text()
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    } catch {
      /* clipboard unavailable */
    }
  }
  const title = () => {
    const base = props.title ?? 'Copy'
    return props.altText ? `${base} · Shift+click ${props.altTitle ?? 'for alt'}` : base
  }
  return (
    <>
      {/* Screen readers do not announce a focused button's new label, so the label stays fixed and the
          live region confirms the copy. */}
      <button class={['copy-btn', { copied: copied() }]} disabled={props.disabled} onClick={copy} aria-label={title()} title={title()}>
        {copied() ? (
          <>
            <svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
              <path d="M 1.5 5.5 L 4 8 L 8.5 2.5" />
            </svg>
            Copied
          </>
        ) : (
          'Copy'
        )}
      </button>
      <span class="sr-only" role="status">{copied() ? 'Copied to clipboard' : ''}</span>
    </>
  )
}
