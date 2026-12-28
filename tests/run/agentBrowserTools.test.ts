/**
 * The agent browser tools through the registry the Mousse MCP server serves, over the real profile browser transport,
 * its tab controls and the phone's control entry point, with a fake Electron host answering the transport's requests.
 * Calls act as their credential's thread and run; a person's takeover cancels pending input and pauses the tab until an
 * explicit hand-back and a fresh observation; navigation, closing, run end and host loss fence what a run saw.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentBrowser, AgentBrowserError } from '../../src/mms/browser/AgentBrowser'
import { BrowserHostTransport } from '../../src/mms/browser/BrowserHostTransport'
import { MmsWorkflowBrowser } from '../../src/mms/platform/MmsWorkflowBrowser'
import { LegacyBotBrowsers, type LegacyBotBrowserSource } from '../../src/mms/bridge/remote/legacyBotBrowser'
import { parseBrowserHostControlParams, type BrowserHostDownstreamMessage, type BrowserHostInput, type BrowserHostLiveTab } from '../../src/shared/browserHostTransport'
import type { BrowserThreadFacts } from '../../src/shared/nativeBrowser'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { scheduledReceiptId, webhookOccurrenceKey } from '../../src/mms/scheduled/ScheduledJobStore'

// A 1×1 PNG: the picture the fake host captures.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/** Electron main as the transport sees it: live tabs, and requests answered on the next turn (or held). */
function fakeHost(transport: BrowserHostTransport, options: { holdList?: boolean; failForget?: boolean } = {}) {
  const tabs: BrowserHostLiveTab[] = []
  const inputs: Array<{ tabId: string; documentVersion: number; input: BrowserHostInput; signIn?: string }> = []
  const opened: unknown[] = []
  const cancels: string[] = []
  const closed: string[] = []
  const forgotten: unknown[] = []
  let listRelease: (() => void) | undefined
  // What reached the app, in order: an erase and an open of the same browser.
  const events: string[] = []
  let listGate: Promise<void> | undefined = options.holdList ? new Promise((resolve) => { listRelease = resolve }) : undefined
  let forgetGate: Promise<void> | undefined
  let captureGate: Promise<void> | undefined
  /** Tabs whose picture is being taken: a hidden one takes no input meanwhile, as Electron main has it. */
  const taking = new Set<string>()
  let readGate: Promise<void> | undefined
  const downloads = new Map<string, import('../../src/shared/browserHostTransport').BrowserHostDownloads>()
  const pageText = new Map<string, { text: string; truncated?: boolean }>()
  /** Tabs whose page objects to being left (unsaved input). */
  const unsaved = new Set<string>()
  const went: string[] = []
  /** Pages asked for stay on their way (`pendingUrl`) until `arrive`. */
  let slow = false
  const show = (tab: BrowserHostLiveTab, url: string) => Object.assign(tab, { url, pendingUrl: undefined, loading: false, documentVersion: tab.documentVersion + 1, pageCount: tab.pageCount + 1 })
  let captureError: { code: string; message: string } | undefined
  let captureOverride: ((tab: BrowserHostLiveTab) => Partial<import('../../src/shared/browserHostTransport').BrowserHostFrame>) | undefined
  let captureCount = 0
  let captureObserveFlags: Array<boolean> = []
  let readCount = 0
  let openGate: Promise<void> | undefined
  let holdInput: (() => void) | undefined
  let held: Promise<void> | undefined
  const lifetime = new AbortController()
  let next = 0
  const { hostSessionId: attachedAs } = transport.attach({
    connectionId: 'main', profileId: 'p1', profileEpoch: 1, lifetime: lifetime.signal,
    emit: async (message: BrowserHostDownstreamMessage) => {
      if (message.kind === 'target') return
      if (message.kind === 'cancel') {
        cancels.push(message.requestId)
        return
      }
      const { hostSessionId, requestId } = message
      const ok = (result: unknown) => transport.respond('main', 'p1', 1, { hostSessionId, requestId, ok: true, result } as never)
      const fail = (code: string, text: string) => transport.respond('main', 'p1', 1, { hostSessionId, requestId, ok: false, error: { code, message: text } } as never)
      await Promise.resolve()
      switch (message.op) {
        case 'listTabs':
          if (listGate) await listGate
          ok({ tabs: tabs.map((tab) => ({ ...tab })) })
          return
        case 'openTab': {
          if (openGate) await openGate
          opened.push(message.params)
          events.push(`open ${message.params.threadId}`)
          const tab: BrowserHostLiveTab = { id: `tab-${++next}`, threadId: message.params.threadId, url: message.params.url ?? '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: message.params.openedBy, pageCount: 1 }
          tabs.push(tab)
          ok({ tab: { ...tab } })
          return
        }
        case 'captureFrame': {
          captureCount += 1
          captureObserveFlags.push(message.params.observe === true)
          taking.add(message.params.tabId)
          if (captureGate) await captureGate
          taking.delete(message.params.tabId)
          const tab = tabs.find((entry) => entry.id === message.params.tabId)
          if (!tab) return fail('invalid_request', 'No such tab')
          if (captureError) return fail(captureError.code, captureError.message)
          const refused = downloads.get(tab.id)
          const read = message.params.observe ? pageText.get(tab.id) : undefined
          ok({ frame: {
            tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion,
            mimeType: 'image/png', data: PNG, width: 200, height: 100,
            ...(message.params.observe ? { url: tab.url, title: tab.title, loading: tab.loading, ...(tab.pendingUrl ? { pendingUrl: tab.pendingUrl } : {}) } : {}),
            ...(read ? { text: read.text, ...(read.truncated ? { textTruncated: true } : {}) } : {}),
            ...(refused ? { downloads: refused } : {}),
            ...(message.params.observe && captureOverride ? captureOverride(tab) : {})
          } })
          return
        }
        case 'readPage': {
          readCount += 1
          const tab = tabs.find((entry) => entry.id === message.params.tabId)
          const reading = tab?.documentVersion
          if (readGate) await readGate
          if (!tab || !tabs.includes(tab)) return fail('invalid_request', 'No such tab')
          // As Electron main does: a read of a page that was left meanwhile is thrown away.
          if (tab.documentVersion !== reading) return fail('stale_document', 'The page changed')
          const refused = downloads.get(tab.id)
          const read = pageText.get(tab.id)
          ok({ page: {
            tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion,
            url: tab.url,
            ...(tab.pendingUrl ? { pendingUrl: tab.pendingUrl } : {}),
            title: tab.title,
            loading: tab.loading,
            text: read?.text ?? '',
            ...(read?.truncated ? { textTruncated: true } : {}),
            ...(refused ? { downloads: refused } : {})
          } })
          return
        }
        case 'navigate': {
          const { tabId, to, documentVersion } = message.params
          const tab = tabs.find((entry) => entry.id === tabId)
          if (tab?.documentVersion !== documentVersion) return fail('stale_document', 'The page changed')
          const left = !unsaved.has(tabId)
          if (left && 'url' in to) {
            went.push(`${tabId} ${to.url}`)
            if (slow) Object.assign(tab, { pendingUrl: to.url, loading: true })
            else show(tab, to.url)
          }
          ok({ navigated: { tabId, left } })
          return
        }
        case 'closeTab': {
          closed.push(message.params.tabId)
          const index = tabs.findIndex((entry) => entry.id === message.params.tabId)
          if (index >= 0) tabs.splice(index, 1)
          ok({ closed: { tabId: message.params.tabId } })
          return
        }
        case 'forgetSession': {
          if (forgetGate) await forgetGate
          const { session } = message.params
          if (options.failForget && message.params.erase) return fail('erase_failed', 'The browser data could not be erased')
          forgotten.push(message.params)
          events.push(`${message.params.erase ? 'erase' : 'close'} ${session.kind === 'bot' ? session.botId : session.threadId}`)
          ok({ forgotten: { tabs: 0 } })
          return
        }
        case 'sendInput': {
          const tab = tabs.find((entry) => entry.id === message.params.tabId)
          if (!tab || tab.documentVersion !== message.params.documentVersion) return fail('stale_document', 'The page changed')
          if (taking.has(tab.id)) return fail('busy', 'Capture in progress')
          if (held) await held
          // As Electron main does: a cancelled input is never dispatched.
          if (cancels.includes(requestId)) return
          inputs.push({ tabId: tab.id, documentVersion: message.params.documentVersion, input: message.params.input, ...(message.params.signIn ? { signIn: message.params.signIn } : {}) })
          const dl = downloads.get(tab.id)
          ok({ input: { tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion, ...(dl ? { downloads: dl } : {}) } })
        }
      }
    }
  })
  let openRelease: (() => void) | undefined
  let forgetRelease: (() => void) | undefined
  let captureRelease: (() => void) | undefined
  let readRelease: (() => void) | undefined
  return {
    tabs, inputs, opened, cancels, closed, went, unsaved, forgotten, downloads, pageText, lifetime, events, hostSessionId: attachedAs,
    captureCount: () => captureCount,
    captureObserveFlags: () => captureObserveFlags,
    readCount: () => readCount,
    setCaptureError: (error?: { code: string; message: string }) => { captureError = error },
    setCaptureOverride: (fn?: (tab: BrowserHostLiveTab) => Partial<import('../../src/shared/browserHostTransport').BrowserHostFrame>) => { captureOverride = fn },
    releaseList: () => { listRelease?.(); listGate = undefined },
    holdForget: () => { forgetGate = new Promise((resolve) => { forgetRelease = resolve }) },
    releaseForget: () => { forgetRelease?.(); forgetGate = undefined },
    holdCapture: () => { captureGate = new Promise((resolve) => { captureRelease = resolve }) },
    releaseCapture: () => { captureRelease?.(); captureGate = undefined },
    holdRead: () => { readGate = new Promise((resolve) => { readRelease = resolve }) },
    releaseRead: () => { readRelease?.(); readGate = undefined },
    holdOpen: () => { openGate = new Promise((resolve) => { openRelease = resolve }) },
    releaseOpen: () => { openRelease?.(); openGate = undefined },
    navigate: (id: string) => { const tab = tabs.find((entry) => entry.id === id)!; show(tab, tab.url) },
    loadSlowly: () => { slow = true },
    arrive: (id: string) => { const tab = tabs.find((entry) => entry.id === id)!; show(tab, tab.pendingUrl!) },
    close: (id: string) => { tabs.splice(tabs.findIndex((tab) => tab.id === id), 1) },
    hold: () => { held = new Promise((resolve) => { holdInput = resolve }) },
    release: () => { holdInput?.(); held = undefined }
  }
}

/** A tab on the host that no agent opened. */
const tabOf = (threadId: string, id: string, url = ''): BrowserHostLiveTab =>
  ({ id, threadId, url, title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1 })

/** A phone's control of a bot's tabs (`bots.browser.hold` and `bots.browser.tab`) over the same transport. */
function phone(transport: BrowserHostTransport, owns: (threadId: string) => boolean) {
  const node = 'phone'
  const source: LegacyBotBrowserSource = {
    controls: transport.controls,
    list: (signal) => transport.listTabs({ signal }),
    owns: (_botId, threadId) => owns(threadId),
    input: (threadId, tabId, version, input, signal) => transport.sendInput(threadId, tabId, version, input, { signal }),
    capture: (threadId, tabId, signal) => transport.captureFrame(threadId, tabId, { signal }),
    close: (threadId, tabId, signal) => transport.closeTab(threadId, tabId, { signal })
  }
  const views = new LegacyBotBrowsers({ source: () => source, bot: () => undefined })
  let holdId = ''
  const show = (tabId: string) => views.tab(node, 'bot', 'v1', { op: 'show', tabId })
  return {
    take: async (tabId: string) => {
      await show(tabId)
      const { browser, hold } = await views.hold(node, 'bot', 'v1', { op: 'take' })
      holdId = hold!.id
      return browser
    },
    release: async () => (await views.hold(node, 'bot', 'v1', { op: 'release', holdId })).browser,
    close: async (tabId: string) => (await views.tab(node, 'bot', 'v1', { op: 'close', tabId })).browser
  }
}

describe('agent browser tools', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const setup = async (options: { readOnlyTurn?: boolean; readOnlyChild?: boolean; toolImages?: boolean; threads?: Record<string, BrowserThreadFacts>; onPersonClosed?: (event: { threadId: string; tabId: string; runId: string }) => void } = {}) => {
    fx = delegationFixture()
    const threads: Record<string, BrowserThreadFacts> = options.threads ?? {
      parent: { id: 'parent' },
      other: { id: 'other' },
      'bot-home': { id: 'bot-home', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot-run': { id: 'bot-run', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot-run-2': { id: 'bot-run-2', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot-private': { id: 'bot-private', botOwned: true, localOnly: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot2-home': { id: 'bot2-home', botOwned: true, ownerBot: { botId: 'bot-2', homeThreadId: 'bot2-home' } },
      remote: { id: 'remote', node: 'laptop' }
    }
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] })
    // One saved sign-in password, for example.com; any other name is refused as the vault refuses it.
    const used: string[] = []
    const browser = new AgentBrowser({
      host: transport,
      onPersonClosed: options.onPersonClosed,
      signInSecrets: {
        resolve: ({ name }) => {
          if (name !== 'SITE_PW') throw new AgentBrowserError('refused', `You have no secret named ${name}.`)
          return { value: 'hunter2-secret', origin: 'https://example.com', used: () => used.push(name) }
        }
      },
      botThread: (threadId) => threads[threadId]?.ownerBot !== undefined
    })
    const host = fakeHost(transport)
    await transport.whenReconciled()
    const fake = fakeAppToolHost({ browser: () => browser, ...(options.readOnlyChild ? { readOnlyThread: () => true } : {}) })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    const runs = new Map<string, string>()
    const start = async (threadId: string, webhook = false) => {
      const run = webhook
        ? await (async () => {
            const sent = await fx!.engine.dispatch({ kind: 'send', starter: 'local', threadId, clientRequestId: scheduledReceiptId('job-1', webhookOccurrenceKey('delivery-1')), source: 'schedule' })
            if (sent.status !== 'accepted') throw new Error('send rejected')
            fx!.engine.markStarting(sent.runId)
            return fx!.engine.markRunning(sent.runId)
          })()
        : await fx!.runningRun(threadId)
      runs.set(threadId, run.runId)
      turns.register(appTurn({
        threadId, runId: run.runId, toolImages: options.toolImages ?? true,
        ...(options.readOnlyTurn ? { mode: 'reviewer', modeFacts: { readOnly: true, agent: false, build: false } } : {})
      }))
      return run.runId
    }
    const call = (threadId: string, name: string, args: Record<string, unknown> = {}) =>
      registry.call(name, args, request({ threadId, runId: runs.get(threadId)! }))
    const ok = async (threadId: string, name: string, args: Record<string, unknown> = {}) => {
      const outcome = await call(threadId, name, args)
      if (outcome.isError) throw new Error(outcome.text)
      return { ...JSON.parse(outcome.text) as Record<string, any>, images: outcome.images }
    }
    const end = (threadId: string) => {
      const runId = runs.get(threadId)!
      fx!.finish(runId)
      browser.runEnded(runId)
    }
    return { transport, browser, host, call, ok, start, end, runs, used, threads }
  }

  it('opens a tab with no window, lists it, observes a picture and acts at its pixels', async () => {
    const { ok, start, host, browser } = await setup()
    await start('parent')
    const targets: Array<[string, string | null]> = []
    browser.onTargetChanged((thread, tab) => targets.push([thread, tab]))
    const { tab } = await ok('parent', 'browser_open', { url: 'https://example.org/' })
    expect(host.opened).toEqual([{ threadId: 'parent', session: { kind: 'thread' }, openedBy: 'agent', url: 'https://example.org/' }])
    expect(tab).toMatchObject({ id: 'tab-1', url: 'https://example.org/', holder: 'you', target: true })
    expect(browser.target('parent')).toBe('tab-1')
    expect(targets).toEqual([['parent', 'tab-1']])
    expect((await ok('parent', 'browser_tabs')).tabs).toEqual([expect.objectContaining({ id: 'tab-1', holder: 'you', target: true })])

    const seen = await ok('parent', 'browser_observe')
    expect(seen).toMatchObject({ actionable: true, width: 200, height: 100, tab: { id: 'tab-1' } })
    expect(seen.images).toEqual([{ data: PNG, mimeType: 'image/png' }])
    await ok('parent', 'browser_act', { action: 'click', x: 100, y: 25 })
    await ok('parent', 'browser_act', { action: 'scroll', deltaY: 300 })
    await ok('parent', 'browser_act', { action: 'type', text: 'hello' })
    await ok('parent', 'browser_act', { action: 'key', key: 'Enter' })
    expect(host.inputs).toEqual([
      { tabId: 'tab-1', documentVersion: 1, input: { kind: 'click', x: 0.5, y: 0.25 } },
      { tabId: 'tab-1', documentVersion: 1, input: { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 300 } },
      { tabId: 'tab-1', documentVersion: 1, input: { kind: 'text', text: 'hello' } },
      { tabId: 'tab-1', documentVersion: 1, input: { kind: 'key', key: 'Enter' } }
    ])
  })

  describe('which tab an address opens in, and which close', () => {
    const LEASE = 'bl_desktopwindowpage1'
    /** The person at the desktop app: their click or key in a page (`used`), and its Take over and Give back buttons. */
    const desk = (at: Awaited<ReturnType<typeof setup>>, op: 'used' | 'take' | 'release', threadId: string, tabId: string, documentVersion = at.host.tabs.find((tab) => tab.id === tabId)!.documentVersion) =>
      at.transport.desktopControl('main', 'p1', 1, parseBrowserHostControlParams({ hostSessionId: at.host.hostSessionId, lease: LEASE, op, threadId, tabId, documentVersion,
        ...(op === 'used' ? {} : { epoch: at.transport.controls.get(tabId)!.current.epoch }) })!)
    const uses = (at: Awaited<ReturnType<typeof setup>>, threadId: string, tabId: string, documentVersion?: number) => desk(at, 'used', threadId, tabId, documentVersion)
    const settled = () => new Promise((resolve) => setTimeout(resolve, 10))
    const ids = (host: { tabs: BrowserHostLiveTab[] }) => host.tabs.map((tab) => tab.id)
    /** One piece of work of its own, from its first call to its end and what that closes. */
    const works = async (at: Awaited<ReturnType<typeof setup>>, threadId: string, work: () => Promise<unknown>) => {
      await at.start(threadId)
      await work()
      at.end(threadId)
      await settled()
    }

    it('five sites in one run share one tab, and each open shows its page', async () => {
      const { ok, start, host } = await setup()
      await start('parent')
      for (const n of [1, 2, 3, 4, 5]) {
        const seen = await ok('parent', 'browser_open', { url: `https://site${n}.example/` })
        expect(seen).toMatchObject({ actionable: true, tab: { id: 'tab-1', url: `https://site${n}.example/`, holder: 'you', target: true } })
        expect(seen.note).toBeUndefined()
      }
      expect(ids(host)).toEqual(['tab-1'])
      // The picture it came with is enough to act on.
      await ok('parent', 'browser_act', { action: 'click', x: 1, y: 1 })
    })

    it.each([true, false])('looks again when the page moves on just while it is looked at (pictures: %s)', async (toolImages) => {
      const { ok, start, host } = await setup({ toolImages })
      await start('parent')
      await ok('parent', 'browser_open', { url: 'https://one.example/' })
      const looks = () => host.captureCount() + host.readCount()
      const before = looks()
      host.holdCapture()
      host.holdRead()
      const next = ok('parent', 'browser_open', { url: 'https://two.example/' })
      await vi.waitFor(() => expect(looks()).toBeGreaterThan(before))
      host.navigate('tab-1')
      host.pageText.set('tab-1', { text: 'Two' })
      host.releaseCapture()
      host.releaseRead()
      expect(await next).toMatchObject({ actionable: toolImages, text: 'Two', tab: { url: 'https://two.example/' } })
    })

    it('never answers with the page it replaces, and says when the new one is still on its way', async () => {
      const { ok, call, start, host, browser } = await setup()
      await start('parent')
      await ok('parent', 'browser_open', { url: 'https://one.example/' })
      host.loadSlowly()
      const next = ok('parent', 'browser_open', { url: 'https://two.example/' })
      await vi.waitFor(() => expect(host.tabs[0]!.pendingUrl).toBe('https://two.example/'))
      await settled()
      host.arrive('tab-1')
      expect(await next).toMatchObject({ actionable: true, tab: { url: 'https://two.example/' } })

      vi.useFakeTimers()
      try {
        const never = call('parent', 'browser_open', { url: 'https://three.example/' })
        await vi.advanceTimersByTimeAsync(9_000)
        const seen = JSON.parse((await never).text)
        expect(seen).toMatchObject({ actionable: false, tab: { pendingUrl: 'https://three.example/' }, note: expect.stringMatching(/not come up yet/) })
        expect(seen.text).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
      expect(browser.target('parent')).toBe('tab-1')
    })

    it('opens while a device is taking its own picture of the tab', async () => {
      const { ok, start, host, transport } = await setup()
      await start('parent')
      await ok('parent', 'browser_open', { url: 'https://one.example/' })
      host.holdCapture()
      const watching = transport.captureFrame('parent', 'tab-1')
      const next = ok('parent', 'browser_open', { url: 'https://two.example/' })
      await settled()
      host.releaseCapture()
      await watching
      expect(await next).toMatchObject({ actionable: true, tab: { id: 'tab-1', url: 'https://two.example/' } })
    })

    it('opens beside the page when asked, and past four of them over the one left longest ago', async () => {
      const { ok, start, host } = await setup()
      await start('parent')
      for (const n of [1, 2, 3, 4]) await ok('parent', 'browser_open', { url: `https://site${n}.example/`, newTab: true })
      expect(ids(host)).toEqual(['tab-1', 'tab-2', 'tab-3', 'tab-4'])
      await ok('parent', 'browser_observe', { tabId: 'tab-1' })
      await ok('parent', 'browser_act', { action: 'click', x: 1, y: 1 })
      const fifth = await ok('parent', 'browser_open', { url: 'https://site5.example/', newTab: true })
      expect(fifth).toMatchObject({ tab: { id: 'tab-2', url: 'https://site5.example/' }, note: expect.stringMatching(/place of your oldest page/) })
      expect(host.tabs).toHaveLength(4)
    })

    it('every session of a workflow keeps the page its later steps name, past four too, and is refused when the browser is full', async () => {
      const { browser, host } = await setup()
      const { adapter } = new MmsWorkflowBrowser(() => browser, () => ({ enabled: true, enabledTools: ['browser_open', 'browser_observe', 'browser_act'] }))
      const step = async (nodeType: string, input: Record<string, unknown>) => (await adapter.invoke({
        nodeType, input, config: {}, context: { profileId: 'p1', threadId: 'parent', runId: 'workflow' } as never, policy: {} as never,
        signal: new AbortController().signal, idempotencyKey: 'step'
      })).output as Record<string, any>
      const session = (n: number) => step('browser-session', { url: `https://site${n}.example/` })
      for (let n = 1; n <= 5; n++) expect(await session(n)).toMatchObject({ tabId: `tab-${n}`, url: `https://site${n}.example/` })
      expect(await step('browser-observe', { tabId: 'tab-1' })).toMatchObject({ actionable: true, tab: { id: 'tab-1', url: 'https://site1.example/' } })
      await step('browser-action', { tabId: 'tab-1', action: 'click', x: 1, y: 1 })
      expect(host.inputs).toEqual([expect.objectContaining({ tabId: 'tab-1', documentVersion: 1 })])

      for (let n = 6; n <= 12; n++) await session(n)
      await expect(session(13)).rejects.toThrow(/12 tabs are open/)
      expect(host.tabs.map((tab) => tab.url)).toEqual(Array.from({ length: 12 }, (_, n) => `https://site${n + 1}.example/`))
    })

    it("opens sent together go one after another, each over the last one's page", async () => {
      const { ok, start, host } = await setup()
      await start('parent')
      const seen = await Promise.all([1, 2, 3].map((n) => ok('parent', 'browser_open', { url: `https://site${n}.example/` })))
      expect(seen.map(({ tab }) => [tab.id, tab.url])).toEqual([1, 2, 3].map((n) => ['tab-1', `https://site${n}.example/`]))
      expect(ids(host)).toEqual(['tab-1'])
    })

    it("two runs at once never load over or close each other's tabs", async () => {
      const at = await setup()
      const { ok, start, end, host } = at
      await start('bot-run')
      await start('bot-run-2')
      await ok('bot-run', 'browser_open', { url: 'https://a.example/' })
      await ok('bot-run-2', 'browser_open', { url: 'https://b.example/' })
      await ok('bot-run-2', 'browser_tabs', { select: 'tab-1' })
      expect((await ok('bot-run-2', 'browser_open', { url: 'https://c.example/' })).tab.id).toBe('tab-3')
      end('bot-run')
      await settled()
      end('bot-run-2')
      await settled()
      expect(ids(host)).toEqual(['tab-1', 'tab-2', 'tab-3'])
      // Work that starts after both of them ended leaves only its own.
      await works(at, 'bot-home', () => ok('bot-home', 'browser_open', { url: 'https://d.example/' }))
      expect(ids(host)).toEqual(['tab-4'])
    })

    it('ten runs of a bot leave one tab, the last one, and a run that did not browse closes nothing', async () => {
      const at = await setup()
      for (let n = 1; n <= 10; n++) await works(at, 'bot-run', async () => {
        const seen = await at.ok('bot-run', 'browser_open', { url: `https://day${n}.example/` })
        expect(at.host.tabs.length).toBeLessThanOrEqual(2)
        expect(seen.tab.id).toBe(`tab-${n}`)
      })
      expect(ids(at.host)).toEqual(['tab-10'])
      await works(at, 'bot-home', () => at.ok('bot-home', 'browser_tabs'))
      expect(ids(at.host)).toEqual(['tab-10'])
    })

    it('ten runs that type in a page that never loads another leave one tab', async () => {
      const at = await setup()
      for (let n = 1; n <= 10; n++) await works(at, 'bot-run', async () => {
        await at.ok('bot-run', 'browser_open', { url: 'https://app.example/' })
        await at.ok('bot-run', 'browser_act', { action: 'type', text: 'hello' })
      })
      expect(ids(at.host)).toEqual(['tab-10'])
    })

    it("an agent's half-filled form stays through lookups that leave nothing typed, and is not loaded over", async () => {
      const at = await setup()
      await works(at, 'bot-run', async () => {
        await at.ok('bot-run', 'browser_open', { url: 'https://form.example/' })
        await at.ok('bot-run', 'browser_act', { action: 'type', text: 'half of it' })
        const beside = await at.ok('bot-run', 'browser_open', { url: 'https://lookup.example/' })
        expect(beside).toMatchObject({ tab: { id: 'tab-2' }, note: expect.stringMatching(/typed there.*tab tab-1 stays/) })
      })
      for (const n of [3, 4]) {
        await works(at, 'bot-run', () => at.ok('bot-run', 'browser_open', { url: `https://lookup${n}.example/` }))
        expect(ids(at.host)).toEqual(['tab-1', `tab-${n}`])
      }
      // Sent: its next page is an ordinary one.
      at.host.navigate('tab-1')
      await works(at, 'bot-run', () => at.ok('bot-run', 'browser_open', { url: 'https://later.example/' }))
      expect(ids(at.host)).toEqual(['tab-5'])
    })

    it('a page a person used stays: a handed-back form is neither loaded over nor closed, until it moves on', async () => {
      const at = await setup()
      await at.start('bot-run')
      await at.ok('bot-run', 'browser_open', { url: 'https://form.example/' })
      await desk(at, 'take', 'bot-home', 'tab-1')
      await desk(at, 'release', 'bot-home', 'tab-1')
      // The agent goes on in it, and looks something up beside it.
      await at.ok('bot-run', 'browser_observe')
      await at.ok('bot-run', 'browser_act', { action: 'click', x: 1, y: 1 })
      const seen = await at.ok('bot-run', 'browser_open', { url: 'https://lookup.example/' })
      expect(seen).toMatchObject({ tab: { id: 'tab-2' }, note: expect.stringMatching(/a person used that page/) })
      expect(refusalOf(await at.call('bot-run', 'browser_tabs', { close: 'tab-1' }))?.message).toMatch(/a person used that page/)
      at.end('bot-run')
      await settled()
      await works(at, 'bot-run', () => at.ok('bot-run', 'browser_open', { url: 'https://lookup.example/2' }))
      expect(ids(at.host)).toEqual(['tab-1', 'tab-3'])
      expect(at.host.tabs[0]!.url).toBe('https://form.example/')

      // The agent sends the form: what comes up is the agent's, and closes as its other pages do.
      await works(at, 'bot-run', async () => {
        await at.ok('bot-run', 'browser_observe', { tabId: 'tab-1' })
        await at.ok('bot-run', 'browser_act', { action: 'key', key: 'Enter' })
        at.host.navigate('tab-1')
        await at.ok('bot-run', 'browser_observe')
      })
      await works(at, 'bot-run', () => at.ok('bot-run', 'browser_open', { url: 'https://lookup.example/3' }))
      expect(ids(at.host)).toEqual(['tab-4'])
    })

    it("a person's click or key in a free page takes it, and in one an agent has only keeps it", async () => {
      const at = await setup()
      const { ok, start, end, host, transport } = at
      const state = (id: string) => transport.controls.get(id)!.current
      await start('parent')
      await ok('parent', 'browser_open', { url: 'https://one.example/' })
      const epoch = state('tab-1').epoch
      await uses(at, 'parent', 'tab-1')
      expect(state('tab-1')).toMatchObject({ kind: 'agent', epoch })
      expect((await ok('parent', 'browser_open', { url: 'https://two.example/' })).tab.id).toBe('tab-2')
      end('parent')
      await settled()
      // Free now: the person has it, and the next run works beside it.
      await uses(at, 'parent', 'tab-2')
      expect(state('tab-2')).toMatchObject({ kind: 'human', interrupted: null })
      await start('parent')
      expect(await ok('parent', 'browser_observe', { tabId: 'tab-2' })).toMatchObject({ actionable: false, tab: { holder: 'person' } })
      expect((await ok('parent', 'browser_open', { url: 'https://three.example/' })).tab.id).toBe('tab-3')
      end('parent')
      await settled()
      expect(ids(host)).toEqual(['tab-1', 'tab-2', 'tab-3'])
      // One said of a page that is gone by now says nothing of the new one.
      host.navigate('tab-3')
      await expect(uses(at, 'parent', 'tab-3', host.tabs[2]!.documentVersion - 1)).rejects.toMatchObject({ code: 'conflict' })
      expect(state('tab-3').kind).toBe('idle')
      expect(transport.controls.get('tab-3')!.page.touched).toBe(false)
    })

    it('a message gives back only the tab a person used on their own, which the agent then starts from', async () => {
      const at = await setup()
      const { ok, start, host, browser, transport } = at
      host.tabs.push(tabOf('parent', 'desk', 'https://mine.example/'), tabOf('other', 'theirs'))
      await transport.listTabs()
      await uses(at, 'parent', 'desk')
      await uses(at, 'other', 'theirs')
      expect(browser.target('parent')).toBe('desk')
      browser.personWrote((threadId) => threadId === 'parent')
      expect(transport.controls.get('desk')?.current.kind).toBe('idle')
      expect(transport.controls.get('theirs')?.current.kind).toBe('human')
      await start('parent')
      // "Do this here": it acts there, and still opens nothing over it.
      expect(await ok('parent', 'browser_observe')).toMatchObject({ actionable: true, tab: { id: 'desk' } })
      expect(await ok('parent', 'browser_open', { url: 'https://two.example/' })).toMatchObject({ tab: { id: 'tab-1' }, note: expect.stringMatching(/a person opened it/) })
      // Taken from the agent at work: a message halfway through a password never gives it back.
      const person = phone(transport, (thread) => thread === 'parent')
      await person.take('tab-1')
      browser.personWrote((threadId) => threadId === 'parent')
      expect(transport.controls.get('tab-1')?.current.kind).toBe('human')
      // The agent at work keeps its own tab, whatever the person clicks meanwhile.
      await uses(at, 'parent', 'desk')
      expect(browser.target('parent')).toBe('tab-1')
    })

    it('keeps a page that objects to being left, and opens the address beside it', async () => {
      const at = await setup()
      await works(at, 'bot-run', async () => {
        await at.ok('bot-run', 'browser_open', { url: 'https://draft.example/' })
        at.host.unsaved.add('tab-1')
        const seen = await at.ok('bot-run', 'browser_open', { url: 'https://next.example/' })
        expect(seen).toMatchObject({ actionable: true, tab: { id: 'tab-2', url: 'https://next.example/' }, note: expect.stringMatching(/tab tab-1 stays/) })
      })
      await works(at, 'bot-run', () => at.ok('bot-run', 'browser_open', { url: 'https://later.example/' }))
      expect(ids(at.host)).toEqual(['tab-1', 'tab-3'])
      expect(at.host.tabs[0]!.url).toBe('https://draft.example/')
    })

    it('leaves a page on screen, one a device watches and one that waits for a person', async () => {
      const at = await setup()
      const { ok, host, transport, browser, runs } = at
      const lookup = (n: number) => works(at, 'bot-run', () => ok('bot-run', 'browser_open', { url: `https://lookup${n}.example/` }))
      await lookup(1)
      host.tabs[0]!.onScreen = true
      await lookup(2)
      expect(ids(host)).toEqual(['tab-1', 'tab-2'])
      host.tabs[0]!.onScreen = undefined
      await transport.captureFrame('bot-home', 'tab-2')
      await lookup(3)
      expect(ids(host)).toEqual(['tab-2', 'tab-3'])

      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000)
      try {
        await at.start('bot-run-2')
        const waiting = browser.requestHuman({ threadId: 'bot-run-2', runId: runs.get('bot-run-2')! }, 'tab-3', 'Sign in', new AbortController().signal)
        await vi.waitFor(() => expect(transport.askOf('tab-3')).toBeTruthy())
        await lookup(4)
        // Watched no more: closed. Asked: still there, and what a run beside it left too.
        expect(ids(host)).toEqual(['tab-3', 'tab-4'])
        at.end('bot-run-2')
        await expect(waiting).rejects.toThrow()
      } finally {
        now.mockRestore()
      }
    })

    it('takes a tab a page opened with it, but leaves a sign-in window of another tab and what a person opened', async () => {
      const at = await setup()
      await works(at, 'bot-run', async () => {
        await at.ok('bot-run', 'browser_open', { url: 'https://site.example/' })
        at.host.tabs.push({ ...tabOf('bot-home', 'popup', 'https://site.example/more'), openedBy: 'agent', openerId: 'tab-1' },
          { ...tabOf('bot-home', 'sign-in', 'https://accounts.example/'), openedBy: 'agent', openerId: 'tab-1', tied: true },
          tabOf('bot-home', 'mine', 'https://mine.example/'))
        await at.ok('bot-run', 'browser_tabs', { select: 'popup' })
        expect((await at.ok('bot-run', 'browser_open', { url: 'https://next.example/' })).tab.id).toBe('popup')
      })
      await works(at, 'bot-run', () => at.ok('bot-run', 'browser_open', { url: 'https://later.example/' }))
      expect(ids(at.host)).toEqual(['sign-in', 'mine', 'tab-2'])
    })

    it("closes one of the agent's own tabs when asked, even with what it typed, and none of a person's or another run's", async () => {
      const at = await setup()
      const { ok, call, start, host } = at
      host.tabs.push(tabOf('bot-home', 'mine'))
      await start('bot-run')
      await start('bot-run-2')
      await ok('bot-run', 'browser_open', { url: 'https://one.example/' })
      await ok('bot-run', 'browser_act', { action: 'type', text: 'x' })
      await ok('bot-run-2', 'browser_open', { url: 'https://two.example/' })
      const tabs = (await ok('bot-run', 'browser_tabs', { close: 'tab-1' })).tabs as Array<{ id: string }>
      expect(tabs.map((tab) => tab.id)).toEqual(['mine', 'tab-2'])
      expect(refusalOf(await call('bot-run', 'browser_tabs', { close: 'mine' }))?.message).toMatch(/a person opened it/)
      expect(refusalOf(await call('bot-run', 'browser_tabs', { close: 'tab-2' }))?.message).toMatch(/Another run/)
      expect(host.closed).toEqual(['tab-1'])
    })

    it('a turn that only reads closes nothing', async () => {
      const { call, start, host } = await setup({ readOnlyTurn: true })
      host.tabs.push({ ...tabOf('parent', 'left'), openedBy: 'agent' })
      await start('parent')
      expect(refusalOf(await call('parent', 'browser_tabs', { close: 'left' }))?.message).toMatch(/only reads/)
      expect(host.closed).toEqual([])
    })

    it('at twelve tabs of agents closes what earlier runs left, and when all are kept says why each is', async () => {
      const at = await setup()
      const { ok, call, start, host } = at
      for (let n = 1; n <= 12; n++) host.tabs.push({ ...tabOf('parent', `left-${n}`), openedBy: 'agent' })
      host.tabs.push(tabOf('parent', 'mine'))
      await start('parent')
      expect((await ok('parent', 'browser_open', { url: 'https://one.example/' })).tab.id).toBe('tab-1')
      expect(ids(host)).toEqual(['mine', 'tab-1'])
      for (let n = 2; n <= 12; n++) {
        host.tabs.push({ ...tabOf('parent', `kept-${n}`), openedBy: 'agent' })
        await at.transport.listTabs()
        await uses(at, 'parent', `kept-${n}`)
      }
      const refused = refusalOf(await call('parent', 'browser_open', { url: 'https://two.example/', newTab: true }))
      expect(refused).toMatchObject({ refused: { code: 'conflict' }, message: expect.stringMatching(/12 tabs are open.*browser_tabs \(close\).*tab-1 .*in use.*kept-2 \(blank\): a person used that page/) })
      expect(host.tabs).toHaveLength(13)
    })

    it('a person closing what an agent left, or their own tab, starts no turn', async () => {
      const notified: unknown[] = []
      const at = await setup({ onPersonClosed: (event) => notified.push(event) })
      await works(at, 'parent', () => at.ok('parent', 'browser_open', { url: 'https://one.example/' }))
      at.transport.notifyPersonClosed('parent', 'tab-1')
      expect(at.browser.target('parent')).toBeNull()
      expect(notified).toEqual([])
    })
  })

  it('refuses acting before observing, outside the picture, on bad input and after navigation, sending nothing', async () => {
    const { ok, call, start, host } = await setup()
    await start('parent')
    host.tabs.push(tabOf('parent', 'desk'))
    await ok('parent', 'browser_open')
    expect(refusalOf(await call('parent', 'browser_act', { tabId: 'desk', action: 'click', x: 1, y: 1 }))?.message).toMatch(/Observe the tab/)
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 201, y: 1 }))?.refused.code).toBe('invalid_arguments')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'key', key: 'F12' }))?.refused.code).toBe('invalid_arguments')
    expect(refusalOf(await call('parent', 'browser_open', { url: 'file:///etc/passwd' }))?.refused.code).toBe('invalid_arguments')
    host.navigate('tab-1')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 1, y: 1 }))?.message).toMatch(/Observe it again/)
    // The refusal used up the picture: the next action needs a fresh one too.
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 1, y: 1 }))?.message).toMatch(/Observe the tab/)
    expect(host.inputs).toEqual([])
    await ok('parent', 'browser_observe')
    await ok('parent', 'browser_act', { action: 'click', x: 1, y: 1 })
    expect(host.inputs).toEqual([expect.objectContaining({ documentVersion: 2 })])
  })

  it('answers an input that landed and loaded a new page (Enter on a form), though a list read meanwhile saw the new page', async () => {
    const { ok, call, start, host, transport } = await setup()
    await start('parent')
    await ok('parent', 'browser_open')
    await ok('parent', 'browser_observe')
    host.hold()
    const pending = call('parent', 'browser_act', { action: 'key', key: 'Enter' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    // The form sent: the page moves on while the key is still on its way, and a phone's list read notices it.
    host.navigate('tab-1')
    await transport.listTabs()
    host.release()
    expect(refusalOf(await pending)).toBeUndefined()
    expect(host.cancels).toEqual([])
    expect(host.inputs).toEqual([expect.objectContaining({ input: { kind: 'key', key: 'Enter' } })])
    // The run sees the new page before it acts again.
    expect(refusalOf(await call('parent', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/Observe/)
  })

  it('lets a person on another device close one of the bot’s tabs (#3170), never one another person holds', async () => {
    const { ok, start, host, transport } = await setup()
    await start('bot-home')
    await ok('bot-home', 'browser_open')
    await ok('bot-home', 'browser_open', { newTab: true })
    const person = phone(transport, (thread) => thread === 'bot-home')
    const other = phone(transport, (thread) => thread === 'bot-home')
    expect(await other.take('tab-2')).toMatchObject({ holder: 'this-view' })
    await expect(person.close('tab-2')).rejects.toMatchObject({ details: { reason: 'held_elsewhere' } })
    expect(await person.close('tab-1')).toMatchObject({ tabs: [{ id: 'tab-2' }] })
    expect(host.closed).toEqual(['tab-1'])
  })

  it('shares bot tabs across authorized runs under the home owner while keeping other threads, bots and private threads isolated', async () => {
    const { ok, call, start, end, host, transport, threads } = await setup()
    await start('parent')
    await start('other')
    await start('bot-home')
    await start('bot-run')
    await start('bot-run-2')
    await start('bot-private')
    await start('bot2-home')

    // Independent thread tab and user-opened bot home tab.
    await ok('parent', 'browser_open', { url: 'https://parent.example/' })
    host.tabs.push({ id: 'user-a', threadId: 'bot-home', url: 'https://user.example/', title: 'Draft A', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1 })
    // bot-run opens tab B: owned under bot-home so the owner panel sees it immediately.
    await ok('bot-run', 'browser_open', { url: 'https://bot.example/b' })
    expect(host.opened[1]).toEqual({ threadId: 'bot-home', session: { kind: 'bot', botId: 'bot' }, openedBy: 'agent', url: 'https://bot.example/b' })

    // Listing does not claim idle user-opened tab A; bot-home and bot-run-2 see both A and B.
    const listedByRun2 = (await ok('bot-run-2', 'browser_tabs')).tabs as Array<{ id: string; holder: string }>
    expect(listedByRun2.map((t) => [t.id, t.holder])).toEqual([['user-a', 'free'], ['tab-2', 'another_run']])
    expect(transport.controls.get('user-a')?.current.kind).toBe('idle')

    // Concurrent run cannot seize tab B while bot-run holds it.
    expect((await ok('bot-run-2', 'browser_observe', { tabId: 'tab-2' })).actionable).toBe(false)
    // Ending bot-run frees tab B without closing it; a fresh run continues on B.
    end('bot-run')
    expect(host.tabs.some((t) => t.id === 'tab-2')).toBe(true)
    expect((await ok('bot-run-2', 'browser_observe', { tabId: 'tab-2' })).actionable).toBe(true)
    // bot-run-2 can also reuse user-opened tab A in the same bot browser.
    expect((await ok('bot-run-2', 'browser_observe', { tabId: 'user-a' })).actionable).toBe(true)

    // Independent threads, another bot, and private (localOnly) bot threads stay isolated.
    for (const isolated of ['other', 'bot2-home', 'bot-private']) {
      expect((await ok(isolated, 'browser_tabs')).tabs).toEqual([])
      expect(refusalOf(await call(isolated, 'browser_observe', { tabId: 'tab-2' }))?.message).toMatch(/closed/)
      expect(refusalOf(await call(isolated, 'browser_act', { tabId: 'tab-2', action: 'key', key: 'Enter' }))?.message).toMatch(/Observe/)
    }
    expect(refusalOf(await call('parent', 'browser_tabs', { select: 'tab-2' }))?.message).toMatch(/No such tab/)
    // Private bot thread opens under its own threadId, never bot-home.
    await ok('bot-private', 'browser_open', { url: 'https://private.example/' })
    expect(host.opened[2]).toEqual({ threadId: 'bot-private', session: { kind: 'bot', botId: 'bot' }, openedBy: 'agent', url: 'https://private.example/' })
    expect(((await ok('bot-home', 'browser_tabs')).tabs as Array<{ id: string }>).some((t) => t.id === 'tab-3')).toBe(false)

    // Per-call check on captureFrame, readPage, and sendInput rejects private, unrelated, and revoked/archived callers even with the shared tab's threadId.
    host.pageText.set('tab-2', { text: 'Shared bot page text' })
    expect((await transport.readPage('bot-home', 'tab-2', { callerThreadId: 'bot-run-2' })).text).toBe('Shared bot page text')
    for (const isolated of ['other', 'bot2-home', 'bot-private']) {
      await expect(transport.readPage('bot-home', 'tab-2', { callerThreadId: isolated })).rejects.toMatchObject({ code: 'unauthorized_thread' })
      await expect(transport.captureFrame('bot-home', 'tab-2', { observe: true, callerThreadId: isolated })).rejects.toMatchObject({ code: 'unauthorized_thread' })
    }
    threads['bot-run-2'] = { id: 'bot-run-2', botOwned: true, archivedAt: '2026-12-21T00:00:00.000Z', ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } }
    await expect(transport.captureFrame('bot-home', 'tab-2', { callerThreadId: 'bot-run-2' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(transport.readPage('bot-home', 'tab-2', { callerThreadId: 'bot-run-2' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
    await expect(transport.sendInput('bot-home', 'tab-2', 1, { kind: 'key', key: 'Enter' }, { callerThreadId: 'bot-run-2' })).rejects.toMatchObject({ code: 'unauthorized_thread' })
    expect(host.inputs).toEqual([])
  })

  it('allows authorized bot work to read shared home tabs in text-only mode and refuses delivery when revoked mid-flight', async () => {
    const { ok, call, start, host, transport, threads } = await setup({ toolImages: false })
    await start('bot-home')
    await start('bot-run-2')
    await start('bot-private')
    await start('other')
    host.tabs.push({ id: 'home-tab', threadId: 'bot-home', url: 'https://bot.example/home', title: 'Home', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1 })
    host.pageText.set('home-tab', { text: 'Home visible text' })

    const observed = await ok('bot-run-2', 'browser_observe', { tabId: 'home-tab' })
    expect(observed).toMatchObject({ text: 'Home visible text', imageStatus: 'unavailable', actionable: false })
    expect(refusalOf(await call('bot-private', 'browser_observe', { tabId: 'home-tab' }))?.message).toMatch(/closed/)
    expect(refusalOf(await call('other', 'browser_observe', { tabId: 'home-tab' }))?.message).toMatch(/closed/)

    // Revoking the caller while readPage or captureFrame is in flight blocks delivery of text and image bytes.
    host.holdRead()
    const pendingRead = transport.readPage('bot-home', 'home-tab', { callerThreadId: 'bot-run-2' })
    await Promise.resolve()
    threads['bot-run-2'] = { id: 'bot-run-2', botOwned: true, archivedAt: '2026-12-21T00:00:00.000Z', ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } }
    host.releaseRead()
    await expect(pendingRead).rejects.toMatchObject({ code: 'unauthorized_thread' })

    threads['bot-run-2'] = { id: 'bot-run-2', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } }
    host.holdCapture()
    const pendingCapture = transport.captureFrame('bot-home', 'home-tab', { observe: true, callerThreadId: 'bot-run-2' })
    await Promise.resolve()
    threads['bot-run-2'] = { id: 'bot-run-2', botOwned: true, localOnly: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } }
    host.releaseCapture()
    await expect(pendingCapture).rejects.toMatchObject({ code: 'unauthorized_thread' })
  })

  it('propagates unauthorized_thread from capture-failure readPage fallback', async () => {
    const { call, start, host, threads } = await setup({ toolImages: true })
    await start('bot-home')
    await start('bot-run-2')
    host.tabs.push({ id: 'home-tab', threadId: 'bot-home', url: 'https://bot.example/home', title: 'Home', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1 })
    host.setCaptureError({ code: 'empty_frame', message: 'Empty frame' })
    host.holdRead()
    const pending = call('bot-run-2', 'browser_observe', { tabId: 'home-tab' })
    for (let i = 0; i < 10 && host.readCount() === 0; i++) await new Promise((r) => setTimeout(r, 10))
    expect(host.readCount()).toBe(1)
    threads['bot-run-2'] = { id: 'bot-run-2', botOwned: true, archivedAt: '2026-12-21T00:00:00.000Z', ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } }
    host.releaseRead()
    expect(refusalOf(await pending)?.message).toMatch(/archived thread has no browser/i)
  })

  it('explicit close of a shared bot tab notifies the actual consuming run', async () => {
    const notified: Array<{ threadId: string; tabId: string; runId: string }> = []
    const { ok, start, end, transport, runs, browser } = await setup({ onPersonClosed: (event) => notified.push(event) })
    await start('bot-home')
    await start('bot-run')
    await start('bot-run-2')
    await ok('bot-run', 'browser_open', { url: 'https://bot.example/shared' })
    end('bot-run')
    // A fresh run now holds the tab; bot-run ended with its target still pointing at it.
    await ok('bot-run-2', 'browser_observe', { tabId: 'tab-1' })
    const run2Id = runs.get('bot-run-2')!
    await transport.desktopControl('main', 'p1', 1, {
      hostSessionId: (transport as unknown as { active: { hostSessionId: string } }).active.hostSessionId,
      lease: 'bl_desktopwindowpage1',
      op: 'closed',
      threadId: 'bot-home',
      tabId: 'tab-1'
    })
    expect(browser.target('bot-run')).toBeNull()
    expect(browser.target('bot-run-2')).toBeNull()
    expect(notified).toEqual([{ threadId: 'bot-run-2', tabId: 'tab-1', runId: run2Id }])
  })

  it('a thread of another computer has no browser here', async () => {
    const { call, start } = await setup()
    await start('remote')
    expect(refusalOf(await call('remote', 'browser_open'))).toMatchObject({ refused: { code: 'scope_denied', message: expect.stringMatching(/another computer/) } })
  })

  it('looks and acts while a device watches: each waits for the picture on its way, and a takeover meanwhile sends nothing', async () => {
    const { ok, call, start, host, transport } = await setup()
    await start('bot-home')
    await ok('bot-home', 'browser_open')
    await ok('bot-home', 'browser_observe')
    // The device's next picture of the tab is on its way when the agent calls.
    const during = async (name: string, args: Record<string, unknown> = {}) => {
      host.holdCapture()
      const picture = transport.captureFrame('bot-home', 'tab-1')
      const answer = call('bot-home', name, args)
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { picture, answer }
    }
    const act = { action: 'key', key: 'Enter' }

    const look = await during('browser_observe')
    host.releaseCapture()
    expect(JSON.parse((await look.answer).text)).toMatchObject({ actionable: true, imageStatus: 'ok' })
    await expect(look.picture).resolves.toMatchObject({ tabId: 'tab-1' })

    const press = await during('browser_act', act)
    expect(host.inputs).toEqual([])
    host.releaseCapture()
    expect(refusalOf(await press.answer)).toBeUndefined()
    expect(host.inputs).toEqual([expect.objectContaining({ input: { kind: 'key', key: 'Enter' } })])
    await press.picture

    const late = await during('browser_act', act)
    await phone(transport, (thread) => thread === 'bot-home').take('tab-1')
    expect(refusalOf(await late.answer)?.message).toMatch(/taken over/)
    host.releaseCapture()
    await late.picture
    expect(host.inputs).toHaveLength(1)
  })

  it('a person\'s takeover cancels pending input and pauses the tab until hand-back and a fresh observation', async () => {
    const { ok, call, start, host, transport } = await setup()
    await start('bot-home')
    await ok('bot-home', 'browser_open')
    await ok('bot-home', 'browser_observe')
    const person = phone(transport, (thread) => thread === 'bot-home')

    host.hold()
    const pending = call('bot-home', 'browser_act', { action: 'type', text: 'secret' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(await person.take('tab-1')).toMatchObject({ holder: 'this-view' })
    expect(refusalOf(await pending)).toMatchObject({ refused: { code: 'conflict', retry: 'later', message: expect.stringMatching(/taken over/) } })
    expect(host.cancels).toHaveLength(1)
    host.release()

    expect(refusalOf(await call('bot-home', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/Observe the tab/)
    expect(await ok('bot-home', 'browser_observe')).toMatchObject({ actionable: false, tab: { holder: 'person' }, note: expect.stringMatching(/taken over/) })
    expect(refusalOf(await call('bot-home', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/Observe the tab/)

    expect(await person.release()).toMatchObject({ holder: 'bot' })
    expect((await ok('bot-home', 'browser_tabs')).tabs).toEqual([expect.objectContaining({ holder: 'you' })])
    // The hand-back changed the tab: the run looks again before it acts.
    expect(await ok('bot-home', 'browser_observe')).toMatchObject({ actionable: true })
    const before = host.inputs.length
    await ok('bot-home', 'browser_act', { action: 'key', key: 'Enter' })
    expect(host.inputs.slice(before)).toEqual([expect.objectContaining({ input: { kind: 'key', key: 'Enter' } })])
    expect(host.inputs.some((entry) => entry.input.kind === 'text')).toBe(false)
  })

  it('a person who leaves keeps the tab paused; the run\'s end then frees it for the next run', async () => {
    const { ok, start, end, transport } = await setup()
    await start('bot-home')
    await ok('bot-home', 'browser_open')
    // A window of the desktop app, gone with the tab in hand.
    const window = new AbortController()
    const control = transport.controls.get('tab-1')!
    control.takeOver(window.signal, control.current.epoch)
    window.abort()
    expect(transport.controls.get('tab-1')?.current.kind).toBe('paused')
    expect(await ok('bot-home', 'browser_observe')).toMatchObject({ actionable: false, tab: { holder: 'paused' } })
    end('bot-home')
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
    await start('bot-home')
    expect(await ok('bot-home', 'browser_observe')).toMatchObject({ actionable: true, tab: { holder: 'you' } })
  })

  it('a hand-back after the run ended goes to no one, and an ended run\'s late calls do nothing', async () => {
    const { ok, start, end, transport, browser, runs } = await setup()
    await start('bot-home')
    await ok('bot-home', 'browser_open')
    const person = phone(transport, (thread) => thread === 'bot-home')
    await person.take('tab-1')
    const runId = runs.get('bot-home')!
    end('bot-home')
    await person.release()
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
    await expect(browser.observe({ threadId: 'bot-home', runId }, undefined, { mayAct: true, signal: new AbortController().signal })).rejects.toThrow(/ended/)
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
  })

  it('a tab its run stopped waiting for closes again, so tabs of ended runs never pile up', async () => {
    const { start, host, browser, runs } = await setup()
    await start('parent')
    const runId = runs.get('parent')!
    host.holdOpen()
    const opening = browser.open({ threadId: 'parent', runId }, 'https://example.com/', { signal: new AbortController().signal })
    await new Promise((resolve) => setTimeout(resolve, 0))
    browser.runEnded(runId)
    host.releaseOpen()
    await expect(opening).rejects.toThrow(/cancelled/)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(host.closed).toEqual(['tab-1'])
    expect(host.tabs).toEqual([])
  })

  it("types a saved sign-in password only in a bot's own browser, for its site, and never answers it back", async () => {
    const { call, ok, start, host, used } = await setup()
    await start('bot-home')
    await ok('bot-home', 'browser_open')
    await ok('bot-home', 'browser_observe')
    const typed = await call('bot-home', 'browser_act', { action: 'type', secret: 'SITE_PW' })
    expect(typed.isError).toBeFalsy()
    expect(typed.text).not.toContain('hunter2')
    // The value goes to the browser alone, with the one site it may be typed on.
    expect(host.inputs.at(-1)).toEqual({ tabId: 'tab-1', documentVersion: 1, input: { kind: 'text', text: 'hunter2-secret' }, signIn: 'https://example.com' })
    expect(used).toEqual(['SITE_PW'])
    // A secret the thread may not use, and text with a secret, send nothing.
    const sent = host.inputs.length
    const unknown = await call('bot-home', 'browser_act', { action: 'type', secret: 'OTHER' })
    expect(unknown).toMatchObject({ isError: true })
    expect(unknown.text).toContain('OTHER')
    expect((await call('bot-home', 'browser_act', { action: 'type', secret: 'SITE_PW', text: 'x' })).isError).toBe(true)
    // Outside a bot's own browser a saved password is never typed.
    await start('parent')
    await ok('parent', 'browser_open')
    await ok('parent', 'browser_observe')
    const elsewhere = await call('parent', 'browser_act', { action: 'type', secret: 'SITE_PW' })
    expect(elsewhere.isError).toBe(true)
    expect(elsewhere.text).toMatch(/bot's own browser/)
    expect(host.inputs.length).toBe(sent)
    expect(used).toEqual(['SITE_PW'])
  })

  it('tells the agent once of a saved or cancelled download in observe or act', async () => {
    const { ok, start, host } = await setup()
    await start('parent')
    await ok('parent', 'browser_open')
    expect((await ok('parent', 'browser_observe')).note).toBeUndefined()
    host.downloads.set('tab-1', { count: 1, last: 'statement.pdf', status: 'saved', path: '/tmp/bot-files/downloads/statement.pdf', size: 1234 })
    expect((await ok('parent', 'browser_observe')).note).toMatch(/Downloaded statement\.pdf to \/tmp\/bot-files\/downloads\/statement\.pdf \(1234 bytes\)/)
    expect((await ok('parent', 'browser_observe')).note).toBeUndefined()
    host.downloads.set('tab-1', { count: 2, last: 'report.pdf', status: 'cancelled', error: 'The download folder is unavailable.' })
    expect((await ok('parent', 'browser_act', { action: 'click', x: 10, y: 10 })).note).toMatch(/download \(report\.pdf\).*cancelled.*folder is unavailable/)
    expect((await ok('parent', 'browser_observe')).note).toBeUndefined()
  })

  it('a closed tab fences the run and clears the target; a lost host makes the browser unavailable', async () => {
    const { ok, call, start, host, browser } = await setup()
    await start('parent')
    await ok('parent', 'browser_open')
    await ok('parent', 'browser_observe')
    host.close('tab-1')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/closed/)
    expect(browser.target('parent')).toBeNull()
    host.lifetime.abort()
    expect(refusalOf(await call('parent', 'browser_open'))?.refused.code).toBe('unavailable')
    expect(host.inputs).toEqual([])
  })

  it('a turn that only reads observes without claiming and cannot open or act', async () => {
    const { ok, call, start, host, transport } = await setup({ readOnlyTurn: true })
    await start('parent')
    // A person's tab in the thread, opened from the desktop.
    host.tabs.push({ id: 'desk', threadId: 'parent', url: '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1 })
    expect(refusalOf(await call('parent', 'browser_open'))?.message).toMatch(/only reads/)
    expect(await ok('parent', 'browser_observe', { tabId: 'desk' })).toMatchObject({ actionable: false, note: 'This turn only reads pages.' })
    expect(transport.controls.get('desk')?.current.kind).toBe('idle')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/only reads/)
  })

  it('a read-only subagent is refused the acting tools before they run', async () => {
    const { call, start, host } = await setup({ readOnlyChild: true })
    await start('parent')
    expect(refusalOf(await call('parent', 'browser_open'))?.code).toBe('mousse_read_only')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'key', key: 'Enter' }))?.code).toBe('mousse_read_only')
    expect(host.opened).toEqual([])
  })

  it('work a webhook started never drives the browser', async () => {
    const { call, start, host } = await setup()
    await start('parent', true)
    for (const name of ['browser_open', 'browser_tabs', 'browser_observe', 'browser_request_human'])
      expect(refusalOf(await call('parent', name))?.code).toBe('started_by_webhook')
    expect(host.opened).toEqual([])
  })

  it('a model without image input gets visible text, no picture, actionable false, and cannot blind-click', async () => {
    const { ok, call, start, host, transport } = await setup({ toolImages: false })
    await start('parent')
    host.tabs.push({ id: 'desk', threadId: 'parent', url: 'https://example.org/', title: 'Example', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: 'person', pageCount: 1 })
    host.pageText.set('desk', { text: 'Welcome to Example', truncated: false })
    const seen = await ok('parent', 'browser_observe', { tabId: 'desk' })
    expect(seen).toMatchObject({
      text: 'Welcome to Example',
      imageStatus: 'unavailable',
      actionable: false,
      picture: expect.stringMatching(/cannot read images/),
      note: expect.stringMatching(/pixel clicks and acting.*disabled/i)
    })
    expect(seen.images).toBeUndefined()
    expect(seen.width).toBeUndefined()
    expect(host.captureCount()).toBe(0)
    expect(host.readCount()).toBe(1)
    expect(transport.controls.get('desk')?.current.kind).toBe('idle')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 10, y: 10 }))?.message).toMatch(/Observe the tab/)
    expect(host.inputs).toEqual([])
  })

  it('reports pendingUrl separately while loading and distinguishes capture timeout, empty, changed and failed states', async () => {
    const { ok, call, start, host } = await setup()
    await start('parent')
    await ok('parent', 'browser_open', { url: 'https://example.org/start' })
    const tab = host.tabs[0]!
    tab.loading = true
    tab.pendingUrl = 'https://example.org/slow'
    host.pageText.set(tab.id, { text: 'Still on start page', truncated: true })

    const loading = await ok('parent', 'browser_observe')
    expect(loading).toMatchObject({
      actionable: true,
      imageStatus: 'ok',
      text: 'Still on start page',
      textTruncated: true,
      tab: { url: 'https://example.org/start', pendingUrl: 'https://example.org/slow', loading: true },
      note: expect.stringMatching(/Navigation to https:\/\/example\.org\/slow is still pending/)
    })

    // Once navigation commits, stale pendingUrl is gone and observe: true was sent on agent captures.
    tab.url = 'https://example.org/slow'
    tab.pendingUrl = undefined
    tab.loading = false
    const settled = await ok('parent', 'browser_observe')
    expect(settled.tab.pendingUrl).toBeUndefined()
    expect(settled.tab.loading).toBe(false)
    expect(host.captureObserveFlags()).toEqual([true, true, true])

    // Each capture failure uses typed error codes (not message matching), falls back to visible text, and refuses acting.
    const cases: Array<[string, string, string, RegExp]> = [
      ['timeout', 'arbitrary text', 'timeout', /Timed out/],
      ['empty_frame', 'arbitrary text', 'empty', /empty picture/],
      ['stale_document', 'arbitrary text', 'changed', /page changed/],
      ['host_error', 'arbitrary text', 'failed', /Could not capture/]
    ]
    for (const [code, message, expectedStatus, expectedNote] of cases) {
      host.setCaptureError({ code, message })
      const failed = await ok('parent', 'browser_observe')
      expect(failed).toMatchObject({
        imageStatus: expectedStatus,
        actionable: false,
        text: 'Still on start page',
        textTruncated: true,
        note: expect.stringMatching(expectedNote)
      })
      expect(failed.images).toBeUndefined()
      expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 10, y: 10 }))?.message).toMatch(/Observe the tab/)
    }
    host.setCaptureError(undefined)
    expect(host.inputs).toEqual([])
  })

  it('uses fresh url and title from an agent frame after navigation redirect while keeping document fences', async () => {
    const { ok, call, start, host } = await setup()
    await start('parent')
    await ok('parent', 'browser_open', { url: 'https://example.org/start' })
    const tab = host.tabs[0]!
    tab.title = 'Start'
    tab.loading = true
    tab.pendingUrl = 'https://example.org/jump'

    // Simulate waitForContent finishing a redirect while captureFrame runs: fresh url/title/text and bumped documentVersion.
    host.setCaptureOverride(() => ({
      documentVersion: tab.documentVersion + 1,
      url: 'https://example.org/landed',
      title: 'Landed',
      loading: false,
      pendingUrl: undefined,
      text: 'Arrived at landed page'
    }))
    const redirected = await ok('parent', 'browser_observe')
    expect(redirected).toMatchObject({
      tab: { url: 'https://example.org/landed', title: 'Landed', loading: false },
      text: 'Arrived at landed page',
      imageStatus: 'ok',
      actionable: false,
      note: expect.stringMatching(/page changed/i)
    })
    expect(redirected.tab.pendingUrl).toBeUndefined()
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 10, y: 10 }))?.message).toMatch(/Observe the tab/)
    host.setCaptureOverride(undefined)
  })

  it('marks the tab asked, exposes the ask text, waits until resumed, and invalidates stale observations', async () => {
    const { ok, call, start, transport } = await setup()
    await start('parent')
    await ok('parent', 'browser_open')
    await ok('parent', 'browser_observe')
    let resolved = false
    const waiting = call('parent', 'browser_request_human', { reason: 'Solve the captcha' }).then((result) => {
      resolved = true
      return result
    })
    await vi.waitFor(() => expect(transport.askOf('tab-1')?.asks).toBe('Solve the captcha'))
    expect(resolved).toBe(false)
    const listed = await ok('parent', 'browser_tabs')
    expect((listed.tabs as Array<{ id: string; holder: string; asks?: string }>)[0]).toMatchObject({
      id: 'tab-1',
      holder: 'asked',
      asks: 'Solve the captcha'
    })
    const described = transport.describeControl('tab-1', transport.controls.get('tab-1')!)
    expect(described).toMatchObject({ tabId: 'tab-1', holder: 'asked', asks: 'Solve the captcha' })

    transport.controls.get('tab-1')!.resume(described.epoch)
    expect(transport.controls.get('tab-1')!.current.kind).toBe('agent')
    const outcome = await waiting
    expect(outcome.isError).toBeUndefined()
    expect(JSON.parse(outcome.text)).toMatchObject({ tabId: 'tab-1', status: 'resumed' })
    // Must observe again before acting after a human handoff.
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 10, y: 10 }))?.refused.code).toBe('conflict')
  })

  it('survives navigation while waiting and fails cleanly when a person closes the tab', async () => {
    const { ok, call, start, host, transport } = await setup()
    await start('parent')
    await ok('parent', 'browser_open')
    const waiting = call('parent', 'browser_request_human', { reason: 'Tap 2FA on your phone' })
    await vi.waitFor(() => expect(transport.askOf('tab-1')?.asks).toBe('Tap 2FA on your phone'))
    const tab = host.tabs.find((entry) => entry.id === 'tab-1')!
    tab.documentVersion += 1
    transport.controls.reconcile(host.tabs)
    expect(transport.askOf('tab-1')?.asks).toBe('Tap 2FA on your phone')
    host.close('tab-1')
    transport.controls.reconcile(host.tabs)
    const outcome = await waiting
    expect(refusalOf(outcome)?.message).toMatch(/closed/)
  })

  it('parks a handoff ask across provider timeouts and run end without releasing it or blocking other tabs', async () => {
    const parked: Array<{ tabId: string; askId: string; reason: string; runId: string }> = []
    const ended: Array<{ tabId: string; askId: string; outcome: string }> = []
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => ({ id }) })
    const browser = new AgentBrowser({
      host: transport,
      parkHumanAsk: (ask) => {
        parked.push({ tabId: ask.tabId, askId: ask.askId, reason: ask.reason, runId: ask.runId })
        return ask.askId
      },
      onParkedAskEnded: (event) => ended.push(event)
    })
    const host = fakeHost(transport)
    await transport.whenReconciled()

    // Open two tabs on run 1, observe tab-1 so it has a cached screenshot.
    const ac = new AbortController()
    const run1 = { threadId: 'parent', runId: 'run-1' }
    await browser.open(run1, 'https://example.org/one', { signal: ac.signal })
    await browser.open(run1, 'https://example.org/two', { newTab: true, signal: ac.signal })
    await browser.observe(run1, 'tab-1', { mayAct: true, signal: ac.signal })

    // Requesting human help on tab-1 returns immediately (does not hold provider call open across 180s).
    const res = await browser.requestHuman(run1, 'tab-1', 'Solve the captcha', ac.signal)
    expect(res).toMatchObject({ tabId: 'tab-1', status: 'waiting_for_human', askId: expect.stringMatching(/^ask_/) })
    expect(parked).toEqual([{ tabId: 'tab-1', askId: (res as { askId: string }).askId, reason: 'Solve the captcha', runId: 'run-1' }])
    const askId = (res as { askId: string }).askId

    // Stale screenshot is gone: acting before resuming is refused.
    await expect(browser.act(run1, 'tab-1', { kind: 'click', x: 10, y: 10 }, ac.signal)).rejects.toMatchObject({ code: 'observe_first' })

    // Simulating provider timeout abort + first dispatch ending keeps tab-1 parked, while releasing tab-2.
    ac.abort()
    browser.runEnded('run-1')
    expect(transport.controls.get('tab-1')?.current).toMatchObject({ kind: 'asked', askId })
    expect(transport.controls.get('tab-2')?.current.kind).toBe('idle')
    expect(ended).toEqual([])

    // Handing the tab back without a Resume keeps the ask open.
    const person = new AbortController()
    const control1 = transport.controls.get('tab-1')!
    control1.takeOver(person.signal, control1.current.epoch)
    control1.handBack(person.signal, control1.current.epoch)
    expect(transport.controls.get('tab-1')?.current).toMatchObject({ kind: 'asked', askId })

    // Done succeeds exactly once, also while a person holds tab-1, and leaves it idle so the resumed run must observe fresh.
    control1.takeOver(person.signal, control1.current.epoch)
    expect(browser.endParkedAsk('tab-1', askId, true)).toBe(true)
    expect(browser.endParkedAsk('tab-1', askId, true)).toBe(false)
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
    const run2 = { threadId: 'parent', runId: 'run-2' }
    await expect(browser.act(run2, 'tab-1', { kind: 'click', x: 10, y: 10 }, new AbortController().signal)).rejects.toMatchObject({ code: 'observe_first' })
    await browser.observe(run2, 'tab-1', { mayAct: true, signal: new AbortController().signal })
    await browser.act(run2, 'tab-1', { kind: 'click', x: 10, y: 10 }, new AbortController().signal)
    expect(host.inputs).toHaveLength(1)
    expect(ended).toEqual([])

    // Tab close while parked notifies onParkedAskEnded('closed').
    const resClose = await browser.requestHuman(run2, 'tab-1', 'Confirm login', new AbortController().signal)
    host.close('tab-1')
    transport.controls.reconcile(host.tabs)
    expect(ended).toEqual([{ tabId: 'tab-1', askId: (resClose as { askId: string }).askId, outcome: 'closed' }])

    // Remote phone answering + runEnded before handBack preserves the parked run until explicit handBack, then resumes once.
    const resRemote = await browser.requestHuman(run2, 'tab-2', 'Tap 2FA', new AbortController().signal)
    const remoteAskId = (resRemote as { askId: string }).askId
    const phone = new AbortController()
    const control2 = transport.controls.get('tab-2')!
    control2.takeOver(phone.signal, control2.current.epoch)
    control2.answer(phone.signal, control2.current.epoch, remoteAskId)
    browser.runEnded('run-2')
    expect(control2.current).toMatchObject({ kind: 'human', interrupted: 'run-2' })
    expect(ended.filter((e) => e.askId === remoteAskId)).toEqual([])
    control2.handBack(phone.signal, control2.current.epoch)
    expect(ended.filter((e) => e.askId === remoteAskId)).toEqual([{ tabId: 'tab-2', askId: remoteAskId, outcome: 'resumed' }])
    expect(control2.current.kind).toBe('idle')

    // Ending an ask that was not done while a person holds the tab clears the ask without taking the tab away.
    const run3 = { threadId: 'parent', runId: 'run-3' }
    const resCancel = await browser.requestHuman(run3, 'tab-2', 'Approve step', new AbortController().signal)
    const cancelAskId = (resCancel as { askId: string }).askId
    const holder = new AbortController()
    control2.takeOver(holder.signal, control2.current.epoch)
    browser.endParkedAsk('tab-2', cancelAskId, false)
    expect(control2.current.kind).toBe('human')
    expect(control2.openAsk).toBeUndefined()
  })
})

