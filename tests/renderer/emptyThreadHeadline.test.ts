// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { EmptyThreadHeading } from '../../src/renderer/components/EmptyThreadHeading'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { EMPTY_THREAD_HEADLINES, PRIVATE_THREAD_HEADLINES, daySlot, emptyThreadHeadline } from '../../src/renderer/utils/emptyThreadHeadline'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const at = (hour: number, minute = 0) => new Date(2026, 10, 6, hour, minute)

describe('the empty chat headline', () => {
  it('picks the slot by local hour', () => {
    const slots = Array.from({ length: 24 }, (_, hour) => daySlot(at(hour, 30)))
    expect(slots.map((slot, hour) => `${hour}:${slot}`)).toEqual([
      ...[0, 1, 2, 3, 4].map((hour) => `${hour}:lateNight`),
      ...[5, 6, 7, 8, 9, 10, 11].map((hour) => `${hour}:morning`),
      ...[12, 13, 14, 15, 16, 17].map((hour) => `${hour}:afternoon`),
      ...[18, 19, 20, 21, 22].map((hour) => `${hour}:evening`),
      '23:lateNight'
    ])
  })

  it.each([
    ['morning', 8],
    ['afternoon', 14],
    ['evening', 20],
    ['lateNight', 2]
  ] as const)('gives a %s line at %i:00', (slot, hour) => {
    const seeds = Array.from({ length: 40 }, (_, index) => `thread-${index}`)
    const lines = new Set(seeds.map((seed) => emptyThreadHeadline(at(hour), seed)))
    for (const line of lines) expect(EMPTY_THREAD_HEADLINES[slot]).toContain(line)
    // Different chats can get different lines.
    expect(lines.size).toBeGreaterThan(1)
  })

  it('is the same line for the same chat', () => {
    for (const seed of ['thread-a', 'thread-b', '__blank__']) {
      expect(emptyThreadHeadline(at(9, 1), seed)).toBe(emptyThreadHeadline(at(11, 59), seed))
    }
  })

  it('keeps every line short, plain and calm', () => {
    for (const line of [...Object.values(EMPTY_THREAD_HEADLINES).flat(), ...PRIVATE_THREAD_HEADLINES]) {
      expect(line.length).toBeLessThanOrEqual(40)
      expect(line).not.toContain('!')
      expect(line).toMatch(/^[\x20-\x7e]+$/)
    }
  })
})

describe('an empty chat', () => {
  let root: Root | undefined
  const original = useAppStore.getState()
  afterEach(() => {
    act(() => root?.unmount())
    document.body.innerHTML = ''
    useAppStore.setState({ activeThreadId: original.activeThreadId, threads: original.threads, composerWorkspaceDrafts: original.composerWorkspaceDrafts })
  })

  it('shows the logo and a headline', () => {
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root!.render(createElement(EmptyThreadHeading, { headline: "What's next?" })))
    expect(host.querySelector('.chat-empty-logo[role="img"][aria-label="Mousse"] svg')).not.toBeNull()
    expect(host.querySelector('h1.chat-empty-title')?.textContent).toBe("What's next?")
    expect(host.querySelector('.incognito-glasses[data-on]')).toBeNull()
  })

  it('puts sunglasses on the logo in an incognito chat, headed "Mousse, incognito", with no private tooltip', () => {
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root!.render(createElement(EmptyThreadHeading, { headline: "What's next?", incognito: true })))
    expect(host.querySelector('.chat-empty-logo[aria-label="Mousse, incognito"] .incognito-glasses[data-on]')).not.toBeNull()
    const heading = host.querySelector('h1.chat-empty-title')
    expect(heading?.textContent).toBe('Mousse, incognito')
    expect(heading?.hasAttribute('title')).toBe(false)
  })

  it('heads a new chat with Incognito on in its draft the same way', () => {
    useAppStore.setState({ activeThreadId: null, composerWorkspaceDrafts: { __blank__: { worktreeEnabled: false, localOnly: true, incognito: true } } })
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root!.render(createElement(EmptyThreadHeading, { headline: "What's next?", animate: false })))
    expect(host.querySelector('h1.chat-empty-title')?.textContent).toBe('Mousse, incognito')
    expect(host.querySelector('h1.chat-empty-title')?.hasAttribute('title')).toBe(false)
  })

  it('keeps an older private thread off the record, with its tooltip', () => {
    const at = '2026-12-14T10:00:00.000Z'
    useAppStore.setState({
      activeThreadId: 'priv',
      threads: [{ id: 'priv', name: 'Kept private', createdAt: at, updatedAt: at, order: 0, startedAt: at, localOnly: true }],
      composerWorkspaceDrafts: {}
    })
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root!.render(createElement(EmptyThreadHeading, { headline: "What's next?", animate: false })))
    expect(host.querySelector('.chat-empty-logo[aria-label="Mousse, incognito"] .incognito-glasses[data-on]')).not.toBeNull()
    const heading = host.querySelector('h1.chat-empty-title')
    expect(PRIVATE_THREAD_HEADLINES).toContain(heading?.textContent)
    expect(heading?.getAttribute('title')).toBe('Private: stays on this computer')
  })
})

describe('the headline swap', () => {
  let root: Root | undefined
  afterEach(() => {
    act(() => root?.unmount())
    document.body.innerHTML = ''
    vi.useRealTimers()
  })

  it('blurs the old line away and brings the new one in, in the same place', async () => {
    vi.useFakeTimers()
    const { AnimatedHeadline } = await import('../../src/renderer/components/AnimatedHeadline')
    const host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => root!.render(createElement(AnimatedHeadline, { text: "What's next?" })))
    expect(host.querySelector('.is-entering, .is-leaving')).toBeNull()
    act(() => root!.render(createElement(AnimatedHeadline, { text: "Off the record. What's up?" })))
    expect(host.querySelector('h1')!.getAttribute('aria-label')).toBe("Off the record. What's up?")
    expect(host.querySelector('.is-leaving')!.textContent).toBe("What's next?")
    expect(host.querySelector('.is-entering')!.textContent).toBe("Off the record. What's up?")
    act(() => { vi.advanceTimersByTime(600) })
    expect(host.querySelector('.is-leaving')).toBeNull()
  })
})
