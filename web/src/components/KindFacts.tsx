import { For, Show } from 'solid-js'
import { useNow } from '../clock'
import { healthColor } from '../health'
import { kindFromRef, kindIcon } from '../icons'
import { ruleHasWildcardVerb } from '../rbac'
import { relativeAge, relativeUntil } from '../time'
import type { Health, KNode } from '../types'
import CopyButton from './CopyButton'

function endpointHealth(ep: { ready: number; total: number }): Health {
  if (ep.total === 0) return 'Degraded'
  if (ep.ready < ep.total) return 'Progressing'
  return 'Healthy'
}

function MetaChip(props: { label: string; value: string | number; title: string; class?: string; copy?: boolean }) {
  return (
    <span class={['port-addr', props.class]} title={props.title}>
      <span class="addr-label">{props.label}</span>
      <code>{props.value}</code>
      <Show when={props.copy}>
        <CopyButton text={() => String(props.value)} title={`Copy ${props.label}`} />
      </Show>
    </span>
  )
}

function KeyValRow(props: { row: string; title?: string }) {
  const sep = () => props.row.lastIndexOf(' · ')
  return (
    <Show when={sep() >= 0} fallback={<code class="route-row">{props.row}</code>}>
      <code class="route-row data-key" title={props.title}>
        <span class="data-key-name">{props.row.slice(0, sep())}</span>
        <span class="data-key-size">{props.row.slice(sep() + 3)}</span>
      </code>
    </Show>
  )
}

