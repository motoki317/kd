import { createMemo, Show } from 'solid-js'
import CopyButton from './CopyButton'

export function isFloatingImageTag(img: string): boolean {
  if (img.includes('@sha256:')) return false
  // Cut the path first, because a registry host can have a port ("registry:5000/app").
  const lastSlash = img.lastIndexOf('/')
  const tail = lastSlash >= 0 ? img.slice(lastSlash + 1) : img
  const colon = tail.lastIndexOf(':')
  if (colon < 0) return true // no tag means :latest
  const tag = tail.slice(colon + 1).toLowerCase()
  return tag === 'latest' || tag === 'stable' || tag === 'main' || tag === 'master' || tag === 'edge'
}

export function parseImageRef(img: string): { prefix: string; name: string; tag: string } {
  const lastSlash = img.lastIndexOf('/')
  const prefix = lastSlash >= 0 ? img.slice(0, lastSlash + 1) : ''
  const tail = lastSlash >= 0 ? img.slice(lastSlash + 1) : img
  const at = tail.indexOf('@')
  if (at >= 0) return { prefix, name: tail.slice(0, at), tag: tail.slice(at) }
  const colon = tail.indexOf(':')
  if (colon >= 0) return { prefix, name: tail.slice(0, colon), tag: tail.slice(colon) }
  return { prefix, name: tail, tag: '' }
}

export default function ImageRef(props: { image: string; wrapClass: string }) {
  const parts = createMemo(() => parseImageRef(props.image))
  // The 64 hex characters of a digest would fill three lines of the card.
  const displayTag = () => {
    const m = parts().tag.match(/^(@sha256:[0-9a-f]{8})[0-9a-f]{48,}$/)
    return m ? `${m[1]}…` : parts().tag
  }
  return (
    <div class={props.wrapClass} title={props.image}>
      <code class="image-ref">
        <span class="image-ref-prefix">{parts().prefix}</span>
        {parts().name}
        <span class="image-ref-tag">{displayTag()}</span>
      </code>
      <Show when={isFloatingImageTag(props.image)}>
        <span
          class="image-floating-tag"
          title="No pinned version — a restart may pull a different image"
        >
          floating tag
        </span>
      </Show>
      <CopyButton text={() => props.image} title="Copy image" />
    </div>
  )
}
