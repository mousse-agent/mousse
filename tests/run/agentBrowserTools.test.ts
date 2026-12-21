/**
 * The agent browser tools through the registry the Mousse MCP server serves, over the real profile browser transport,
 * its tab controls and the phone's control entry point, with a fake Electron host answering the transport's requests.
 * Calls act as their credential's thread and run; a person's takeover cancels pending input and pauses the tab until an
 * explicit hand-back and a fresh observation; navigation, closing, run end and host loss fence what a run saw.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentBrowser, AgentBrowserError } from '../../src/mms/browser/AgentBrowser'
import { BrowserHostTransport } from '../../src/mms/browser/BrowserHostTransport'
import { botBrowserControl, botBrowserView, type BotBrowserSource } from '../../src/mms/bridge/remote/botBrowser'
import { parseBrowserHostControlParams, type BrowserHostDownstreamMessage, type BrowserHostInput, type BrowserHostLiveTab } from '../../src/shared/browserHostTransport'
import type { BrowserThreadFacts } from '../../src/shared/nativeBrowser'
import type { RpcContext } from '../../src/mms/net/contracts'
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
  const downloads = new Map<string, import('../../src/shared/browserHostTransport').BrowserHostDownloads>()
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
          const tab: BrowserHostLiveTab = { id: `tab-${++next}`, threadId: message.params.threadId, url: message.params.url ?? '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1 }
          tabs.push(tab)
          ok({ tab: { ...tab } })
          return
        }
        case 'captureFrame': {
          const tab = tabs.find((entry) => entry.id === message.params.tabId)
          if (!tab) return fail('invalid_request', 'No such tab')
          const refused = downloads.get(tab.id)
          ok({ frame: { tabId: tab.id, threadId: tab.threadId, documentVersion: tab.documentVersion, mimeType: 'image/png', data: PNG, width: 200, height: 100, ...(refused ? { downloads: refused } : {}) } })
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
  return {
    tabs, inputs, opened, cancels, closed, forgotten, downloads, lifetime, events, hostSessionId: attachedAs,
    releaseList: () => { listRelease?.(); listGate = undefined },
    holdForget: () => { forgetGate = new Promise((resolve) => { forgetRelease = resolve }) },
    releaseForget: () => { forgetRelease?.(); forgetGate = undefined },
    holdOpen: () => { openGate = new Promise((resolve) => { openRelease = resolve }) },
    releaseOpen: () => { openRelease?.(); openGate = undefined },
    navigate: (id: string) => { tabs.find((tab) => tab.id === id)!.documentVersion += 1 },
    close: (id: string) => { tabs.splice(tabs.findIndex((tab) => tab.id === id), 1) },
    hold: () => { held = new Promise((resolve) => { holdInput = resolve }) },
    release: () => { holdInput?.(); held = undefined }
  }
}

/** The phone's control of a bot's tabs (`bots.browser.view` and `bots.browser.control`) over the same transport. */
function phone(transport: BrowserHostTransport, owns: (threadId: string) => boolean) {
  const source: BotBrowserSource = {
    controls: transport.controls,
    list: (signal) => transport.listTabs({ signal }),
    owns: (_botId, threadId) => owns(threadId),
    input: async (threadId, tabId, version, input, signal) => { await transport.sendInput(threadId, tabId, version, input, { signal }) },
    capture: (threadId, tabId, signal) => transport.captureFrame(threadId, tabId, { signal }),
    close: (threadId, tabId, signal) => transport.closeTab(threadId, tabId, { signal })
  }
  const connection = new AbortController()
  const context = (): RpcContext => ({ connection: connection.signal, id: 'rpc' as never, caller: {} as never, signal: new AbortController().signal, deadlineAt: Date.now() + 10_000, progress: () => undefined })
  const view = async (tabId: string) => {
    const seen = await botBrowserView(source, 'bot', tabId, context(), () => true)
    return seen.frame!
  }
  const control = async (tabId: string, op: 'take' | 'release' | 'close') => {
    const { documentVersion, control: state } = await view(tabId)
    return botBrowserControl(source, 'bot', { op, tabId, epoch: state!.epoch, documentVersion }, context(), () => undefined)
  }
  return { view, take: (tabId: string) => control(tabId, 'take'), release: (tabId: string) => control(tabId, 'release'), close: (tabId: string) => control(tabId, 'close'), connection }
}

