import { For, Show } from 'solid-js'
import type { ContextsResponse } from '../api'

interface Props {
  // Null while the contexts list is loading or after it failed.
  info: ContextsResponse | null
  current: string | null
  onSelect: (ctx: string) => void
}

// EKS names a context by its ARN ("arn:aws:eks:…:cluster/prod-cluster"), so the cluster name follows
// the last "/". A name without "/" has no safe place to split, not even at ":" ("cluster:6443").
export function shortContextName(full: string): string {
  const slashIdx = full.lastIndexOf('/')
  if (slashIdx >= 0 && slashIdx < full.length - 1) return full.slice(slashIdx + 1)
  return full
}

export default function ContextSwitcher(props: Props) {
  const visible = () => !!props.info && props.info.enabled && props.info.contexts.length > 1
  return (
    <Show when={visible()}>
      <select
        class="ctx-switcher"
        title="Kubernetes context"
        aria-label="Kubernetes context"
        value={props.current ?? props.info!.default}
        onChange={(e) => props.onSelect(e.currentTarget.value)}
      >
        <For each={props.info!.contexts}>
          {(c) => (
            // Never disable the current context: the browser would select the next enabled option, and the
            // topbar would name the wrong cluster. `selected` is on the option because the value of the
            // <select> is lost when a refetch rebuilds the options.
            <option
              value={c.name}
              selected={c.name === (props.current ?? props.info!.default)}
              disabled={c.status === 'error' && c.name !== props.current}
              title={c.error || (c.name !== shortContextName(c.name) ? c.name : undefined)}
            >
              {shortContextName(c.name)}
              {c.name === props.info!.default ? ' (default)' : ''}
              {c.status === 'error' ? ' — unavailable' : ''}
            </option>
          )}
        </For>
      </select>
    </Show>
  )
}
