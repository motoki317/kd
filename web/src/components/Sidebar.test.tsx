import { cleanup, fireEvent, render } from '../testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal, flush } from 'solid-js'
import Sidebar from './Sidebar'
import { CLUSTER_SCOPE, type NamespaceInfo } from '../api'

afterEach(cleanup)
// jsdom has no scrollIntoView.
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
})

const namespaces: NamespaceInfo[] = [
  { name: 'aaa', health: 'Healthy' },
  { name: 'zzz-broken', health: 'Degraded', nonReady: 3 },
  { name: 'mmm', health: 'Progressing', nonReady: 1 },
  { name: 'bbb', health: 'Healthy' },
]

const noop = () => {}

describe('Sidebar', () => {
  it('lists namespaces in stable alphabetical order regardless of health, and counts the troubled', () => {
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const order = [...container.querySelectorAll('.ns-name')].map((e) => e.textContent)
    expect(order).toEqual(['aaa', 'bbb', 'mmm', 'zzz-broken'])
    expect(container.querySelector('.ns-trouble')?.textContent).toBe('2')
    const counts = [...container.querySelectorAll('.ns-list .ns-count')].map((e) => e.textContent)
    expect(counts).toEqual(['1', '3'])
  })

  it('keeps the list on screen during a refetch (loading=true with rows already present)', () => {
    // The 15 s health poll sets `loading` for a moment.
    const [loading, setLoading] = createSignal(false)
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={loading()} failed={false} />
    ))
    const listBefore = container.querySelector('.ns-list')
    expect(listBefore).toBeTruthy()
    setLoading(true)
    flush()
    expect(container.querySelector('.sidebar-loading')).toBeNull()
    expect(container.querySelector('.ns-list')).toBe(listBefore)
    const empty = render(() => <Sidebar namespaces={[]} selected={null} onSelect={noop} loading={true} failed={false} />)
    expect(empty.container.querySelector('.sidebar-loading')).toBeTruthy()
    expect(empty.container.querySelector('.ns-list')).toBeNull()
  })

  it('makes the trouble badge a jump button when a handler is wired (a plain span otherwise)', () => {
    const plain = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    expect(plain.container.querySelector('button.ns-trouble')).toBeNull()
    expect(plain.container.querySelector('.ns-trouble')?.textContent).toBe('2')
    cleanup()

    let jumped = 0
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} onJumpToTrouble={() => (jumped += 1)} />
    ))
    const btn = container.querySelector('button.ns-trouble') as HTMLButtonElement
    expect(btn).toBeTruthy()
    expect(btn.getAttribute('aria-label')).toContain('2')
    fireEvent.click(btn)
    expect(jumped).toBe(1)
  })

  it('hides the trouble badge entirely when nothing is troubled (no empty button)', () => {
    const allHealthy: NamespaceInfo[] = [{ name: 'a', health: 'Healthy' }, { name: 'b', health: 'Healthy' }]
    const { container } = render(() => (
      <Sidebar namespaces={allHealthy} selected={null} onSelect={noop} loading={false} failed={false} onJumpToTrouble={noop} />
    ))
    expect(container.querySelector('.ns-trouble')).toBeNull()
  })

  it('marks the selected namespace with aria-current and names the nav landmark', () => {
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected="mmm" onSelect={noop} loading={false} failed={false} />
    ))
    expect(container.querySelector('nav.sidebar')?.getAttribute('aria-label')).toBe('Namespaces')
    const current = [...container.querySelectorAll('.ns-list button[aria-current="page"]')]
    expect(current.length).toBe(1)
    expect(current[0].querySelector('.ns-name')?.textContent).toBe('mmm')
  })

  it('puts the health tooltip on the whole row, not just the 8px dot (hovering the name shows it)', () => {
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const buttons = [...container.querySelectorAll('.ns-list button')] as HTMLElement[]
    expect(buttons[0].getAttribute('title')).toBe('Healthy — all resources are OK')
    const broken = buttons.find((b) => b.textContent?.includes('zzz-broken'))!
    expect(broken.getAttribute('title')).toBe('Degraded — something is broken · 3 not ready')
  })

  it('explains each health state in the dot tooltip, not just the bare enum word', () => {
    const mix: NamespaceInfo[] = [
      { name: 'crd-only', health: 'Unknown', nonReady: 4 },
      { name: 'fine', health: 'Healthy' },
    ]
    const { container } = render(() => (
      <Sidebar namespaces={mix} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const titles = [...container.querySelectorAll('.ns-list .ns-dot')].map((e) => e.getAttribute('title'))
    expect(titles[0]).toContain('Unknown')
    expect(titles[0]).toContain("can't classify")
    expect(titles[1]).toContain('Healthy')
  })

  it('renders a filled health dot for every namespace — healthy reads green, not a hollow gray ring', () => {
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const dots = [...container.querySelectorAll('.ns-list .ns-dot')] as HTMLElement[]
    expect(dots.length).toBe(namespaces.length)
    for (const d of dots) {
      expect(d.style.background).not.toBe('')
      expect(d.style.background).not.toBe('transparent')
    }
    expect(container.querySelector('.ns-dot-ok')).toBeNull()
    expect(dots[0].style.background).toBe('var(--health-healthy)')
  })

  it('counts only Degraded/Progressing in the "needs attention" badge, not Unknown/Suspended', () => {
    const mix: NamespaceInfo[] = [
      { name: 'broken', health: 'Degraded', nonReady: 2 },
      { name: 'rolling', health: 'Progressing', nonReady: 1 },
      { name: 'crd-only', health: 'Unknown', nonReady: 4 },
      { name: 'paused', health: 'Suspended', nonReady: 1 },
      { name: 'fine', health: 'Healthy' },
    ]
    const { container } = render(() => (
      <Sidebar namespaces={mix} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    expect(container.querySelector('.ns-trouble')?.textContent).toBe('2')
  })

  it('names the health state in the ns-count tooltip', () => {
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const titles = [...container.querySelectorAll('.ns-list .ns-count')].map((e) => e.getAttribute('title'))
    expect(titles).toEqual(['1 non-ready · Progressing', '3 non-ready · Degraded'])
  })

  it('colors the ns-count with the legible ink, not the vivid dot value', () => {
    // Small text needs a contrast of 4.5:1, which the vivid dot color does not reach on the light theme.
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const colors = [...container.querySelectorAll('.ns-list .ns-count')].map((e) => (e as HTMLElement).style.color)
    expect(colors).toEqual(['var(--progressing-text)', 'var(--degraded-text)'])
  })

  it('filters the list by name', async () => {
    const { container, getByPlaceholderText } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    fireEvent.input(getByPlaceholderText(/Filter/), { target: { value: 'bbb' } })
    const names = [...container.querySelectorAll('.ns-name')].map((e) => e.textContent)
    expect(names).toEqual(['bbb'])
  })

  it('trims paste whitespace in the filter, like the resource search', async () => {
    const { container, getByPlaceholderText } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    fireEvent.input(getByPlaceholderText(/Filter/), { target: { value: 'bbb ' } })
    const names = [...container.querySelectorAll('.ns-name')].map((e) => e.textContent)
    expect(names).toEqual(['bbb'])
  })

  it('shows an error message when loading failed', () => {
    const { getByText } = render(() => <Sidebar namespaces={[]} selected={null} onSelect={noop} loading={false} failed={true} />)
    expect(getByText("Couldn't load namespaces.")).toBeTruthy()
  })

  it('Enter on the filter input selects the top-of-list match', () => {
    const onSelect = vi.fn()
    const { getByPlaceholderText } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={onSelect} loading={false} failed={false} />
    ))
    const input = getByPlaceholderText(/Filter/) as HTMLInputElement
    fireEvent.input(input, { target: { value: 'bbb' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledWith('bbb')
  })

  it('ArrowDown/ArrowUp on the filter input steps through the filtered ns without blurring', () => {
    const onSelect = vi.fn()
    const list: NamespaceInfo[] = [
      { name: 'a', health: 'Healthy' },
      { name: 'b', health: 'Healthy' },
      { name: 'c', health: 'Healthy' },
    ]
    const { getByPlaceholderText } = render(() => (
      <Sidebar namespaces={list} selected="b" onSelect={onSelect} loading={false} failed={false} />
    ))
    const input = getByPlaceholderText(/Filter/) as HTMLInputElement
    input.focus()
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(onSelect).toHaveBeenLastCalledWith('c')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    // The mock does not update `selected`, so each step starts from 'b'.
    expect(onSelect).toHaveBeenLastCalledWith('a')
    expect(document.activeElement).toBe(input)
  })

  it('offers a retry button on failure when onRetry is wired', () => {
    const onRetry = vi.fn()
    const { getByText } = render(() => (
      <Sidebar namespaces={[]} selected={null} onSelect={noop} loading={false} failed={true} onRetry={onRetry} />
    ))
    fireEvent.click(getByText('retry'))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('distinguishes no namespaces visible from no filter matches', () => {
    const { container, getByText } = render(() => <Sidebar namespaces={[]} selected={null} onSelect={noop} loading={false} failed={false} />)
    expect(getByText('No namespaces visible.')).toBeTruthy()
    expect(container.querySelector('.ns-empty')?.getAttribute('role')).toBe('status')
  })

  it('announces the trouble count to screen readers, and stays silent when all-clear', () => {
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected={null} onSelect={noop} loading={false} failed={false} />
    ))
    const live = [...container.querySelectorAll('.sr-only[role="status"]')].find((e) => /attention/.test(e.textContent ?? ''))
    expect(live?.textContent).toContain('2 namespaces need attention')
    cleanup()
    const allHealthy: NamespaceInfo[] = [{ name: 'a', health: 'Healthy' }]
    const clean = render(() => <Sidebar namespaces={allHealthy} selected={null} onSelect={noop} loading={false} failed={false} />)
    const region = clean.container.querySelector('.sidebar-title .sr-only[role="status"]')
    expect(region?.textContent?.trim()).toBe('')
  })

  it('pins the [cluster] pseudo-namespace above the list and outside the filter (FR-004)', async () => {
    const withCluster: NamespaceInfo[] = [
      { name: CLUSTER_SCOPE, health: 'Degraded', nonReady: 1 },
      { name: 'aaa', health: 'Healthy' },
      { name: 'bbb', health: 'Healthy' },
    ]
    const onSelect = vi.fn()
    const { container, getByText, getByPlaceholderText } = render(() => (
      <Sidebar namespaces={withCluster} selected={null} onSelect={onSelect} loading={false} failed={false} />
    ))
    expect(getByText('[cluster]')).toBeTruthy()
    const names = [...container.querySelectorAll('.ns-name')].map((e) => e.textContent)
    expect(names[0]).toBe('[cluster]')
    expect(container.querySelector('.ns-trouble')).toBeNull()
    fireEvent.input(getByPlaceholderText(/Filter/), { target: { value: 'aaa' } })
    expect(getByText('[cluster]')).toBeTruthy()
    fireEvent.click(getByText('[cluster]'))
    expect(onSelect).toHaveBeenCalledWith(CLUSTER_SCOPE)
    const title = container.querySelector('.ns-cluster')?.getAttribute('title') ?? ''
    expect(title).toContain('outside any namespace')
    expect(title).toContain('Degraded')
  })

  it('flashes the selected row when the flash tick changes', async () => {
    const [flash, setFlash] = createSignal(0)
    const { container } = render(() => (
      <Sidebar namespaces={namespaces} selected="zzz-broken" onSelect={noop} loading={false} failed={false} flash={flash()} />
    ))
    const active = () => container.querySelector('.ns-list button.active')
    expect(active()?.textContent).toContain('zzz-broken')
    expect(active()?.classList.contains('ns-flash')).toBe(false)
    setFlash(1)
    flush()
    expect(active()?.classList.contains('ns-flash')).toBe(true)
  })
})