describe('agent browser tools', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const setup = async (options: { readOnlyTurn?: boolean; readOnlyChild?: boolean; toolImages?: boolean } = {}) => {
    fx = delegationFixture()
    const threads: Record<string, BrowserThreadFacts> = {
      parent: { id: 'parent' }, other: { id: 'other' }, 'bot-home': { id: 'bot-home', botOwned: true, ownerBot: { botId: 'bot' } },
      'bot-run': { id: 'bot-run', botOwned: true, ownerBot: { botId: 'bot' } }, remote: { id: 'remote', node: 'laptop' }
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
    const fake = fakeAppToolHost({ browser: () => browser, ...(options.readOnlyChild ? { readOnlyThread: () => true } : {}) })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    const runs = new Map<string, string>()
    const start = async (threadId: string, webhook = false) => {
      const run = webhook
        ? await (async () => {
            const sent = await fx!.engine.dispatch({ kind: 'send', threadId, clientRequestId: scheduledReceiptId('job-1', webhookOccurrenceKey('delivery-1')), source: 'schedule' })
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
    return { transport, browser, host, call, ok, start, end, runs, used }
  }

  it('opens a tab with no window, lists it, observes a picture and acts at its pixels', async () => {
    const { ok, start, host, browser } = await setup()
    await start('parent')
    const targets: Array<[string, string | null]> = []
    browser.onTargetChanged((thread, tab) => targets.push([thread, tab]))
    const { tab } = await ok('parent', 'browser_open', { url: 'https://example.org/' })
    expect(host.opened).toEqual([{ threadId: 'parent', session: { kind: 'thread' }, url: 'https://example.org/' }])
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

  it('a second browser_open opens another tab at a new address and moves the target', async () => {
    const { ok, start, browser } = await setup()
    await start('parent')
    await ok('parent', 'browser_open', { url: 'https://example.org/' })
    const { tab } = await ok('parent', 'browser_open', { url: 'https://example.com/next' })
    expect(tab).toMatchObject({ id: 'tab-2', url: 'https://example.com/next' })
    expect(browser.target('parent')).toBe('tab-2')
    await ok('parent', 'browser_tabs', { select: 'tab-1' })
    expect(browser.target('parent')).toBe('tab-1')
  })

  it('refuses acting before observing, outside the picture, on bad input and after navigation, sending nothing', async () => {
    const { ok, call, start, host } = await setup()
    await start('parent')
    await ok('parent', 'browser_open')
    expect(refusalOf(await call('parent', 'browser_act', { action: 'click', x: 1, y: 1 }))?.message).toMatch(/Observe the tab/)
    await ok('parent', 'browser_observe')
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
    await ok('bot-home', 'browser_open')
    const person = phone(transport, (thread) => thread === 'bot-home')
    const other = phone(transport, (thread) => thread === 'bot-home')
    expect(await other.take('tab-2')).toMatchObject({ held: true })
    await expect(person.close('tab-2')).rejects.toMatchObject({ details: { reason: 'held_elsewhere' } })
    expect(await person.close('tab-1')).toMatchObject({ held: false })
    expect(host.closed).toEqual(['tab-1'])
  })

  it('shares bot sign-ins while isolating tabs by opening thread', async () => {
    const { ok, call, start, host } = await setup()
    await start('parent')
    await start('other')
    await start('bot-home')
    await start('bot-run')
    await ok('parent', 'browser_open')
    await ok('bot-home', 'browser_open')
    expect(host.opened[1]).toEqual({ threadId: 'bot-home', session: { kind: 'bot', botId: 'bot' } })
    expect((await ok('other', 'browser_tabs')).tabs).toEqual([])
    expect(refusalOf(await call('other', 'browser_observe', { tabId: 'tab-1' }))?.message).toMatch(/closed/)
    expect(refusalOf(await call('other', 'browser_act', { tabId: 'tab-1', action: 'key', key: 'Enter' }))?.message).toMatch(/Observe/)
    expect(refusalOf(await call('parent', 'browser_tabs', { select: 'tab-2' }))?.message).toMatch(/No such tab/)
    expect((await ok('bot-run', 'browser_tabs')).tabs).toEqual([])
    expect(refusalOf(await call('bot-run', 'browser_observe', { tabId: 'tab-2' }))?.message).toMatch(/closed/)
    await ok('bot-run', 'browser_open')
    expect(host.opened[2]).toEqual({ threadId: 'bot-run', session: { kind: 'bot', botId: 'bot' } })
    expect(host.inputs).toEqual([])
  })

  it('a thread of another computer has no browser here', async () => {
    const { call, start } = await setup()
    await start('remote')
    expect(refusalOf(await call('remote', 'browser_open'))).toMatchObject({ refused: { code: 'scope_denied', message: expect.stringMatching(/another computer/) } })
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
    expect(await person.take('tab-1')).toMatchObject({ held: true })
    expect(refusalOf(await pending)).toMatchObject({ refused: { code: 'conflict', retry: 'later', message: expect.stringMatching(/taken over/) } })
    expect(host.cancels).toHaveLength(1)
    host.release()

    expect(refusalOf(await call('bot-home', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/Observe the tab/)
    expect(await ok('bot-home', 'browser_observe')).toMatchObject({ actionable: false, tab: { holder: 'person' }, note: expect.stringMatching(/taken over/) })
    expect(refusalOf(await call('bot-home', 'browser_act', { action: 'key', key: 'Enter' }))?.message).toMatch(/Observe the tab/)

    expect(await person.release('tab-1')).toMatchObject({ held: false })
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
    const person = phone(transport, (thread) => thread === 'bot-home')
    await person.take('tab-1')
    person.connection.abort()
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
    await person.release('tab-1')
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
    await expect(browser.observe({ threadId: 'bot-home', runId }, undefined, { mayAct: true, signal: new AbortController().signal })).rejects.toThrow(/ended/)
    expect(transport.controls.get('tab-1')?.current.kind).toBe('idle')
  })

  it('a tab its run stopped waiting for closes again, so tabs of ended runs never pile up', async () => {
    const { start, host, browser, runs } = await setup()
    await start('parent')
    const runId = runs.get('parent')!
    host.holdOpen()
    const opening = browser.open({ threadId: 'parent', runId }, 'https://example.com/', new AbortController().signal)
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
    host.downloads.set('tab-1', { count: 2, last: 'report.pdf', status: 'cancelled', error: 'Exceeds the 50 MB download limit.' })
    expect((await ok('parent', 'browser_act', { action: 'click', x: 10, y: 10 })).note).toMatch(/download \(report\.pdf\).*cancelled.*50 MB/)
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
    host.tabs.push({ id: 'desk', threadId: 'parent', url: '', title: '', loading: false, canGoBack: false, canGoForward: false, documentVersion: 1 })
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

  it('a model without image input gets the picture\'s size but no image', async () => {
    const { ok, start } = await setup({ toolImages: false })
    await start('parent')
    await ok('parent', 'browser_open')
    const seen = await ok('parent', 'browser_observe')
    expect(seen).toMatchObject({ width: 200, height: 100, picture: expect.stringMatching(/cannot read images/) })
    expect(seen.images).toBeUndefined()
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

    const resumedControl = transport.resumeAsk('parent', 'tab-1', described.epoch)
    expect(resumedControl.holder).toBe('agent')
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
        return true
      },
      onParkedAskEnded: (event) => ended.push(event)
    })
    const host = fakeHost(transport)
    await transport.whenReconciled()

    // Open two tabs on run 1, observe tab-1 so it has a cached screenshot.
    const ac = new AbortController()
    const run1 = { threadId: 'parent', runId: 'run-1' }
    await browser.open(run1, 'https://example.org/one', ac.signal)
    await browser.open(run1, 'https://example.org/two', ac.signal)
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

    // Person takes over tab-1: Resume refuses auto-handback; handing back without Resume keeps the ask open.
    const person = new AbortController()
    const control1 = transport.controls.get('tab-1')!
    control1.takeOver(person.signal, control1.current.epoch)
    expect(browser.resumeParkedAsk('tab-1', askId)).toEqual({ ok: false, reason: 'held_by_person' })
    control1.handBack(person.signal, control1.current.epoch)
    expect(transport.controls.get('tab-1')?.current).toMatchObject({ kind: 'asked', askId })

    // Resume succeeds exactly once and moves tab-1 to idle so the resumed run must observe fresh.
    expect(browser.resumeParkedAsk('tab-1', askId)).toEqual({ ok: true })
    expect(browser.resumeParkedAsk('tab-1', askId)).toEqual({ ok: false, reason: 'stale' })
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

    // cancelParkedAsk while a person holds the tab clears the ask without taking the tab away.
    const run3 = { threadId: 'parent', runId: 'run-3' }
    const resCancel = await browser.requestHuman(run3, 'tab-2', 'Approve step', new AbortController().signal)
    const cancelAskId = (resCancel as { askId: string }).askId
    const holder = new AbortController()
    control2.takeOver(holder.signal, control2.current.epoch)
    browser.cancelParkedAsk('tab-2', cancelAskId)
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
    const opening = transport.openTab('t-1', { signal: stop.signal })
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
      await transport.openTab('home-2')
      await transport.openTab('t-1')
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
      await expect(transport.openTab('home-2')).rejects.toMatchObject({ message: expect.stringMatching(/could not be erased/) })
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
      const opening = transport.openTab('home-2')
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