describe('an open the service gave up on', () => {
  it('closes the tab main made anyway', async () => {
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => ({ id }) })
    const host = fakeHost(transport)
    await vi.waitFor(() => expect(transport.attached).toBe(true))
    host.holdOpen()
    const stop = new AbortController()
    const opening = transport.openTab('t-1', { openedBy: 'agent', signal: stop.signal })
    await new Promise((resolve) => setTimeout(resolve, 5))
    stop.abort()
    await expect(opening).rejects.toMatchObject({ code: 'cancelled' })
    host.releaseOpen()
    await vi.waitFor(() => expect(host.closed).toEqual(['tab-1']))
    expect(host.tabs).toEqual([])
  })
})

describe("a deleted bot's or thread's browser data", () => {
  it('waits on disk while no desktop app is connected, and is erased when one connects', async () => {
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'browser-forget-'))
    try {
      const file = join(dir, 'browser-forget-queue.json')
      const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: () => null, forgetQueueFile: file })
      await transport.forgetSession({ kind: 'bot', botId: 'bot-1' }, { erase: true })
      await transport.forgetSession({ kind: 'thread', threadId: 't-1' }, { erase: true })
      // A close alone needs no app: it is never kept.
      await transport.forgetSession({ kind: 'bot', botId: 'bot-2' }, { erase: false })
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([{ kind: 'bot', botId: 'bot-1' }, { kind: 'thread', threadId: 't-1' }])
      // A restarted service reads the same list.
      const again = new BrowserHostTransport({ profileId: 'p1', authorizeThread: () => null, forgetQueueFile: file })
      const host = fakeHost(again)
      await vi.waitFor(() => expect(host.forgotten).toEqual([
        { session: { kind: 'bot', botId: 'bot-1' }, erase: true },
        { session: { kind: 'thread', threadId: 't-1' }, erase: true }
      ]))
      await vi.waitFor(() => expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([]))
      expect(again.pendingForgotten()).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  const queueDir = async () => {
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = mkdtempSync(join(tmpdir(), 'browser-forget-'))
    return { file: join(dir, 'browser-forget-queue.json'), done: () => rmSync(dir, { recursive: true, force: true }) }
  }
  const threads: Record<string, BrowserThreadFacts> = { 'home-2': { id: 'home-2', botOwned: true, ownerBot: { botId: 'bot-2' } }, 't-1': { id: 't-1' } }

  it('left waiting when the bot was deleted with no app connected reaches the app before a tab opens again', async () => {
    const { file, done } = await queueDir()
    try {
      const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] ?? null, forgetQueueFile: file })
      // Deleted (and purged) while no desktop app ran; then imported back, which leaves the erase waiting.
      await transport.forgetSession({ kind: 'bot', botId: 'bot-2' }, { erase: true })
      await transport.forgetSession({ kind: 'thread', threadId: 't-1' }, { erase: true })
      // An app connects; the open comes before the drain reaches the erase.
      const host = fakeHost(transport, { holdList: true })
      await vi.waitFor(() => expect(transport.attached).toBe(true))
      await transport.openTab('home-2', { openedBy: 'agent' })
      await transport.openTab('t-1', { openedBy: 'agent' })
      expect(host.events).toEqual(['erase bot-2', 'open home-2', 'erase t-1', 'open t-1'])
      expect(transport.pendingForgotten()).toEqual([])
      host.releaseList()
      await transport.listTabs()
      await new Promise((resolve) => setTimeout(resolve, 10))
      // The drain never erases again what the open already erased.
      expect(host.events).toEqual(['erase bot-2', 'open home-2', 'erase t-1', 'open t-1'])
    } finally {
      done()
    }
  })

  it('that fails blocks the open, and stays queued', async () => {
    const { file, done } = await queueDir()
    try {
      const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] ?? null, forgetQueueFile: file })
      await transport.forgetSession({ kind: 'bot', botId: 'bot-2' }, { erase: true })
      const host = fakeHost(transport, { holdList: true, failForget: true })
      await vi.waitFor(() => expect(transport.attached).toBe(true))
      await expect(transport.openTab('home-2', { openedBy: 'agent' })).rejects.toMatchObject({ message: expect.stringMatching(/could not be erased/) })
      expect(host.opened).toEqual([])
      expect(transport.pendingForgotten()).toEqual([{ kind: 'bot', botId: 'bot-2' }])
    } finally {
      done()
    }
  })

  it('reaches the app before the desktop panel opens a tab, and a failed one refuses that open', async () => {
    const { file, done } = await queueDir()
    try {
      const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] ?? null, forgetQueueFile: file })
      await transport.forgetSession({ kind: 'bot', botId: 'bot-2' }, { erase: true })
      await transport.forgetSession({ kind: 'thread', threadId: 't-1' }, { erase: true })
      const failing = fakeHost(transport, { holdList: true, failForget: true })
      await vi.waitFor(() => expect(transport.attached).toBe(true))
      const panelOpens = (host: { hostSessionId: string }, threadId: string) =>
        transport.desktopControl('main', 'p1', 1, parseBrowserHostControlParams({ hostSessionId: host.hostSessionId, lease: 'bl_desktopwindowpage1', op: 'open', threadId })!)
      await expect(panelOpens(failing, 'home-2')).rejects.toMatchObject({ code: 'browser_refused', message: expect.stringMatching(/could not be erased/) })
      expect(transport.pendingForgotten()).toHaveLength(2)
      // A new connection whose drain has not reached them yet: the panel's open sends the erase itself, once.
      const host = fakeHost(transport, { holdList: true })
      await vi.waitFor(() => expect(transport.attached).toBe(true))
      await panelOpens(host, 'home-2')
      expect(host.events).toEqual(['erase bot-2'])
      await panelOpens(host, 't-1')
      expect(host.events).toEqual(['erase bot-2', 'erase t-1'])
      expect(transport.pendingForgotten()).toEqual([])
      // Nothing left: an open asks the app for nothing.
      await panelOpens(host, 'home-2')
      expect(host.events).toEqual(['erase bot-2', 'erase t-1'])
    } finally {
      done()
    }
  })

  it('is sent once when the drain and an open race, before the tab opens, and never after it', async () => {
    const { file, done } = await queueDir()
    try {
      const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] ?? null, forgetQueueFile: file })
      await transport.forgetSession({ kind: 'bot', botId: 'bot-2' }, { erase: true })
      const host = fakeHost(transport)
      host.holdForget()
      await vi.waitFor(() => expect(transport.attached).toBe(true))
      await transport.listTabs()
      // The drain's erase is on its way; the open joins it rather than sending its own.
      const opening = transport.openTab('home-2', { openedBy: 'agent' })
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(host.opened).toEqual([])
      host.releaseForget()
      await opening
      expect(host.events).toEqual(['erase bot-2', 'open home-2'])
      // The next connection has nothing left to erase: the new tab's data stays.
      const again = fakeHost(transport)
      await vi.waitFor(() => expect(transport.attached).toBe(true))
      await transport.listTabs()
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(again.events).toEqual([])
      expect(transport.pendingForgotten()).toEqual([])
    } finally {
      done()
    }
  })
})
