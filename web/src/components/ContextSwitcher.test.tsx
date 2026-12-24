import { createSignal, flush } from 'solid-js'
import { render } from '../testing'
import { describe, expect, it } from 'vitest'
import ContextSwitcher, { shortContextName } from './ContextSwitcher'
import type { ContextsResponse } from '../api'

describe('shortContextName', () => {
  it('trims an EKS ARN to the cluster name (operators think of clusters by their tail)', () => {
    expect(
      shortContextName('arn:aws:eks:us-west-2:111122223333:cluster/prod-cluster'),
    ).toBe('prod-cluster')
  })

  it('passes through a plain context name unchanged (no "/" → no trim)', () => {
    expect(shortContextName('docker-desktop')).toBe('docker-desktop')
  })

  it('returns the original when the path ends in a trailing slash (no useful tail to extract)', () => {
    expect(shortContextName('weird/')).toBe('weird/')
  })

  it('does NOT split on a colon — only "/" is a trim point (pins the comment contract)', () => {
    expect(shortContextName('cluster:6443')).toBe('cluster:6443')
    expect(shortContextName('arn:aws:eks:us-west-2:111122223333:cluster/prod-cluster')).toBe('prod-cluster')
  })
})

describe('ContextSwitcher', () => {
  const info = (staging: 'ready' | 'pending' | 'error'): ContextsResponse => ({
    enabled: true,
    default: 'docker-desktop',
    contexts: [
      { name: 'staging-cluster', status: staging, error: staging === 'error' ? 'cred expired' : undefined },
      { name: 'prod-cluster', status: 'pending' },
      { name: 'docker-desktop', status: 'ready' },
    ],
    build: { version: 'v0.0.0-test', commit: 'testsha' },
  })

  it('keeps the CURRENT context selectable and selected even after it turns error', () => {
    // Disabling the selected option makes the browser select the next enabled one.
    const [i, setI] = createSignal<ContextsResponse>(info('pending'))
    const { container } = render(() => (
      <ContextSwitcher info={i()} current="staging-cluster" onSelect={() => {}} />
    ))
    setI(info('error'))
    flush()
    const sel = container.querySelector('select')!
    const current = [...sel.options].find((o) => o.value === 'staging-cluster')!
    expect(current.disabled).toBe(false)
    expect(current.selected).toBe(true)
    setI({ ...info('error'), contexts: info('error').contexts.map((c) => (c.name === 'prod-cluster' ? { ...c, status: 'error' as const } : c)) })
    flush()
    const prod = [...container.querySelector('select')!.options].find((o) => o.value === 'prod-cluster')!
    expect(prod.disabled).toBe(true)
  })
})
