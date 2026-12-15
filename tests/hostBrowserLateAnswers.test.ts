/**
 * Answers that arrive late around a pilot page's close, on real managed Chromium against a local fixture site (skipped
 * without it, and on a worker that cannot confirm closes). The view's answer for a page is held back, the page is closed
 * meanwhile by another view, then the answer goes on: a view never shows a page that closed, and a view that chose another
 * page keeps it.
 *
 * Inputs listed: a view that names no page and one that chose A, with A's picture held back as A closes; a view that
 * chose C, with C's first answer (state or picture) held back as A, the page it last pictured, closes.
 *
 * One-shot pictures (a Show, or a view read without a watch) of A held back as the view chooses B, or as another view
 * loads a newer page in A (with and without a switch to B and back), two Shows of A either side of that load answered in
 * either order, and a live picture of the newer page: the late one never replaces the newer choice, page or picture.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { BrowserBroker } from '../src/mms/browser/BrowserBroker'
import { MmsBrowserService } from '../src/mms/browser/MmsBrowserService'
import { BrowserArtifactService } from '../src/mms/browser/BrowserArtifactService'
import { createAllowHttpPolicy } from '../src/mms/browser/defaultPorts'
import { HOST_BROWSER_SESSION_ID, HostViewSessions } from '../src/mms/browser/host/hostAdapters'
import { hostBrowserPilotFromEnv } from '../src/mms/platform/MmsProfilePlatform'
import { BotTabs } from '../src/mms/bots/browser/BotTabs'
import type { BrowserAutomationTool } from '../src/shared/browser/automation'
import type { ThreadBrowserFrameEvent } from '../src/shared/browser/threadView'
import { MANAGED_BROWSER_ROOT, ensureManagedChrome, startFixtureSite } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()
// The integration run sets this: real Chromium is then required, never skipped.
if (process.env.MOUSSE_REQUIRE_REAL_BROWSER === '1' && !chrome.ok) throw new Error(`Managed Chromium is required: ${chrome.message}`)
const profileId = '77777777-7777-4777-8777-777777777780'
const HOME = 'bot-home'
const botId = 'late-bot'
const VIEW = 'view-desk'
const CONNECTION = 'gui-window'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'mousse-host-late-'))
  const workerArtifactRoot = join(root, 'worker-artifacts')
  await mkdir(workerArtifactRoot)
  const broker = new BrowserBroker({ profileRoot: root, browserRoot: MANAGED_BROWSER_ROOT, artifactRoot: workerArtifactRoot, policy: createAllowHttpPolicy(), transport: 'in-process' })
  await broker.start()
  const site = await startFixtureSite()
  const browser = new MmsBrowserService({ profileId, profileRoot: root, workerArtifactRoot, artifacts: new BrowserArtifactService({ profileId, profileRoot: root, workerArtifactRoot }),
    installationBrowserRoot: MANAGED_BROWSER_ROOT, isBotHomeThread: (id) => id === HOME, tabWait: { timeoutMs: 0 },
    threadExists: (id) => id === HOME, createManagedBackend: () => broker,
    views: { computerName: 'Studio' }, ...hostBrowserPilotFromEnv({ MOUSSE_HOST_BROWSER_PILOT_THREADS: HOME }) })
  cleanups.push(async () => { await browser.dispose(); await broker.close(); await site.close(); await rm(root, { force: true, recursive: true }) })
  const bot = new BotTabs({ profileId, browser: () => browser, homeThread: (id) => (id === botId ? HOME : undefined), botOfHomeThread: (id) => (id === HOME ? botId : undefined), listedSettleMs: 1 })
  cleanups.push(() => bot.dispose())
  const turn = (lane: 'chat' | 'run') => {
    const started = bot.turn({ botId, activationId: `a-${lane}`, runId: `r-${lane}`, homeThreadId: HOME, lane, signal: new AbortController().signal })!
    const context = { execution: started.binding.execution, policy: started.binding.policy }
    return (tool: BrowserAutomationTool, args: Record<string, unknown>) => started.runtime.dispatch(context, tool, args)
  }
  const url = `${site.origin}/form.html`
  const chat = turn('chat')
  const a = (await chat('browser_open', { url: `${url}?a` })).observation!.tabId!
  const b = (await turn('run')('browser_open', { url: `${url}?b` })).observation!.tabId!
  const owner = browser.hostOwnerOf(HOME)!
  const safe = browser.hostTabs!.inventory({ owner, clientKey: 'check', access: 'read' }).safeTabClose
  const views = browser.views
  // Another view closes the page.
  const close = (tabId: string) => views.tab(HOME, 'other-view', { op: 'close', tabId }, 'other-window')
  return { views, chat, url, a, b, safe, close }
}

/** Holds back the first answer about `target` (a picture, or with `any` any answer) until released. */
function holdAnswer(target: string, any = false) {
  let go!: () => void
  const gate = new Promise<void>((resolve) => { go = resolve })
  let paused = false
  const next = HostViewSessions.prototype.viewerNext
  HostViewSessions.prototype.viewerNext = async function (this: HostViewSessions, ...args: Parameters<HostViewSessions['viewerNext']>) {
    const update = await next.apply(this, args)
    if (!paused && update.tabId === target && (any || update.picture)) { paused = true; await gate }
    return update
  }
  cleanups.push(async () => { go(); HostViewSessions.prototype.viewerNext = next })
  return { go, paused: () => paused }
}

