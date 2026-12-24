import { Show } from 'solid-js'

interface Props {
  connected: boolean
  offline?: boolean
  noAccess?: boolean
  authFailed?: boolean
  offlineReason?: string
  hint: string
}

export default function CanvasEmpty(props: Props) {
  return (
    <div class="topology-empty">
      <svg class="topology-empty-illo" viewBox="0 0 140 64" width="140" height="64" aria-hidden="true">
        <g>
          <rect x="6" y="22" width="36" height="22" rx="5" class="empty-card" />
          <circle cx="14" cy="32" r="2.6" class="empty-card-icon" />
        </g>
        <g>
          <rect x="50" y="12" width="36" height="22" rx="5" class="empty-card" />
          <circle cx="58" cy="22" r="2.6" class="empty-card-icon" />
        </g>
        <g>
          <rect x="94" y="26" width="36" height="22" rx="5" class="empty-card" />
          <circle cx="102" cy="36" r="2.6" class="empty-card-icon" />
        </g>
      </svg>
      {/* The connection pill hides when the user has no access or identity, so this region must
          announce that result. */}
      <div class="topology-empty-text" role="status">
        <Show when={props.connected} fallback={
          // Identity comes before connectivity: for a user without access, "can't reach the cluster" is
          // the wrong diagnosis.
          <Show when={props.authFailed} fallback={
          <Show when={props.noAccess} fallback={
            <Show when={props.offline} fallback={
              <>
                <span class="topology-empty-spinner" aria-hidden="true" />
                Connecting…
              </>
            }>
              Can't reach the cluster — use “offline · retry” above to reconnect.
              {/* A Go error chain. Its tail names the root cause, such as an expired SSO login. */}
              <Show when={props.offlineReason}>
                <div class="topology-empty-reason" title={props.offlineReason}>{props.offlineReason}</div>
              </Show>
            </Show>
          }>
            No namespaces are visible to this account — ask whoever runs kd to grant access.
          </Show>
          }>
            Not signed in — kd received no identity from its auth proxy, or access is denied.
          </Show>
        }>
          Nothing to show in this namespace.
        </Show>
      </div>
      <Show when={props.connected}>
        <div class="topology-empty-hint">{props.hint}</div>
      </Show>
    </div>
  )
}