export default function KindFacts(props: { node: KNode }) {
  return (
    <>
      <Show when={props.node.clusterIP || props.node.externalIP || (props.node.ports?.length ?? 0) > 0 || props.node.selector}>
        <div class="drawer-ports">
          {/* "headless" is not an address, so it has no copy button. */}
          <Show when={props.node.clusterIP}>
            <span
              class="port-addr"
              title={
                props.node.clusterIP === 'headless'
                  ? 'Headless — no service IP; DNS returns the pod IPs directly'
                  : // An ExternalName Service has a host name here, so do not say "cluster IP".
                    'Service address — what the service name resolves to'
              }
            >
              <code>{props.node.clusterIP}</code>
              <Show when={props.node.clusterIP !== 'headless'}>
                <CopyButton text={() => props.node.clusterIP!} title="Copy address" />
              </Show>
            </span>
          </Show>
          <Show when={props.node.externalIP}>
            <span
              class={['port-addr port-ext', { 'port-caution': props.node.externalIP === 'pending' }]}
              title={
                props.node.externalIP === 'pending'
                  ? 'No address yet — the LoadBalancer is provisioning. With no LoadBalancer controller it stays pending forever.'
                  : 'External address'
              }
            >
              <span class="addr-label">ext</span>
              <code>{props.node.externalIP}</code>
              <Show when={props.node.externalIP !== 'pending'}>
                <CopyButton text={() => props.node.externalIP!} title="Copy external address" />
              </Show>
            </span>
          </Show>
          <For each={props.node.ports}>{(p) => <span class="port-chip">{p}</span>}</For>
          <Show when={props.node.endpoints}>
            {(ep) => (
              <span class="endpoint-stat" title="Ready pods backing this Service">
                <span class="dot" style={{ background: healthColor(endpointHealth(ep())) }} />
                {ep().total === 0 ? 'no endpoints' : `${ep().ready}/${ep().total} ready`}
              </span>
            )}
          </Show>
          <Show when={props.node.selector}>
            <MetaChip
              label="selector"
              value={props.node.selector!}
              title="Labels a Pod must have to back this Service"
              class={props.node.endpoints?.total === 0 ? 'port-caution' : undefined}
              copy
            />
          </Show>
        </div>
      </Show>
      {/* A selector that matches no node gives the status "0/0". */}
      <Show when={props.node.nodeSelector}>
        <div class="drawer-ports">
          <MetaChip
            label="node selector"
            value={props.node.nodeSelector!}
            title="Runs only on nodes carrying these labels"
            class={props.node.status === '0/0' ? 'port-caution' : undefined}
            copy
          />
        </div>
      </Show>
      <Show when={props.node.accessModes || props.node.storageClass}>
        <div class="drawer-ports">
          <Show when={props.node.accessModes}>
            <MetaChip label="access" value={props.node.accessModes!} title="Access modes" />
          </Show>
          <Show when={props.node.storageClass}>
            <MetaChip label="class" value={props.node.storageClass!} title="Storage class" />
          </Show>
        </div>
      </Show>
      <Show when={props.node.certNames || props.node.certIssuer || props.node.certExpiry}>
        <div class="drawer-ports">
          <Show when={props.node.certNames}>
            <MetaChip label="for" value={props.node.certNames!} title="Names this certificate secures (commonName + dnsNames)" />
          </Show>
          <Show when={props.node.certExpiry}>
            {(() => {
              // After a failed renewal the date is in the past, where "in 0s" makes no sense.
              const expired = () => new Date(props.node.certExpiry!).getTime() < useNow().getTime()
              return (
                <MetaChip
                  label={expired() ? 'status' : 'expires'}
                  value={expired() ? `expired ${relativeAge(props.node.certExpiry!, useNow())} ago` : `in ${relativeUntil(props.node.certExpiry!, useNow())}`}
                  title="Certificate validity end (status.notAfter) — cert-manager renews before this"
                  class={expired() ? 'port-failed' : undefined}
                />
              )
            })()}
          </Show>
          <Show when={props.node.certIssuer}>
            <MetaChip label="issuer" value={props.node.certIssuer!} title="Issuer that signs this certificate" />
          </Show>
        </div>
      </Show>
      {/* Certificates from the ACME staging endpoint are untrusted, and using it is a common mistake. */}
      <Show when={props.node.issuerConfig}>
        <div class="drawer-ports">
          <MetaChip
            label="issues via"
            value={props.node.issuerConfig!}
            title="The certificate authority this issuer signs with"
            class={props.node.issuerConfig!.includes('untrusted') ? 'port-caution' : undefined}
          />
        </div>
      </Show>
      {/* The status of a Job shows only succeeded/total, so failed Pods need their own chip. */}
      <Show when={props.node.lastRun || (props.node.active ?? 0) > 0 || (props.node.failed ?? 0) > 0}>
        <div class="drawer-ports">
          <Show when={props.node.lastRun}>
            <MetaChip label="last run" value={`${relativeAge(props.node.lastRun!, useNow())} ago`} title="Last schedule time" />
          </Show>
          <Show when={(props.node.active ?? 0) > 0}>
            <MetaChip label="active" value={props.node.active!} title="Running now" />
          </Show>
          <Show when={(props.node.failed ?? 0) > 0}>
            <MetaChip label="failed" value={props.node.failed!} title="Failed pods" class="port-failed" />
          </Show>
        </div>
      </Show>
      <Show when={props.node.scaleReplicas || props.node.scaleRange || props.node.scaleMetrics}>
        <div class="drawer-ports">
          <Show when={props.node.scaleReplicas}>
            <MetaChip
              label="replicas"
              value={props.node.scaleReplicas!}
              title={
                props.node.scaleReplicas!.includes('at max')
                  ? 'Demand wants more replicas than maxReplicas allows — the workload may be saturated; raise the ceiling if this persists'
                  : 'Running replicas — shows the target while scaling'
              }
              class={props.node.scaleReplicas!.includes('at max') ? 'port-caution' : undefined}
            />
          </Show>
          <Show when={props.node.scaleRange}>
            <MetaChip label="range" value={props.node.scaleRange!} title="Allowed replica range" />
          </Show>
          <Show when={props.node.scaleMetrics}>
            <MetaChip label="metric" value={props.node.scaleMetrics!} title="Scaling metric: current / target" />
          </Show>
        </div>
      </Show>
      <Show when={props.node.appDest || props.node.appRevision}>
        <div class="drawer-ports">
          <Show when={props.node.appDest}>
            <MetaChip label="dest" value={props.node.appDest!} title="Namespace this Application deploys into" />
          </Show>
          <Show when={props.node.appRevision}>
            <MetaChip label="rev" value={props.node.appRevision!} title="Revision that Argo CD compares the cluster with" copy />
          </Show>
        </div>
      </Show>
      <Show when={props.node.pdbPolicy || props.node.disruptions}>
        <div class="drawer-ports">
          <Show when={props.node.pdbPolicy}>
            <MetaChip label="policy" value={props.node.pdbPolicy!} title="Disruption budget policy" />
          </Show>
          <Show when={props.node.disruptions}>
            <MetaChip
              label="can disrupt"
              value={props.node.disruptions!}
              title="Pods that may be evicted right now — 0 blocks a node drain"
              class={props.node.disruptions === '0' ? 'port-caution' : undefined}
            />
          </Show>
        </div>
      </Show>
      <Show when={props.node.taints}>
        <div class="drawer-ports">
          <MetaChip label="taints" value={props.node.taints!} title="A pod needs a matching toleration to run on this node" class="port-caution" />
        </div>
      </Show>
      {/* Only a StorageClass has `provisioner`, and the hero already shows it. */}
      <Show when={props.node.provisioner}>
        <div class="drawer-ports">
          <Show when={props.node.reclaimPolicy}>
            <MetaChip label="reclaim" value={props.node.reclaimPolicy!} title="What happens to the volume when its claim is deleted" />
          </Show>
          <Show when={props.node.volumeBinding}>
            <MetaChip label="binding" value={props.node.volumeBinding!} title="Volume binding mode" />
          </Show>
          <Show when={props.node.expandable}>
            <span class="port-chip" title="PVCs on this class can be expanded">expandable</span>
          </Show>
        </div>
      </Show>
      <Show when={(props.node.routes?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <For each={props.node.routes}>{(r) => <code class="route-row">{r}</code>}</For>
        </div>
      </Show>
      <Show when={(props.node.rules?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <For each={props.node.rules}>
            {(r) => {
              const broad = ruleHasWildcardVerb(r)
              return (
                <code class={['route-row', { 'route-priv': broad }]} title={broad ? 'This rule allows every action on its resources' : undefined}>
                  <Show when={broad}>
                    <span class="route-priv-tag">wildcard</span>
                  </Show>
                  {r}
                </code>
              )
            }}
          </For>
        </div>
      </Show>
      <Show when={(props.node.netpol?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <For each={props.node.netpol}>{(r) => <code class="route-row">{r}</code>}</For>
        </div>
      </Show>
      <Show when={(props.node.scrapes?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <For each={props.node.scrapes}>{(r) => <code class="route-row">{r}</code>}</For>
        </div>
      </Show>
      {/* User and Group subjects have no card, so this is the only place that shows them. */}
      <Show when={props.node.roleRef || (props.node.subjects?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <Show when={props.node.roleRef}>
            <code class="route-row">
              <span class="route-arrow">→</span>
              <svg class="drawer-kind-icon" viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
                {kindIcon(kindFromRef(props.node.roleRef!))}
              </svg>
              {props.node.roleRef}
            </code>
          </Show>
          <For each={props.node.subjects}>
            {(s) => (
              <code class="route-row">
                <svg class="drawer-kind-icon" viewBox="0 0 14 14" width="12" height="12" aria-hidden="true">
                  {kindIcon(kindFromRef(s))}
                </svg>
                {s}
              </code>
            )}
          </For>
        </div>
      </Show>
      {/* Only key names and sizes. kd never shows Secret values, and the Manifest tab blanks them too. */}
      <Show when={props.node.secretType || (props.node.dataKeys?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <Show when={props.node.secretType}>
            <code class="route-row secret-type" title="Secret type">
              <span class="addr-label">type</span>
              {props.node.secretType}
            </code>
          </Show>
          <For each={props.node.dataKeys}>{(k) => <KeyValRow row={k} />}</For>
        </div>
      </Show>
      <Show when={(props.node.quotaUsage?.length ?? 0) > 0}>
        <div class="drawer-routes">
          <For each={props.node.quotaUsage}>
            {(row) => <KeyValRow row={row} title="Used / limit in this namespace" />}
          </For>
        </div>
      </Show>
    </>
  )
}
