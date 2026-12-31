// @vitest-environment jsdom
/**
 * Many applets in one thread share three slots. Which card gives its page up is main's choice (the real
 * `appletToRelease` here); the cards must not then take each other's slots back and forth, which starts pages without
 * end. Two ways into that: more cards near the screen than slots while few are on it (a short window), and a window
 * nobody sees while every slot's card is on screen.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appletToRelease, type AppletSlotHolder } from '../../src/main/applets/slots'
import { useAppletRuntime } from '../../src/renderer/components/applets/useAppletRuntime'
import type { AppletSight, AppletUiEvent } from '../../src/shared/appletRuntime'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Where = 'on screen' | 'near' | 'far'
const place = new Map<string, Where>()
interface Watch { near: boolean; node: Element; notify: (entries: unknown[]) => void; told?: boolean }
const observers = new Set<Watch>()
class FakeIntersectionObserver {
  private readonly mine: Watch[] = []
  constructor(private readonly notify: (entries: unknown[]) => void, private readonly options: { rootMargin?: string }) {}
  observe(node: Element) {
    const watch: Watch = { near: this.options.rootMargin !== undefined, node, notify: this.notify }
    this.mine.push(watch)
    observers.add(watch)
  }
  disconnect() { for (const watch of this.mine) observers.delete(watch) }
}
/** As the browser does: each observer hears only of what changed for it. */
const tellCards = () => {
  for (const watch of [...observers]) {
    const at = place.get(watch.node.id)
    const isIntersecting = at === 'on screen' || (watch.near && at === 'near')
    if (watch.told === isIntersecting) continue
    watch.told = isIntersecting
    watch.notify([{ isIntersecting }])
  }
}

/** Main's three slots. */
interface Running extends AppletSlotHolder { card: string; runtimeId: string }
let running: Running[]
let started: string[]
let listeners: Set<(event: AppletUiEvent) => void>
const release = (item: Running) => {
  running = running.filter((other) => other !== item)
  for (const listener of [...listeners]) listener({ runtimeId: item.runtimeId, type: 'released' })
}
const applets = {
  mount: async ({ appletId }: { appletId: string }) => {
    // A thread that never settles would hang the test instead of failing it.
    if (started.length > 100) return new Promise<never>(() => {})
    if (running.length >= 3) {
      const given = appletToRelease(running, { threadId: 'thread', revisionId: appletId })
      if (!given) return { busy: true as const }
      release(given)
    }
    started.push(appletId)
    const runtimeId = `${appletId}-${started.length}`
    running.push({ card: appletId, runtimeId, epoch: started.length, mount: { threadId: 'thread', revisionId: appletId } })
    return { runtimeId, src: `applet:${runtimeId}` }
  },
  sight: async ({ runtimeId, sight }: { runtimeId: string; sight: AppletSight }) => {
    const item = running.find((other) => other.runtimeId === runtimeId)
    if (item) item.parkedAt = sight === 'away' ? (item.parkedAt ?? started.length) : undefined
  },
  unmount: async ({ runtimeId }: { runtimeId: string }) => { running = running.filter((item) => item.runtimeId !== runtimeId) },
  appearance: async () => undefined,
  onEvent: (listener: (event: AppletUiEvent) => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
}

function Card({ id }: { id: string }) {
  const preview = useRef<HTMLDivElement>(null)
  useAppletRuntime(preview, { host: 'transcript', threadId: 'thread', profileId: 'profile', reference: { appletId: id, revisionId: id, sourceHash: id } as never, enabled: true, restart: 0, onInput: () => true })
  return createElement('div', { ref: preview, id })
}

let root: Root
const show = async (cards: Record<string, Where>) => {
  for (const [id, where] of Object.entries(cards)) place.set(id, where)
  await act(async () => { root.render(createElement('div', null, Object.keys(cards).map((id) => createElement(Card, { key: id, id })))) })
  await settle(tellCards)
}
const settle = (change: () => void) => act(async () => {
  change()
  await new Promise((done) => setTimeout(done, 30))
})
const windowSeen = (seen: boolean) => settle(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (seen ? 'visible' : 'hidden') })
  document.dispatchEvent(new Event('visibilitychange'))
})

beforeEach(() => {
  running = []
  started = []
  listeners = new Set()
  place.clear()
  observers.clear()
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  ;(window as unknown as { mousse: unknown }).mousse = { applets }
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(async () => {
  await windowSeen(true)
  await act(async () => root.unmount())
  document.body.innerHTML = ''
  vi.unstubAllGlobals()
})

it('with more applets near the screen than slots, each starts once and a released one waits until it is on screen', async () => {
  await show({ a: 'near', b: 'near', c: 'on screen', d: 'near', e: 'near' })
  expect(started.length).toBeLessThanOrEqual(5)
  expect(running.map((item) => item.card)).toContain('c')

  const waiting = ['a', 'b', 'd', 'e'].find((id) => !running.some((item) => item.card === id))!
  place.set(waiting, 'on screen')
  await settle(tellCards)
  expect(running.map((item) => item.card)).toEqual(expect.arrayContaining(['c', waiting]))
})

it('hiding the window and showing it again keeps every running applet, also while a fourth on screen waits', async () => {
  await show({ a: 'on screen', b: 'on screen', c: 'on screen', d: 'on screen' })
  const before = running.map((item) => item.runtimeId)
  expect(before).toHaveLength(3)
  await windowSeen(false)
  await windowSeen(true)
  expect(running.map((item) => item.runtimeId)).toEqual(before)
  expect(started).toHaveLength(3)
})
