/**
 * The browser of a thread and of a bot on another computer (issues #2726, #3182), between two daemons: a window here
 * watches and uses it (`browser.remote.view`, `browser.remote.control`), who may is that computer's to say, and its
 * live views and the calls share the connection's places. The native browser there is a stand-in; everything else is real.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { ACCESS_PRESETS, accessPreset, type AccessPresetId } from '../../../src/shared/net/accessPresets'
import { BROWSER_HOST_MAX_FRAME_BYTES } from '../../../src/shared/browserHostTransport'
import type { BrowserMethod, BrowserTarget, RemoteBrowserNews } from '../../../src/shared/browserView'
import { parseQualifiedId, qualifyId } from '../../../src/shared/threadRef'
import { engineLimits } from '../../../src/mms/netEngine/limits'
import type { EngineConnection } from '../../../src/mms/netEngine/session/transport'
import { dispatchMethod } from '../../../src/mms/protocol/handlers'
import { liveView } from '../../net/bridge/remote/browserViewFakes'
import { Fabric, codeOf, step, type Computer } from './harness'

const KINDS = ['thread', 'bot'] as const
type Kind = (typeof KINDS)[number]

describe('browsers of another computer', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let there: NodeId
  let viewerThere: NodeId
  /** The thread and the bot as the owner names them, and the threads their tabs belong to. */
  const mine = {} as Record<Kind, BrowserTarget>
  const home = {} as Record<Kind, string>
  /** What a tap, or a close, did in the owner's browser. */
  let input: ReturnType<typeof vi.spyOn>
  let pages: Array<{ id: string; threadId: string; documentVersion: number; title: string; url: string; loading: boolean; canGoBack: boolean; canGoForward: boolean }>
  /** The largest picture the native browser gives, so each crosses in many parts. */
  const picture = Buffer.alloc(BROWSER_HOST_MAX_FRAME_BYTES, 7)
  Buffer.from([0xff, 0xd8, 0xff]).copy(picture)

  const policy = (fields: Record<string, unknown>) => owner.dispatch('bridge.policy', { node: viewerThere, ...fields }, true)
  const allow = (id: AccessPresetId) => policy({ ...accessPreset(id).fields, blocked: false })
  const control = (kind: Kind) => owner.mms.browserHost.controls.get(`tab-${kind}`)?.current

  /** The same browser as a window here names it. */
  const named = (kind: Kind): BrowserTarget =>
    kind === 'bot' ? { botId: qualifyId(there, mine.bot.botId!) } : { threadId: qualifyId(there, mine.thread.threadId!) }
  const act = (kind: Kind, action: Record<string, unknown>) => viewer.dispatch('browser.remote.control', { ...named(kind), ...action })
  /** Asks for news, as the window does, until `wanted` holds. */
  const until = async (kind: Kind, wanted: (news: RemoteBrowserNews) => unknown): Promise<RemoteBrowserNews> => {
    let since = 0
    const deadline = Date.now() + 15_000
    let last: RemoteBrowserNews | undefined
    while (Date.now() < deadline) {
      last = (await viewer.dispatch('browser.remote.view', { ...named(kind), since })) as RemoteBrowserNews
      if (wanted(last)) return last
      since = last.at
    }
    throw new Error(`No such news: ${JSON.stringify({ ...last, picture: undefined })}`)
  }

  const connection = (): EngineConnection => (viewer.mms.netEngine as unknown as { client(node: NodeId): { connection: EngineConnection } }).client(there).connection
  /** One call straight to the owner, as any device may send it; `ok`, or why not. */
  const wire = async (method: BrowserMethod, params: Record<string, unknown>): Promise<string> => {
    try {
      const reply = (await (viewer.mms.netEngine as any).client(there).rpc(method, params, { id: newId('rpc'), deadlineMs: 15_000 })) as { ok: boolean; error?: { code: string } }
      return reply.ok ? 'ok' : reply.error!.code
    } catch (error) {
      return codeOf(error) ?? String(error)
    }
  }
  /** A live view straight on the owner; on the other lane with `lane`. */
  const watch = (on: Record<string, unknown>, lane: 'mousse.rpc' | 'mousse.botview' = on.botId === undefined ? 'mousse.rpc' : 'mousse.botview') => {
    const view = liveView({ outbound: { open: () => connection().open(lane, 'browser.watch') } } as never, { on: on as BrowserTarget })
    view.watch()
    return view
  }
  const watched = async (...args: Parameters<typeof watch>): Promise<string> => {
    const view = watch(...args)
    try {
      await vi.waitFor(() => expect(view.answers().length + view.errors().length + (view.ended ? 1 : 0)).toBeGreaterThan(0), { timeout: 10_000 })
      if (view.answers().length) return 'ok'
      const header = view.errors()[0]?.header as { reason?: string; error?: { code: string; details?: { reason?: string } } } | undefined
      return header?.error?.details?.reason ?? header?.error?.code ?? header?.reason ?? view.ended!
    } finally {
      if (view.channel.isOpen()) view.close()
    }
  }

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    there = paired.ownerOnCaller
    viewerThere = paired.callerOnOwner
    await fabric.settle()
    await fabric.connect(viewer, there)
    const project = await step(undefined, () => viewer.dispatch('projects.open', { node: there, path: fabric.folder() }))
    const created = await step(undefined, () => viewer.dispatch('threads.create', { node: there, name: 'Shop', projectId: (project.project ?? project).id }))
    home.thread = parseQualifiedId((created.thread ?? created).id as string)!.id
    mine.thread = { threadId: home.thread }
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const { bot } = await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Keeper', description: 'keeper', clientRequestId: 'browser-bot-1' })
    mine.bot = { botId: bot.id }
    home.bot = owner.mms.personalBots!.service.get(bot.id).summary.homeThreadId!
    owner.mms.botDeviceAccess.set(bot.id, { mode: 'chosen', nodes: [viewerThere] })

    const host = owner.mms.browserHost
    vi.spyOn(host, 'listTabs').mockImplementation(async () => {
      host.controls.reconcile(pages as never)
      return pages.map((page) => ({ ...page })) as never
    })
    vi.spyOn(host, 'captureFrame').mockImplementation(async (threadId, tabId) => {
      const page = pages.find((tab) => tab.id === tabId)!
      return { tabId, threadId, documentVersion: page.documentVersion, data: picture.toString('base64'), width: 800, height: 600, mimeType: 'image/jpeg', viewport: { width: 400, height: 300 } }
    })
    vi.spyOn(host, 'closeTab').mockImplementation(async (_threadId, tabId) => {
      pages = pages.filter((page) => page.id !== tabId)
    })
    input = vi.spyOn(host, 'sendInput').mockImplementation(async (threadId, tabId) => ({ tabId, threadId, documentVersion: pages.find((tab) => tab.id === tabId)!.documentVersion })) as never
  }, 300_000)
  beforeEach(async () => {
    pages = KINDS.map((kind) => ({
      id: `tab-${kind}`, threadId: home[kind], documentVersion: 2, title: 'Checkout', url: 'https://example.test/cart', loading: false, canGoBack: false, canGoForward: false
    }))
    input.mockClear()
    await allow('full')
  })
  afterAll(() => fabric.close(), 60_000)

  it.each(KINDS)('carries a %s’s browser: its picture, control, a tap, typing and handing back', async (kind) => {
    const first = await until(kind, (news) => news.picture)
    expect(first.browser).toMatchObject({ open: true, canUse: true, holder: 'bot', tabId: `tab-${kind}`, tabs: [{ id: `tab-${kind}`, title: 'Checkout' }] })
    expect(first.picture).toMatchObject({ mimeType: 'image/jpeg', width: 800, height: 600 })
    expect(Buffer.from(first.picture!.data, 'base64').equals(picture)).toBe(true)
    // Nothing is sent to the page without control.
    await expect(act(kind, { op: 'input', picture: first.picture!.n, input: { kind: 'click', x: 100, y: 150 } })).rejects.toMatchObject({ code: 'conflict' })
    await act(kind, { op: 'take' })
    expect(control(kind)?.kind).toBe('human')
    const held = await until(kind, (news) => news.browser?.holder === 'this-view')
    await act(kind, { op: 'input', picture: (held.picture ?? first.picture)!.n, input: { kind: 'click', x: 100, y: 150 } })
    await act(kind, { op: 'input', picture: 0, input: { kind: 'type', text: 'hello' } })
    expect(input.mock.calls.map((call: unknown[]) => call[3])).toEqual([{ kind: 'click', x: 0.25, y: 0.5 }, { kind: 'text', text: 'hello' }])
    await act(kind, { op: 'release' })
    expect(control(kind)?.kind).not.toBe('human')
    await until(kind, (news) => news.browser?.holder === 'bot')
  }, 60_000)

  it.each(KINDS)('never sends a tap in a %s’s browser again after its reply was lost', async (kind) => {
    const { picture: shown } = await until(kind, (news) => news.picture)
    await act(kind, { op: 'take' })
    const from = fabric.crossed.length
    let dropped = false
    fabric.decide = (row) => {
      if (row.from !== owner.endpoint || row.method !== 'browser.send' || row.header.t !== 'result') return
      fabric.decide = undefined
      dropped = true
      viewer.kill()
      return 'drop'
    }
    try {
      const reply = act(kind, { op: 'input', picture: shown!.n, input: { kind: 'click', x: 100, y: 150 } }).then(() => undefined, (error: { code?: string }) => error.code)
      await vi.waitFor(() => expect(dropped).toBe(true), { timeout: 10_000 })
      await fabric.restartHelper(viewer)
      await fabric.connect(viewer, there)
      expect(await reply).toBe('computer_offline')
      expect(fabric.crossed.slice(from).filter((row) => row.from === viewer.endpoint && row.header.t === 'call' && row.header.method === 'browser.send')).toHaveLength(1)
      expect(input).toHaveBeenCalledTimes(1)
    } finally {
      fabric.decide = undefined
    }
  }, 90_000)

  it('tells the agent whose tab a person closed from here, whoever had control', async () => {
    const told = vi.spyOn(owner.mms.browserHost, 'notifyPersonClosed')
    await until('thread', (news) => news.browser?.open)
    owner.mms.browserHost.controls.observe('tab-thread', 2).claim('run-1')
    // The agent is using it: no control taken first.
    await act('thread', { op: 'close', tabId: 'tab-thread' })
    expect(told.mock.calls).toEqual([[home.thread, 'tab-thread', 'run-1']])
    expect(pages.map((page) => page.id)).toEqual(['tab-bot'])
    told.mockRestore()
  }, 60_000)

  describe('who may', () => {
    const viewId = 'access-1'
    const CALLS: Array<[BrowserMethod, Record<string, unknown>]> = [
      ['browser.get', {}],
      ['browser.tab', { viewId, request: { op: 'show' } }],
      ['browser.hold', { viewId, request: { op: 'take' } }],
      ['browser.tab', { viewId, request: { op: 'close', tabId: 'tab-none' } }],
      ['browser.send', { viewId, holdId: 'hold_none', inputs: [{ seq: 1, input: { kind: 'type', text: 'x' } }] }],
      ['browser.resume', { viewId, holdId: 'hold_none', requestId: 'ask_none' }]
    ]
    /** What each call and the live view answer: watching (get, show, the view) first, then using it. */
    const answers = async (on: Record<string, unknown>) => {
      const said: string[] = []
      for (const [method, params] of CALLS) said.push(await wire(method, { ...on, ...params }))
      return { watch: [said[0], said[1], await watched(on)], use: said.slice(2) }
    }
    const all = (why: string) => ({ watch: [why, why, why], use: [why, why, why, why] })
    /** Allowed: the hold is taken, and the rest is refused only for naming a tab, a hold or an ask that isn't there. */
    const USED = ['ok', 'browser_tab_not_ready', 'hold_ended', 'hold_ended']
    const watchOnly = (why: string) => ({ watch: ['ok', 'ok', 'ok'], use: [why, why, why, why] })

    it.each(ACCESS_PRESETS.map((preset) => preset.id))('a device allowed “%s”', async (id) => {
      await allow(id)
      const thread = await answers(mine.thread)
      const bot = await answers(mine.bot)
      // “View and chat” is a phone paired for the bots only: it reads threads and chats with bots, and uses no browser.
      expect(thread).toEqual(id === 'view' ? watchOnly('work_off') : { watch: ['ok', 'ok', 'ok'], use: USED })
      expect(bot).toEqual(id === 'full' ? { watch: ['ok', 'ok', 'ok'], use: USED } : watchOnly('bots_full_needed'))
      expect(input).not.toHaveBeenCalled()
    }, 60_000)

    it('a device that may only watch is told so before it asks', async () => {
      await allow('view')
      for (const kind of KINDS) {
        await until(kind, (news) => news.browser?.canUse === false)
        await expect(act(kind, { op: 'take' })).rejects.toBeTruthy()
        expect(control(kind)?.kind).not.toBe('human')
      }
      // Allowed more while it watches, the same view says so.
      await allow('full')
      for (const kind of KINDS) await until(kind, (news) => news.browser?.canUse === true)
    }, 60_000)

    it('with “Work on threads” off for every device, bots stay', async () => {
      await owner.dispatch('netEngine.workOnThreads', { enabled: false }, true)
      try {
        const thread = await answers(mine.thread)
        // A stream says the plain refusal; the calls say why.
        expect(thread).toEqual({ ...all('setting_off'), watch: ['setting_off', 'setting_off', 'policy_denied'] })
        expect((await answers(mine.bot)).watch).toEqual(['ok', 'ok', 'ok'])
      } finally {
        await owner.dispatch('netEngine.workOnThreads', { enabled: true }, true)
      }
    }, 60_000)

    it('one that lost its right loses its control and its view at once', async () => {
      for (const kind of KINDS) {
        await until(kind, (news) => news.browser?.open)
        await act(kind, { op: 'take' })
        expect(control(kind)?.kind).toBe('human')
      }
      await allow('view')
      for (const kind of KINDS) await vi.waitFor(() => expect(control(kind)?.kind).not.toBe('human'), { timeout: 10_000 })
    }, 60_000)

    it('a thread or bot that is not there for this device: private, a bot’s own thread, out of reach, unknown', async () => {
      const { threads } = owner.mms
      const secret = threads.createThread('Secret', undefined, undefined, { started: true, localOnly: true }).id
      const gone = all('stream_unknown')
      for (const on of [{ threadId: secret }, { threadId: home.bot }, { threadId: 'missing' }, { botId: 'bot-ba9876543210' }]) expect(await answers(on), JSON.stringify(on)).toEqual(gone)
      owner.mms.botDeviceAccess.set(mine.bot.botId!, { mode: 'chosen', nodes: [] })
      try {
        expect(await answers(mine.bot)).toEqual(gone)
      } finally {
        owner.mms.botDeviceAccess.set(mine.bot.botId!, { mode: 'chosen', nodes: [viewerThere] })
      }
    }, 60_000)

    it('a request names one browser, on its own lane', async () => {
      const bad = all('bad_request')
      expect(await answers({ ...mine.thread, ...mine.bot })).toEqual(bad)
      expect(await answers({})).toEqual(bad)
      expect(await watched(mine.thread, 'mousse.botview')).toBe('bad_request')
      expect(await watched(mine.bot, 'mousse.rpc')).toBe('bad_request')
    }, 60_000)
  })

  it('only a window here may ask, for a browser of another computer that has these calls', async () => {
    const from = fabric.crossed.length
    const asked = (connection: Record<string, unknown>, method: string, params: unknown) =>
      dispatchMethod({ mms: viewer.mms, connection: { id: 'c', clientType: 'gui', capabilities: new Set(), binding: { profileId: viewer.mms.profileId, epoch: 1 }, ...connection } as never, globalSequence: () => 0 }, method, params)
    for (const kind of KINDS)
      for (const [method, extra] of [['browser.remote.view', { since: 0 }], ['browser.remote.control', { op: 'take' }]] as const) {
        const refused = (connection: Record<string, unknown>, on: Record<string, unknown>, code: string) =>
          expect(asked(connection, method, { ...on, ...extra }), `${method} ${JSON.stringify(on)}`).rejects.toMatchObject({ code })
        const on = named(kind) as Record<string, unknown>
        await refused({ clientType: 'cli' }, on, 'forbidden')
        await refused({ clientType: 'bridge', bridgeCaller: { node: 'n', user: 'u', maxPermissionMode: 'full' } }, on, 'forbidden')
        // This computer's own is opened here; and one request names one browser, and nothing else.
        await refused({}, mine[kind] as Record<string, unknown>, 'invalid_params')
        await refused({}, { ...named('thread'), ...named('bot') }, 'invalid_params')
        await refused({}, { ...on, extra: 1 }, 'invalid_params')
      }
    expect(fabric.crossed.slice(from).filter((row) => row.from === viewer.endpoint && String(row.header.method ?? row.header.t).startsWith('browser.'))).toEqual([])
  }, 60_000)

  it('live views never take the places the calls need, and a bot’s never those of a thread', async () => {
    const { appStreamsPerConnection: app, botStreamsPerConnection: bots, appCallReserve: calls } = engineLimits()
    expect({ app, bots, calls }).toEqual({ app: 32, bots: 16, calls: 8 })
    const open = (kind: Kind, count: number) => Array.from({ length: count }, () => watch(mine[kind] as Record<string, unknown>))
    const answered = (views: ReturnType<typeof open>) => views.filter((view) => view.answers().length).length
    // More bot views than there are places: 12 of the 16 are theirs (less what the app holds already), 4 stay for calls.
    const botViews = open('bot', bots)
    let threadViews: ReturnType<typeof open> = []
    try {
      await vi.waitFor(() => expect(answered(botViews)).toBeGreaterThan(8), { timeout: 15_000 })
      expect(answered(botViews)).toBeLessThanOrEqual(12)
      expect(await wire('browser.get', mine.bot)).toBe('ok')
      expect(await watched(mine.thread)).toBe('ok')
      // And the thread ones: 24 of the 32, whatever the bots' hold.
      threadViews = open('thread', app)
      await vi.waitFor(() => expect(answered(threadViews)).toBeGreaterThan(16), { timeout: 15_000 })
      expect(answered(threadViews)).toBeLessThanOrEqual(24)
      expect(await wire('browser.get', mine.thread)).toBe('ok')
      expect(await wire('browser.get', mine.bot)).toBe('ok')
      expect((await viewer.dispatch('threads.get', { threadId: qualifyId(there, home.thread) })) as unknown).toBeTruthy()
    } finally {
      for (const view of [...botViews, ...threadViews]) if (view.channel.isOpen()) view.close()
    }
    // One that ends lets the next in.
    await vi.waitFor(async () => expect(await watched(mine.bot)).toBe('ok'), { timeout: 15_000 })
  }, 120_000)
})