const tabOf = (event: ThreadBrowserFrameEvent) => (event.frame?.pageKey ? JSON.parse(event.frame.pageKey)[0] as string : undefined)

describe.skipIf(!chrome.ok)('late answers around a pilot page\'s close', () => {
  for (const chosen of [false, true]) {
    it(`no picture of a page that closed while it was on its way (a view that ${chosen ? 'chose it' : 'names no page'})`, async () => {
      const { views, a, b, safe, close } = await setup()
      if (!safe) return
      if (chosen) await views.tab(HOME, VIEW, { op: 'show', tabId: a }, CONNECTION)
      const gate = holdAnswer(a)
      const pictures: string[] = []
      await views.watch(HOME, 'w', { width: 600, fps: 10, viewId: chosen ? VIEW : 'auto', connectionId: CONNECTION, emit: async (event) => { const tab = tabOf(event); if (tab) pictures.push(tab) } })
      try {
        await expect.poll(gate.paused, { timeout: 10_000 }).toBe(true)
        await close(a)
      } finally { gate.go() }
      await expect.poll(() => pictures.includes(b), { timeout: 10_000 }).toBe(true)
      expect(pictures).not.toContain(a)
    }, 60_000)
  }

  it('a view that chose C keeps it when the page it last pictured closes while C\'s first answer is on its way', async () => {
    const { views, chat, url, a, b, safe, close } = await setup()
    if (!safe) return
    const c = (await chat('browser_tabs', { sessionId: HOST_BROWSER_SESSION_ID, operation: 'new', url: `${url}?c` })).tab!.id
    await views.tab(HOME, VIEW, { op: 'show', tabId: a }, CONNECTION)
    const gate = holdAnswer(c, true)
    const pictures: string[] = []
    await views.watch(HOME, 'w', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => { const tab = tabOf(event); if (tab) pictures.push(tab) } })
    await expect.poll(() => pictures.includes(a), { timeout: 10_000 }).toBe(true)
    try {
      expect((await views.tab(HOME, VIEW, { op: 'show', tabId: c }, CONNECTION)).browser.tabId).toBe(c)
      await expect.poll(gate.paused, { timeout: 10_000 }).toBe(true)
      await close(a)
    } finally { gate.go() }
    await expect.poll(() => pictures.some((tab) => tab !== a), { timeout: 10_000 }).toBe(true)
    expect((await views.view(HOME, { viewId: VIEW, connectionId: CONNECTION })).tabId).toBe(c)
    expect(pictures).not.toContain(b)
  }, 60_000)
})

/** Holds back one-shot pictures of `target` (a Show, or a view read without a watch): the first, and with `again()` the next. */
function holdPictures(target: string) {
  const gates: Array<() => void> = []
  const urls: string[] = []
  let armed = 1
  const frame = HostViewSessions.prototype.frame
  HostViewSessions.prototype.frame = async function (this: HostViewSessions, ...args: Parameters<HostViewSessions['frame']>) {
    const shot = await frame.apply(this, args)
    if (shot.tabId === target && gates.length < armed) {
      urls.push(shot.navigation?.url ?? shot.url ?? '')
      await new Promise<void>((resolve) => gates.push(resolve))
    }
    return shot
  }
  const go = (index: number) => gates[index]?.()
  cleanups.push(async () => { gates.forEach((release) => release()); HostViewSessions.prototype.frame = frame })
  return { go, again: () => { armed += 1 }, held: () => gates.length, urls, all: () => gates.forEach((release) => release()) }
}

const addressOf = (frame?: { pageKey?: string }) => (frame?.pageKey ? JSON.parse(frame.pageKey)[1] as string : undefined)
const pageOf = (frame?: { pageKey?: string }) => (frame?.pageKey ? JSON.parse(frame.pageKey)[0] as string : undefined)

