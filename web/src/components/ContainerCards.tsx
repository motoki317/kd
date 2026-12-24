import { For, Show } from 'solid-js'
import { dynamic } from '@solidjs/web'
import { formatQuantity } from '../capacityLayout'
import { useNow } from '../clock'
import { healthColor, healthTextColor } from '../health'
import { relativeAge } from '../time'
import type { ContainerStatus, ContainerUsage, Health, ResourceUsage } from '../types'
import ImageRef from './ImageRef'

function isAppContainer(cs: ContainerStatus): boolean {
  return !cs.init && !cs.ephemeral
}

// A clean exit is Unknown, because green means running and ready. An ephemeral container has no
// probes, so ready=false is not a failure.
function containerHealth(cs: ContainerStatus): Health {
  if (cs.state.startsWith('Waiting:')) return 'Degraded'
  if (cs.state.startsWith('Terminated:')) return cs.state.includes('Completed') ? 'Unknown' : 'Degraded'
  if (cs.state === 'Running') return cs.ready || cs.ephemeral ? 'Healthy' : 'Progressing'
  return 'Unknown'
}

function isDone(cs: ContainerStatus): boolean {
  return cs.state.startsWith('Terminated:') && cs.state.includes('Completed')
}

function containerDot(cs: ContainerStatus): { color: string; text: string; cls: string } {
  if (isDone(cs)) return { color: 'var(--text-dim)', text: 'var(--text-dim)', cls: 'done' }
  const h = containerHealth(cs)
  return { color: healthColor(h), text: healthTextColor(h), cls: `h-${h.toLowerCase()}` }
}

// Each group keeps the server's order, which the log picker also uses.
interface ContainerGroup {
  label: string
  init: boolean
  items: ContainerStatus[]
}
function containerGroups(statuses: ContainerStatus[]): ContainerGroup[] {
  return [
    { label: 'Init containers', init: true, items: statuses.filter((c) => c.init) },
    { label: 'App containers', init: false, items: statuses.filter(isAppContainer) },
    { label: 'Ephemeral containers', init: false, items: statuses.filter((c) => c.ephemeral) },
  ]
}

// Finished init containers stay "Completed" forever, so they fold. A running or failed one explains
// why the Pod is not up, so the group stays open.
function initSectionCollapsed(g: ContainerGroup): boolean {
  return g.init && g.items.length > 0 && g.items.every(isDone)
}

export default function ContainerCards(props: {
  statuses: ContainerStatus[]
  usage?: ResourceUsage
}) {
  // The server omits the breakdown when it would only repeat the Pod total.
  const usageFor = (cs: ContainerStatus): ContainerUsage | undefined => {
    const breakdown = props.usage?.containers
    if (breakdown) return breakdown.find((c) => c.name === cs.name)
    if (props.usage && isAppContainer(cs) && props.statuses.filter(isAppContainer).length === 1) {
      return { name: cs.name, cpuMilli: props.usage.cpuMilli, memBytes: props.usage.memBytes }
    }
    return undefined
  }
  return (
    <div class="drawer-containers">
      <For each={containerGroups(props.statuses)}>
        {(group) => {
          const collapsed = () => initSectionCollapsed(group)
          const Section = dynamic(() => (collapsed() ? 'details' : 'div'))
          const Heading = dynamic(() => (collapsed() ? 'summary' : 'div'))
          return (
            <Show when={group.items.length > 0}>
              <Section class={['container-group', { 'container-group-init': collapsed() }]}>
                <Heading class="container-group-head">
                  {group.label}
                  <span class="container-group-count">{group.items.length}</span>
                  <Show when={collapsed()}>
                    <span class="container-group-note">done</span>
                  </Show>
                </Heading>
                <For each={group.items}>
                  {(cs) => {
                    const dot = () => containerDot(cs)
                    const notReady = () => cs.state === 'Running' && !cs.ready && isAppContainer(cs)
                    const nearMemLimit = () => {
                      const cu = usageFor(cs)
                      return cu && cs.memLimitBytes && (cu.memBytes ?? 0) / cs.memLimitBytes >= 0.9 ? cu : undefined
                    }
                    return (
                      <div
                        class={['container-card', dot().cls, { 'not-ready': !cs.ready && isAppContainer(cs) && !isDone(cs) }]}
                      >
                        <div class="container-card-head">
                          <span class="dot" style={{ background: dot().color }} />
                          <span class="container-name">{cs.name}</span>
                          <span
                            class="container-state"
                            style={{ color: dot().text }}
                            title={notReady() ? 'Running, but not passing its readiness probe — Services send it no traffic' : undefined}
                          >
                            {cs.state}
                            {notReady() ? ' · not ready' : ''}
                          </span>
                          <Show when={(cs.restarts ?? 0) > 0}>
                            <span
                              class="container-restarts"
                              title={
                                cs.lastRestartAt
                                  ? `${cs.restarts} restarts — the last one ${relativeAge(cs.lastRestartAt, useNow())} ago`
                                  : `${cs.restarts} restarts`
                              }
                            >
                              ↻ {cs.restarts}
                              {cs.lastRestartAt ? ` · ${relativeAge(cs.lastRestartAt, useNow())} ago` : ''}
                            </span>
                          </Show>
                        </div>
                        <Show when={nearMemLimit()}>
                          {(cu) => (
                            <div
                              class="container-near-limit"
                              title="Live usage from metrics-server, gauged against this container's own memory limit"
                            >
                              mem {formatQuantity(cu().memBytes ?? 0, 'memory')} — over 90% of its limit, at
                              risk of OOM kill
                            </div>
                          )}
                        </Show>
                        <Show when={cs.lastTerminated}>
                          {/* A clean exit in a red CrashLoopBackOff card looks like a contradiction, so explain it. */}
                          <Show
                            when={cs.lastTerminated === 'Completed' && cs.state.includes('CrashLoopBackOff')}
                            fallback={
                              <div class="container-last-terminated" title="Why the container last restarted">
                                last exit: {cs.lastTerminated}
                              </div>
                            }
                          >
                            <div
                              class="container-last-terminated"
                              title="The container exits successfully, so Kubernetes restarts it and backs off — a Deployment expects a process that keeps running. One-shot work belongs in a Job or CronJob."
                            >
                              last exit: Completed — it keeps finishing and restarting; run one-shot work as a Job
                            </div>
                          </Show>
                        </Show>
                        <Show when={cs.image}>
                          <ImageRef image={cs.image!} wrapClass="container-image" />
                        </Show>
                      </div>
                    )
                  }}
                </For>
              </Section>
            </Show>
          )
        }}
      </For>
    </div>
  )
}
