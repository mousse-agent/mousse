// @vitest-environment jsdom
/**
 * Many applets in one thread: each at the screen runs, and of those away from it main keeps the last few (the real
 * `appletsToRelease` here). A card at the screen must never stay empty, and cards must never end each other's pages back
 * and forth, which starts pages without end.
 */
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { appletsToRelease, type AppletSlotHolder } from '../../src/main/applets/slots'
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

/** Main's running applets. */
interface Running extends AppletSlotHolder { card: string; runtimeId: string }
let running: Running[]
let started: string[]
let left: number
let listeners: Set<(event: AppletUiEvent) => void>
const applets = {
  mount: async ({ appletId }: { appletId: string }) => {
    // A thread that never settles would hang the test instead of failing it.
    if (started.length > 100) return new Promise<never>(() => {})
    started.push(appletId)
    const runtimeId = `${appletId}-${started.length}`
    running.push({ card: appletId, runtimeId })
    return { runtimeId, src: `applet:${runtimeId}` }
  },
  sight: async ({ runtimeId, sight }: { runtimeId: string; sight: AppletSight }) => {
    const item = running.find((other) => other.runtimeId === runtimeId)
    if (item) item.parkedAt = sight === 'away' ? (item.parkedAt ?? ++left) : undefined
    for (const spare of appletsToRelease(running, left)) {
      running = running.filter((other) => other !== spare)
      for (const listener of [...listeners]) listener({ runtimeId: spare.runtimeId, type: 'released' })
    }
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
  left = 0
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

const runningCards = () => running.map((item) => item.card).sort().join('')
/** Scrolls so that one card is on screen, its neighbours are near it and the rest far away. */
const scrollTo = (cards: string, at: number) => settle(() => {
  for (const [index, id] of [...cards].entries()) place.set(id, index === at ? 'on screen' : Math.abs(index - at) === 1 ? 'near' : 'far')
  tellCards()
})

it('every applet at the screen runs, however many, and hiding the window and showing it again ends none', async () => {
  await show({ a: 'near', b: 'on screen', c: 'on screen', d: 'on screen', e: 'on screen', f: 'on screen', g: 'near', h: 'far' })
  expect(runningCards()).toBe('abcdefg')
  await windowSeen(false)
  await windowSeen(true)
  expect(started.join('')).toBe('abcdefg')
})

it('scrolling on ends the pages left behind, but for the last few and one that was used, and going back starts them again', async () => {
  const cards = 'abcdefghij'
  await show(Object.fromEntries([...cards].map((id) => [id, 'far' as Where])))
  await scrollTo(cards, 0)
  running.find((item) => item.card === 'a')!.pressedAt = 1
  for (let at = 1; at < cards.length; at++) await scrollTo(cards, at)
  // i and j are at the screen, f, g and h left it last, and a was used.
  expect(runningCards()).toBe('afghij')
  expect(started.join('')).toBe(cards)
  for (let at = cards.length - 2; at >= 0; at--) await scrollTo(cards, at)
  expect(runningCards()).toContain('ab')
  expect(started.join('')).toBe(`${cards}edcb`)
})

it.each([
  ['left just now', { parkedAt: 100_000 }, true],
  ['left over a minute ago', { parkedAt: 30_000 }, false],
  ['left over a minute ago, but was used', { parkedAt: 30_000, pressedAt: 20_000 }, true],
  ['is at the screen', {}, true]
])('an applet that %s: kept %s', (_when, item, kept) => {
  expect(appletsToRelease([item], 100_000)).toEqual(kept ? [] : [item])
})

it('of the applets that were used, the last three used stay, whichever left the screen last', () => {
  const used = [['a', 1, 40], ['b', 2, 10], ['c', 3, 20], ['d', 4, 30]].map(([card, parkedAt, pressedAt]) => ({ card, parkedAt: Number(parkedAt), pressedAt: Number(pressedAt) }))
  expect(appletsToRelease(used, 100_000).map((item) => item.card)).toEqual(['b'])
})
