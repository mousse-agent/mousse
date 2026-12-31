/**
 * The agent browser tools through the registry the Mousse MCP server serves, over the real profile browser transport,
 * its tab controls and the phone's control entry point, with a fake Electron host answering the transport's requests.
 * Calls act as their credential's thread and run; a person's takeover cancels pending input and pauses the tab until an
 * explicit hand-back and a fresh observation; navigation and run end fence what a run saw.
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
  const pageText = new Map<string, { text: string }>()
  /** As Electron main does: whoever looks at an unloaded page brings it back, as a new document of the same page. */
  const load = (tab: BrowserHostLiveTab | undefined) => {
    if (tab?.unloaded) Object.assign(tab, { unloaded: undefined, documentVersion: tab.documentVersion + 1 })
  }
  const show = (tab: BrowserHostLiveTab, url: string) => Object.assign(tab, { url, documentVersion: tab.documentVersion + 1, pageCount: tab.pageCount + 1 })
  let captureGate: Promise<void> | undefined
  let captureRelease: (() => void) | undefined
  /** Tabs whose picture is being taken: a hidden one takes no input meanwhile, as Electron main has it. */
  const taking = new Set<string>()
  let holdInput: (() => void) | undefined
  let held: Promise<void> | undefined
  let next = 0
  const { hostSessionId: attachedAs } = transport.attach({
    connectionId: 'main', profileId: 'p1', profileEpoch: 1, lifetime: new AbortController().signal,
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
          opened.push(message.params)
          events.push(`open ${message.params.threadId}`)
          const tab: BrowserHostLiveTab = { id: `tab-${++next}`, threadId: message.params.threadId, url: message.params.url ?? '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1, openedBy: message.params.openedBy, pageCount: 1 }
          tabs.push(tab)
          ok({ tab: { ...tab } })
          return
        }
        case 'captureFrame': {
          taking.add(message.params.tabId)
          if (captureGate) await captureGate
          taking.delete(message.params.tabId)
          const tab = tabs.find((entry) => entry.id === message.params.tabId)
          if (!tab) return fail('invalid_request', 'No such tab')
          load(tab)
          ok({ frame: {
            tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion,
            mimeType: 'image/png', data: PNG, width: 200, height: 100,
            ...(message.params.observe ? { url: tab.url, title: tab.title, loading: tab.loading } : {})
          } })
          return
        }
        case 'readPage': {
          const tab = tabs.find((entry) => entry.id === message.params.tabId)
          if (!tab) return fail('invalid_request', 'No such tab')
          load(tab)
          ok({ page: {
            tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion,
            url: tab.url,
            title: tab.title,
            loading: tab.loading,
            text: pageText.get(tab.id)?.text ?? ''
          } })
          return
        }
        case 'navigate': {
          const { tabId, to, documentVersion } = message.params
          const tab = tabs.find((entry) => entry.id === tabId)
          if (tab?.documentVersion !== documentVersion) return fail('stale_document', 'The page changed')
          if ('url' in to) show(tab, to.url)
          ok({ navigated: { tabId, left: true } })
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
          ok({ input: { tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion } })
        }
      }
    }
  })
  return {
    tabs, inputs, opened, cancels, closed, forgotten, pageText, events, hostSessionId: attachedAs,
    releaseList: () => { listRelease?.(); listGate = undefined },
    holdCapture: () => { captureGate = new Promise((resolve) => { captureRelease = resolve }) },
    releaseCapture: () => { captureRelease?.(); captureGate = undefined },
    /** Electron main unloaded the page: what was seen of it is out of date. */
    unload: (id: string) => { const tab = tabs.find((entry) => entry.id === id)!; Object.assign(tab, { unloaded: true, documentVersion: tab.documentVersion + 1 }) },
    navigate: (id: string) => { const tab = tabs.find((entry) => entry.id === id)!; show(tab, tab.url) },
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

  const setup = async (options: { readOnlyTurn?: boolean } = {}) => {
    fx = delegationFixture()
    const threads: Record<string, BrowserThreadFacts> = {
      parent: { id: 'parent' },
      other: { id: 'other' },
      'bot-home': { id: 'bot-home', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot-run': { id: 'bot-run', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot-run-2': { id: 'bot-run-2', botOwned: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot-private': { id: 'bot-private', botOwned: true, localOnly: true, ownerBot: { botId: 'bot', homeThreadId: 'bot-home' } },
      'bot2-home': { id: 'bot2-home', botOwned: true, ownerBot: { botId: 'bot-2', homeThreadId: 'bot2-home' } }
    }
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => threads[id] })
    // One saved sign-in password, for example.com; any other name is refused as the vault refuses it.
    const used: string[] = []
    const browser = new AgentBrowser({
      host: transport,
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
    const fake = fakeAppToolHost({ browser: () => browser })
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
        threadId, runId: run.runId, toolImages: true,
        ...(options.readOnlyTurn ? { mode: 'reviewer', modeFacts: { readOnly: true, agent: false, build: false } } : {})
      }))
      return run.runId
    }
    const call = (threadId: string, name: string, args: Record<string, unknown> = {}) =>
      registry.call(name, args, request({ threadId, runId: runs.get(threadId)! }))
    const ok = async (threadId: string, name: string, args: Record<string, unknown> = {}) => {
      const outcome = await call(threadId, name, args)
      if (outcome.isError) throw new Error(outcome.text)
      return JSON.parse(outcome.text) as Record<string, any>
    }
    const end = (threadId: string) => {
      const runId = runs.get(threadId)!
      fx!.finish(runId)
      browser.runEnded(runId)
    }
    return { transport, browser, host, call, ok, start, end, runs, used, threads }
  }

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

    it('every session of a workflow keeps the page its later steps name, past four too', async () => {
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

    it('an unloaded page is back when a run starts, only the one its agent starts from, and one look at another is enough to act', async () => {
      const at = await setup()
      const { browser, host, ok, start, end } = at
      await start('parent')
      await ok('parent', 'browser_open', { url: 'https://a.example/' })
      await ok('parent', 'browser_open', { url: 'https://b.example/', newTab: true })
      end('parent')
      for (const id of ['tab-1', 'tab-2']) host.unload(id)
      const unloaded = () => host.tabs.filter((tab) => tab.unloaded).map((tab) => tab.id)
      await browser.runStarted('other')
      expect(unloaded()).toEqual(['tab-1', 'tab-2'])
      await browser.runStarted('parent')
      expect(unloaded()).toEqual(['tab-1'])
      await start('parent')
      expect(await ok('parent', 'browser_observe', { tabId: 'tab-1' })).toMatchObject({ actionable: true, tab: { id: 'tab-1', url: 'https://a.example/' } })
      await ok('parent', 'browser_act', { action: 'click', x: 1, y: 1 })
      expect(host.inputs).toEqual([expect.objectContaining({ tabId: 'tab-1' })])
      // The same page is no new one: what the thread's agent left there is still its own.
      expect(at.transport.controls.get('tab-1')!.page).toMatchObject({ touched: false })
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

  it('work a webhook started never drives the browser', async () => {
    const { call, start, host } = await setup()
    await start('parent', true)
    for (const name of ['browser_open', 'browser_tabs', 'browser_observe', 'browser_request_human'])
      expect(refusalOf(await call('parent', name))?.code).toBe('started_by_webhook')
    expect(host.opened).toEqual([])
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

  it('keeps a parked ask while a person has the tab: through a hand-back without Resume and the end of its run, until they answer and hand back', async () => {
    const ended: Array<{ tabId: string; askId: string; outcome: string }> = []
    const transport = new BrowserHostTransport({ profileId: 'p1', authorizeThread: (id) => ({ id }) })
    const browser = new AgentBrowser({ host: transport, parkHumanAsk: (ask) => ask.askId, onParkedAskEnded: (event) => ended.push(event) })
    fakeHost(transport)
    await transport.whenReconciled()
    const run1 = { threadId: 'parent', runId: 'run-1' }
    const signal = new AbortController().signal
    await browser.open(run1, 'https://example.org/one', { signal })
    const { askId } = await browser.requestHuman(run1, 'tab-1', 'Tap 2FA', signal) as { askId: string }

    const phone = new AbortController()
    const control = transport.controls.get('tab-1')!
    control.takeOver(phone.signal, control.current.epoch)
    control.handBack(phone.signal, control.current.epoch)
    expect(control.current).toMatchObject({ kind: 'asked', askId })

    control.takeOver(phone.signal, control.current.epoch)
    control.answer(phone.signal, control.current.epoch, askId)
    browser.runEnded('run-1')
    expect(control.current).toMatchObject({ kind: 'human', interrupted: 'run-1' })
    expect(ended).toEqual([])
    control.handBack(phone.signal, control.current.epoch)
    expect(ended).toEqual([{ tabId: 'tab-1', askId, outcome: 'resumed' }])
    expect(control.current.kind).toBe('idle')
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
})