describe.skipIf(!chrome.ok)('a one-shot picture that arrives late', () => {
  const look = (views: MmsBrowserService['views']) => views.view(HOME, { viewId: VIEW, connectionId: CONNECTION })
  /** Another view loads `target` in `tab`, and sees it there. */
  async function load(views: MmsBrowserService['views'], tab: string, target: string) {
    await views.tab(HOME, 'nav', { op: 'show', tabId: tab }, 'nav-window')
    const { hold } = await views.hold(HOME, 'nav', { op: 'take', platform: 'other' }, 'nav-window')
    const sent = await views.send(HOME, 'nav', hold!.id, [{ seq: 1, input: { kind: 'navigate', url: target } }], 'nav-window')
    expect(sent.acks.map((ack) => ack.status)).toEqual(['applied'])
    await views.hold(HOME, 'nav', { op: 'release', holdId: hold!.id }, 'nav-window')
  }

  it('does not take a view back to A after it chose B', async () => {
    const { views, a, b } = await setup()
    const show = (tabId: string) => views.tab(HOME, VIEW, { op: 'show', tabId }, CONNECTION)
    const gate = holdPictures(a)
    const pending = show(a)
    try {
      await expect.poll(gate.held, { timeout: 10_000 }).toBe(1)
      const chose = (await show(b)).browser
      expect(chose.tabId).toBe(b)
    } finally { gate.all() }
    const late = (await pending).browser
    expect(pageOf(late.frame)).not.toBe(a)
    const now = await look(views)
    expect(now.tabId).toBe(b)
    expect(pageOf(now.tab)).toBe(b)
  }, 60_000)

  for (const away of [false, true]) {
    it(`does not undo a newer page another view loaded (${away ? 'after a switch to B and back' : 'same page'})`, async () => {
      const { views, a, b, url } = await setup()
      const show = (tabId: string) => views.tab(HOME, VIEW, { op: 'show', tabId }, CONNECTION)
      const target = `${url}?updated`
      const gate = holdPictures(a)
      const pending = show(a)
      try {
        await expect.poll(gate.held, { timeout: 10_000 }).toBe(1)
        if (away) await show(b)
        await load(views, a, target)
        // A later Show of A is not starved by the one still on its way: it lands with the new page.
        await expect.poll(async () => { const r = (await show(a)).browser; return addressOf(r.frame) === target && r.tab?.url === target }, { timeout: 10_000 }).toBe(true)
      } finally { gate.all() }
      const late = (await pending).browser
      expect(late.tab?.url).toBe(target)
      expect(addressOf(late.frame)).not.toBe(`${url}?a`)
      const now = await look(views)
      expect(now.tab?.url).toBe(target)
    }, 60_000)
  }

  for (const olderFirst of [true, false]) {
    it(`of two Shows, the newer one's picture wins (${olderFirst ? 'older' : 'newer'} answer back first)`, async () => {
      const { views, a, url } = await setup()
      const show = (tabId: string) => views.tab(HOME, VIEW, { op: 'show', tabId }, CONNECTION)
      const target = `${url}?updated`
      const gate = holdPictures(a)
      const older = show(a)
      try {
        await expect.poll(gate.held, { timeout: 10_000 }).toBe(1)
        await load(views, a, target)
        await expect.poll(async () => addressOf((await views.tab(HOME, 'nav', { op: 'show', tabId: a }, 'nav-window')).browser.frame), { timeout: 10_000 }).toBe(target)
        gate.again()
        const newer = show(a)
        await expect.poll(gate.held, { timeout: 10_000 }).toBe(2)
        expect(gate.urls).toEqual([`${url}?a`, target])
        if (olderFirst) { gate.go(0); await older; gate.go(1) } else { gate.go(1); await newer; gate.go(0) }
        const [, latest] = [(await older).browser, (await newer).browser]
        expect(latest.tab?.url).toBe(target)
        expect(addressOf(latest.frame)).toBe(target)
        const now = await look(views)
        expect(now.tab?.url).toBe(target)
        } finally { gate.all() }
    }, 60_000)
  }

  it('does not undo a live picture of a newer page', async () => {
    const { views, a, url } = await setup()
    const show = (tabId: string) => views.tab(HOME, VIEW, { op: 'show', tabId }, CONNECTION)
    const target = `${url}?updated`
    await show(a)
    const gate = holdPictures(a)
    const pending = show(a)
    const live: string[] = []
    try {
      await expect.poll(gate.held, { timeout: 10_000 }).toBe(1)
      await load(views, a, target)
      await views.watch(HOME, 'w', { width: 480, fps: 5, viewId: VIEW, connectionId: CONNECTION, emit: async (event) => { const at = addressOf(event.frame); if (at) live.push(at) } })
      await expect.poll(() => live.includes(target), { timeout: 10_000 }).toBe(true)
      await views.unwatch(HOME, 'w', CONNECTION)
    } finally { gate.all() }
    await pending
    const now = await look(views)
    expect(now.tab?.url).toBe(target)
  }, 60_000)
})
