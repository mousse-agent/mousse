/**
 * A window's calls about a bot of another computer (`BotRouter`, `AttachedBots`), over two real daemons paired through
 * the engine: the viewer's window names the owner's bot by its qualified id and the call runs on the owner, under the
 * owner's gate. "Work on threads" stays off on the owner throughout: bots stand apart from thread sharing.
 *
 * What is routed, and what is not:
 * - a qualified id from a window: routed; the same id from the command line: refused, nothing sent;
 * - a plain id: this computer's bot, nothing sent;
 * - a row kept to the bot's own computer (`local`): refused, nothing sent;
 * - Continue or Stop on what a bot holds: a window's goes, marked as a person's; the command line's is refused; a
 *   refusal with no reason is an update to make when that computer does not list the method, and a grant it withholds
 *   when it does;
 * - a secret a bot asks for: its card is read and answered in this window, told live, the value kept there alone;
 * - a row above the viewer's bot level: the owner's refusal, and nothing changes there;
 * - a write while the owner is away: refused at once, nothing kept to send later; a read of the chat answers the copy;
 * - a write whose reply is lost: asked for again by its request id, and run once;
 * - a message with files: sent with them as one send (its bytes on the bulk lane, with "Work on threads" off), or to a
 *   computer from before that, each file ahead of it (`bots.stage`); the bytes of a send of a bot the device no longer
 *   reaches are refused;
 * - a move of a bot to or from that computer: this computer's to carry out (`BotRouter.transfer`).
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { NetError, newId, type NodeId } from '../../../src/shared/net'
import { parseQualifiedId, qualifyId } from '../../../src/shared/threadRef'
import { BOT_SHOWN_FILE_VERSION, botFileRef, shownFileRef } from '../../../src/shared/bots/personal/remoteFiles'
import { MAX_BOT_CHAT_ATTACHMENT_BYTES } from '../../../src/shared/bots/personal/methods'
import { BOT_CHAT_STOP_TURN_VERSION, BOT_QUESTION_SEND_VERSION, BOT_SPOKEN_SEND_VERSION } from '../../../src/shared/bots/personal/methodTable'
import { localImagePath, markdownImages } from '../../../src/shared/replyImages'
import { pictureFailure } from '../../../src/renderer/lib/pictureLoad'
import { dispatchMethod } from '../../../src/mms/protocol/handlers'
import type { BotRouter } from '../../../src/mms/bridge/routed/BotRouter'
import type { RemoteBotRegistry } from '../../../src/mms/bridge/routed/RemoteBotRegistry'
import type { BotStore } from '../../../src/mms/bots/store/BotStore'
import type { RoutedClient } from '../../../src/mms/bridge/routed/RoutedClient'
import { computerForbidden } from '../../../src/mms/bridge/routed/computerErrors'
import { keepUsage } from '../../../src/mms/usage/UsageStore'
import type { ProviderUsage } from '../../../src/shared/providerAuth'
import type { BotEngineHost } from '../../../src/mms/bots/activation/BotEngine'
import { botFilesFolder, botManifestDigest } from '../../../src/mms/bots/grants/compile'
import { ProviderInstanceService } from '../../../src/mms/harness/instanceMap'
import { adapterDriver, testHarness } from '../../../src/mms/run/testkit/harness'
import type { BotDefinition } from '../../../src/shared/bots/personal/definition'
import { VendorAdapter, callTool } from '../../run/appToolVendorFixture'
import {  } from '../../access/modes'
import { Fabric, codeOf, type Computer } from './harness'
import { ownedTemp } from '../../support/tmp'
import { WebPictures } from '../../../src/mms/webPictures/WebPictures'
import { WebPictureError } from '../../../src/mms/net-public/publicImageFetch'

describe('a window’s calls about a bot of another computer', () => {
  const fabric = new Fabric()
  let owner: Computer
  let viewer: Computer
  let viewerOnOwner: NodeId
  let ownerOnViewer: NodeId
  let keeper: string
  let q: string
  const registry = (): RemoteBotRegistry => viewer.mms.bridge.remoteBots
  const router = (): BotRouter => viewer.mms.bridge.botRouter
  /**
   * Gives this device the bot back after a check that took it off: once this computer has dropped the bot (its feed
   * said so), then listed again, so no later test meets the drop or the return half way.
   */
  const reachAgain = async () => {
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)).toBeUndefined(), { timeout: 30_000 })
    owner.mms.botPrivacy.set(keeper, false)
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)).toBeDefined(), { timeout: 30_000 })
  }
  const refused = async (call: Promise<unknown>): Promise<{ code?: string; details?: any }> => {
    try {
      await call
    } catch (error) {
      // The error's own code: the harness's `codeOf` prefers a refusal's reason over it.
      const code = (error as { code?: unknown }).code
      return { code: typeof code === 'string' ? code : codeOf(error), details: (error as { details?: unknown }).details }
    }
    throw new Error('The call was not refused.')
  }
  /** The bot calls the viewer's app sent the owner since `from`, by method. */
  const sent = (from: number): string[] =>
    fabric.crossed
      .slice(from)
      .filter((row) => row.from === viewer.endpoint && row.label === 'mousse.botrpc' && row.header.t === 'call' && String(row.header.method).startsWith('bots.'))
      .map((row) => String(row.header.method))
  /** How many chunks of bytes the viewer's app sent the owner on the bulk lane since `from`. */
  const bulkChunks = (from: number): number =>
    fabric.crossed.slice(from).filter((row) => row.from === viewer.endpoint && row.label === 'mousse.put' && row.header.t === 'bytes').length
  const png = (size: number, fill: number): Buffer => {
    const data = Buffer.alloc(size, fill)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data)
    return data
  }
  /** A call from this computer's command line. */
  const fromCli = (method: string, params: unknown) =>
    dispatchMethod(
      {
        mms: viewer.mms,
        connection: { id: 'cli-1', clientType: 'cli', capabilities: new Set(), binding: { profileId: viewer.mms.profileId, epoch: 1 } },
        globalSequence: () => 0
      },
      method,
      params
    )
  /** A call that came to this computer from another one: it never goes on to a third. */
  const fromAnotherComputer = (method: string, params: unknown) =>
    dispatchMethod(
      {
        mms: viewer.mms,
        connection: { id: 'bridge:n', clientType: 'bridge', capabilities: new Set(), binding: { profileId: viewer.mms.profileId, epoch: 1 }, bridgeCaller: { node: 'n', user: 'u' } },
        globalSequence: () => 0
      },
      method,
      params
    )
  const say = (botId: string, text: string) => owner.mms.personalBots!.chat.post({ botId, author: 'bot', kind: 'text', text })
  const ownerChat = () => owner.mms.personalBots!.service.chatList(keeper, {}).messages.map((message) => message.text)

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    viewer = await fabric.computer('viewer')
    const paired = await fabric.pair(owner, viewer)
    viewerOnOwner = paired.callerOnOwner
    ownerOnViewer = paired.ownerOnCaller
    await fabric.settle()
    await fabric.connect(viewer, ownerOnViewer)
    // A real bot starts its first turn on the computer's own providers; what is tested here is what crosses the wire.
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    vi.spyOn(viewer.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    keeper = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Server keeper', description: 'keeper', clientRequestId: 'router-bot-1' })).bot.id
    owner.mms.botPrivacy.set(keeper, false)
    q = qualifyId(ownerOnViewer, keeper)
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)?.offline).toBeUndefined(), { timeout: 30_000 })
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  it('runs a window’s or the command line’s call on the bot’s computer and names the bot as the window does; a call from another computer is refused', async () => {
    const detail = await viewer.dispatch('bots.get', { botId: q })
    expect(detail.summary).toMatchObject({ id: q, name: 'Server keeper' })
    expect((await fromCli('bots.get', { botId: q }) as { summary: { id: string } }).summary.id).toBe(q)

    const from = fabric.crossed.length
    expect(await refused(fromAnotherComputer('bots.get', { botId: q }))).toMatchObject({ code: 'forbidden' })
    expect(await refused(fromAnotherComputer('bots.chat.send', { botId: q, text: 'from a third', clientRequestId: 'hop-send-1' }))).toMatchObject({ code: 'forbidden' })
    expect(sent(from)).toEqual([])
    expect(ownerChat()).not.toContain('from a third')
  }, 60_000)

  it('keeps a plain id on this computer, and never sends a row kept to the bot’s own computer', async () => {
    const mine = (await viewer.mms.personalBots!.service.create({ look: { colour: 'red', accessory: 'hat' }, name: 'Local one', description: 'local', clientRequestId: 'router-local-1' })).bot.id
    const from = fabric.crossed.length
    expect((await viewer.dispatch('bots.get', { botId: mine })).summary).toMatchObject({ id: mine, name: 'Local one' })
    expect(await refused(viewer.dispatch('bots.offers.set', { botId: q, open: false }))).toMatchObject({ code: 'not_available_remotely' })
    expect(sent(from)).toEqual([])
    // And a row the owner does offer goes there.
    expect((await viewer.dispatch('bots.get', { botId: q })).summary.id).toBe(q)
    expect(sent(from)).toEqual(['bots.get'])
  }, 60_000)

  it('takes a window’s Undo of settings a bot there changed as a person’s, once, on that computer; a call from another computer is refused', async () => {
    const store = (owner.mms.personalBots as unknown as { store: BotStore }).store
    owner.mms.settings.set({ appearance: { animationSpeed: 'fast' } })
    store.insertMessage({ id: 'bm_settings_there', botId: keeper, at: new Date().toISOString(), author: 'bot', kind: 'notice', text: '', chips: [], askId: null, error: null, activationId: null, attachments: null, clientRequestId: null, replyTo: null,
      cards: [{ type: 'settings', changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }], kept: { 'appearance.animationSpeed': { from: 'normal', to: 'fast' } } }] })
    const undo = { botId: q, messageId: 'bm_settings_there' }
    expect(await refused(fromAnotherComputer('bots.settings.undo', undo))).toMatchObject({ code: 'forbidden' })
    expect(owner.mms.settings.get().appearance.animationSpeed).toBe('fast')
    expect((await viewer.dispatch('bots.settings.undo', undo)).message.cards).toEqual([{ type: 'settings', changes: [{ name: 'Animation speed', from: 'normal', to: 'fast' }], undone: true }])
    expect(owner.mms.settings.get().appearance.animationSpeed).toBe('normal')
  }, 60_000)

  it('takes a window’s Continue or Stop on what a bot there holds as a person’s; a call from another computer is refused, and a stale batch is hold_settled', async () => {
    const store = (owner.mms.personalBots as unknown as { store: BotStore }).store
    const hold = store.holdChainStep(keeper, 'message', { to: 'bot-elsewhere', toName: 'Ledger', message: 'The disk is full.', sender: { botId: keeper, name: 'Server keeper', chain: 7 }, budgetFrom: 0 })
    expect((await viewer.dispatch('bots.get', { botId: q })).summary.chainHold).toMatchObject({ holdId: hold.holdId, held: 1 })
    const from = fabric.crossed.length
    expect(await refused(fromAnotherComputer('bots.chainHold.answer', { botId: q, holdId: hold.holdId, answer: 'stop' }))).toMatchObject({ code: 'forbidden' })
    expect(sent(from)).toEqual([])
    // The router marks a window's answer as a person's itself: a window's own value is never passed on.
    expect(await viewer.dispatch('bots.chainHold.answer', { botId: q, holdId: hold.holdId, answer: 'stop', window: 'agent' })).toEqual({ sent: 0, stopped: 1, failed: 0 })
    expect(store.chainHold(hold.holdId)?.status).toBe('stopped')
    expect(ownerChat()).toContain('Not sent, as you chose Stop: the message to Ledger.')
    // Answered once: a second answer, from any device, is refused before the bot's computer takes it.
    expect(await refused(viewer.dispatch('bots.chainHold.answer', { botId: q, holdId: hold.holdId, answer: 'continue' }))).toMatchObject({ code: 'hold_settled' })
    expect(sent(from)).toEqual(['bots.chainHold.answer', 'bots.chainHold.answer'])
  }, 60_000)

  it('answers a secret a bot there asks for: told live, taken from a window only, refused in words, and kept there alone', async () => {
    const VALUE = 'made-up-weather-key-4417'
    const requests = owner.mms.secretRequests
    const { threadId } = owner.mms.personalBots!.service.secretHome(keeper)
    const before = viewer.events.length
    const told = () => viewer.events.slice(before).filter((event) => event.type === 'secrets.requests.changed').map((event) => event.data)
    await viewer.dispatch('bots.focus', { botId: q, focused: true })
    try {
      await vi.waitFor(() => expect(registry().chats.openChats()).toMatchObject([{ botId: keeper, attached: true }]), { timeout: 20_000 })
      const opened = told().length
      const asked = requests.request(threadId, { label: 'Weather API key', reason: 'To read the forecast.', name: 'WEATHER_API_KEY' }, { detach: false })
      const other = requests.request('another-thread', { label: 'Not yours', reason: 'x' })
      await vi.waitFor(() => expect(told().length).toBeGreaterThan(opened), { timeout: 20_000 })
      expect(told().every((data) => JSON.stringify(data) === JSON.stringify({ botId: q }))).toBe(true)

      const listed = (await viewer.dispatch('bots.secrets.requests.list', { botId: q })).requests
      expect(listed).toMatchObject([{ label: 'Weather API key', name: 'WEATHER_API_KEY' }])
      const requestId = listed[0].requestId as string
      const answer = { botId: q, requestId, value: VALUE, keep: 'day' }
      // Not from a command line, not for another thread's request, and a value that can't be kept says so in words.
      expect(await refused(fromCli('bots.secrets.requests.answer', answer))).toMatchObject({ code: 'bad_request' })
      const elsewhere = requests.list('another-thread')[0].requestId
      expect(await viewer.dispatch('bots.secrets.requests.answer', { ...answer, requestId: elsewhere })).toEqual({ ok: false, code: 'not_found', error: 'This request has ended.' })
      expect(await viewer.dispatch('bots.secrets.requests.answer', { ...answer, value: 'abc' })).toMatchObject({ ok: false, code: 'invalid' })
      expect(requests.list(threadId)).toHaveLength(1)

      expect(await viewer.dispatch('bots.secrets.requests.answer', answer)).toEqual({ ok: true, name: 'WEATHER_API_KEY' })
      await expect(asked).resolves.toMatchObject({ kind: 'stored', name: 'WEATHER_API_KEY' })
      expect(owner.mms.secretVault.value('WEATHER_API_KEY')).toBe(VALUE)
      expect(viewer.mms.secretVault.value('WEATHER_API_KEY')).toBeUndefined()
      expect((await viewer.dispatch('bots.secrets.requests.list', { botId: q })).requests).toEqual([])
      expect(JSON.stringify(viewer.events.slice(before))).not.toContain(VALUE)

      const again = requests.request(threadId, { label: 'Weather API key', reason: 'Once more.' }, { detach: false })
      expect(await viewer.dispatch('bots.secrets.requests.decline', { botId: q, requestId: requests.list(threadId)[0].requestId })).toEqual({ ok: true })
      await expect(again).resolves.toEqual({ kind: 'declined' })
      requests.decline('another-thread', elsewhere)
      await other
    } finally {
      await viewer.dispatch('bots.focus', { botId: q, focused: false })
    }
  }, 60_000)

  it('tells a computer that needs an update from one that withholds the chat grant, both refusing with no reason', async () => {
    const client = (router() as unknown as { options: { client: RoutedClient } }).options.client
    const store = (owner.mms.personalBots as unknown as { store: BotStore }).store
    const hold = store.holdChainStep(keeper, 'message', { to: 'bot-elsewhere', toName: 'Ledger', message: 'Grant check.', sender: { botId: keeper, name: 'Server keeper', chain: 7 }, budgetFrom: 0 })
    // What the owner's dispatcher answers both for a method it does not have and for a grant this device lacks there.
    const bare = () => computerForbidden({ node: ownerOnViewer, name: 'owner' }, 'unknown')
    const call = () => viewer.dispatch('bots.chainHold.answer', { botId: q, holdId: hold.holdId, answer: 'stop' })
    // This owner lists the method (`net.info`'s `bots`): the refusal is the grant, said plainly, and no update is asked.
    vi.spyOn(client, 'callBot').mockRejectedValueOnce(bare())
    expect(await refused(call())).toMatchObject({ code: 'computer_forbidden', details: { reason: 'capability' } })
    // A computer from before lists no such method, or no bot methods at all: it needs an update.
    for (const listed of [{}, undefined]) {
      vi.spyOn(client, 'callBot').mockRejectedValueOnce(bare())
      vi.spyOn(client, 'botVersions').mockResolvedValueOnce(listed)
      expect(await refused(call())).toMatchObject({ code: 'computer_outdated' })
    }
    expect(store.chainHold(hold.holdId)?.status).toBe('held')
    store.dropChainHolds(keeper)
  }, 60_000)

  it('streams a shown chat to the windows while one shows it, and closes the stream when the last lets go', async () => {
    const before = viewer.events.length
    expect(await viewer.dispatch('bots.focus', { botId: q, focused: true })).toEqual({ routed: true, focused: true })
    await vi.waitFor(() => expect(registry().chats.openChats()).toEqual([{ node: ownerOnViewer, botId: keeper, attached: true }]), { timeout: 20_000 })
    say(keeper, 'The servers are up.')
    await vi.waitFor(
      () => expect(viewer.events.slice(before).some((event) => event.type === 'bots.message' && event.data.botId === q && event.data.message.text === 'The servers are up.')).toBe(true),
      { timeout: 20_000 }
    )
    // A second window on the same chat, then both let go: the stream closes with the last.
    const second = { id: 'window-2', clientType: 'gui' as const, capabilities: new Set<string>(), binding: { profileId: viewer.mms.profileId, epoch: 1 } }
    await dispatchMethod({ mms: viewer.mms, connection: second, globalSequence: () => 0 }, 'bots.focus', { botId: q, focused: true })
    await viewer.dispatch('bots.focus', { botId: q, focused: false })
    expect(registry().chats.openChats()).toHaveLength(1)
    await dispatchMethod({ mms: viewer.mms, connection: second, globalSequence: () => 0 }, 'bots.focus', { botId: q, focused: false })
    expect(registry().chats.openChats()).toEqual([])
    expect(router().attached.state()).toEqual([])
    // Nothing more reaches the windows from a chat nobody shows.
    const after = viewer.events.length
    say(keeper, 'Nobody is looking.')
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    expect(viewer.events.slice(after).filter((event) => event.type === 'bots.message')).toEqual([])
  }, 60_000)

  it('names a thread the bot links in its chat by the bot’s computer, read and streamed; the owner’s own link stays', async () => {
    // The bot links a thread it started there by its plain id: here that id names the thread on the bot's computer.
    const before = viewer.events.length
    await viewer.dispatch('bots.focus', { botId: q, focused: true })
    await vi.waitFor(() => expect(router().attached.state()).toEqual([expect.objectContaining({ open: true })]), { timeout: 20_000 })
    try {
      owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: 'Started mousse://thread/t-plan.' })
      owner.mms.personalBots!.chat.post({ botId: keeper, author: 'owner', kind: 'text', text: 'And mousse://thread/t-mine?' })
      const qualified = `Started mousse://thread/${ownerOnViewer}:t-plan.`
      await vi.waitFor(
        () => expect(viewer.events.slice(before).some((event) => event.type === 'bots.message' && event.data.message.text === qualified)).toBe(true),
        { timeout: 20_000 }
      )
      const texts = (await viewer.dispatch('bots.chat.list', { botId: q })).messages.map((message: { text: string }) => message.text)
      expect(texts).toContain(qualified)
      expect(texts).toContain('And mousse://thread/t-mine?')
    } finally {
      await viewer.dispatch('bots.focus', { botId: q, focused: false })
    }
  }, 60_000)

  it('sends the owner’s links to threads here so that they open there, and the bot repeating one still names a thread here', async () => {
    const thread = viewer.mms.threads.createThread('Fix the build').id
    const ref = `${viewer.mms.computer.id()}:${thread}`
    // A thread of this computer, by its plain link (the owner tagged it in the chat), and an id no thread has.
    await viewer.dispatch('bots.chat.send', { botId: q, text: `Look at mousse://thread/${thread}, not mousse://thread/t-none`, clientRequestId: 'router-links-1' })
    expect(ownerChat()).toContain(`Look at mousse://thread/${ref}, not mousse://thread/t-none`)
    // The bot's computer opens it through its own pairing with this one.
    expect(await owner.dispatch('refs.openThread', { ref }, true)).toMatchObject({ threadId: qualifyId(viewerOnOwner, thread) })
    // The bot repeats the link: read here it still names this computer's thread, not one of the bot's computer.
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: `Repeating mousse://thread/${ref}` })
    const texts = (await viewer.dispatch('bots.chat.list', { botId: q })).messages.map((message: { text: string }) => message.text)
    expect(texts).toContain(`Repeating mousse://thread/${ref}`)
  }, 60_000)

  it('lists the other computers’ bots to a window under their qualified ids, with the computer each lives on, and to the command line; a call from another computer is refused', async () => {
    const home = owner.mms.personalBots!.service.get(keeper).summary.homeThreadId
    expect(home).toEqual(expect.any(String))
    const { bots } = await viewer.dispatch('bots.remote.list', {})
    expect(bots).toEqual([expect.objectContaining({ id: q, name: 'Server keeper', homeThreadId: qualifyId(ownerOnViewer, home!), lives: { node: ownerOnViewer, name: expect.any(String) } })])
    // What the feed adds for this computer's own reading stays here.
    for (const key of ['botId', 'readSeq', 'telling', 'activity']) expect(bots[0]).not.toHaveProperty(key)
    expect((await fromCli('bots.remote.list', {}) as { bots: Array<{ id: string }> }).bots.map((bot) => bot.id)).toEqual([q])
    expect(await refused(fromAnotherComputer('bots.remote.list', {}))).toMatchObject({ code: 'forbidden' })
  }, 60_000)

  it('has a window read a shown chat again when its stream opens, and passes on the reply as the bot writes it', async () => {
    const home = owner.mms.personalBots!.service.get(keeper).summary.homeThreadId!
    const before = viewer.events.length
    const heard = (match: (event: (typeof viewer.events)[number]) => boolean) => viewer.events.slice(before).some(match)
    await viewer.dispatch('bots.focus', { botId: q, focused: true })
    try {
      await vi.waitFor(() => expect(heard((event) => event.type === 'bots.changed' && event.data.botId === q && event.data.reread === true)).toBe(true), { timeout: 20_000 })
      owner.mms.orchestrator.emit('thread-message-updated', { threadId: home, message: { id: 'm_reply_1', role: 'assistant', content: 'Checking the disks', hidden: false } })
      await vi.waitFor(() => expect(viewer.events.slice(before).filter((event) => event.type === 'bots.reply').map((event) => event.data)).toEqual([
        { botId: q, messageId: 'm_reply_1', role: 'assistant', text: 'Checking the disks', added: false }
      ]), { timeout: 20_000 })
    } finally {
      await viewer.dispatch('bots.focus', { botId: q, focused: false })
    }
  }, 60_000)

  it('carries a browser frame between two daemons and never resends a click after losing its reply', async () => {
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)).toBeDefined(), { timeout: 10_000 })
    const host = owner.mms.browserHost
    const threadId = owner.mms.personalBots!.service.get(keeper).summary.homeThreadId!
    const tabId = 'live-tab'
    const documentVersion = 2
    const data = png(120_000, 7).toString('base64')
    const list = vi.spyOn(host, 'listTabs').mockResolvedValue([{
      id: tabId, threadId, documentVersion, title: 'Local page', url: 'https://example.test/private',
      loading: false, canGoBack: false, canGoForward: false
    }])
    const capture = vi.spyOn(host, 'captureFrame').mockResolvedValue({
      tabId, threadId, documentVersion, data, width: 400, height: 300, mimeType: 'image/png', viewport: { width: 400, height: 300 }
    })
    const input = vi.spyOn(host, 'sendInput').mockResolvedValue({ tabId, threadId, documentVersion })
    const view = () => viewer.dispatch('bots.remote.browserView', { botId: q })
    try {
      const initial = await view()
      expect(initial.tabs).toEqual([{ id: tabId, title: 'Local page' }])
      expect(initial.frame.data === data).toBe(true)
      const { frame } = await view()
      const target = { botId: q, tabId, documentVersion: frame.documentVersion }
      const held = await viewer.dispatch('bots.remote.browserControl', { ...target, op: 'take', epoch: frame.control.epoch })
      expect(held.held).toBe(true)
      const from = fabric.crossed.length
      let dropped = false
      fabric.decide = row => {
        if (row.from !== owner.endpoint || row.method !== 'bots.browser.send' || row.header.t !== 'result') return
        fabric.decide = undefined
        dropped = true
        viewer.kill()
        return 'drop'
      }
      const reply = refused(viewer.dispatch('bots.remote.browserControl', {
        ...target, op: 'input', epoch: held.epoch, input: { kind: 'click', x: 0.25, y: 0.5 }
      }))
      await vi.waitFor(() => expect(dropped).toBe(true), { timeout: 10_000 })
      await fabric.restartHelper(viewer)
      await fabric.connect(viewer, ownerOnViewer)
      expect(await reply).toMatchObject({ code: 'computer_offline' })
      await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)).toBeDefined(), { timeout: 10_000 })
      expect((await view()).frame.control.held).toBe(false)
      expect(sent(from).filter(method => method === 'bots.browser.send')).toHaveLength(1)
      expect(input).toHaveBeenCalledTimes(1)
    } finally {
      fabric.decide = undefined
      input.mockRestore()
      capture.mockRestore()
      list.mockRestore()
      host.controls.reconcile([])
    }
  }, 60_000)

  it('sends a write once when its reply is lost: asked for again by the same request id', async () => {
    const send = vi.spyOn(owner.mms.personalBots!.service, 'chatAccept')
    try {
      const dropped = new Promise<void>((resolve) => {
        fabric.decide = (row) => {
          if (row.from !== owner.endpoint || row.method !== 'bots.chat.send' || row.header.t !== 'result') return
          fabric.decide = undefined
          viewer.kill()
          resolve()
          return 'drop'
        }
      })
      const call = viewer.dispatch('bots.chat.send', { botId: q, text: 'once only', clientRequestId: 'router-lost-1' })
      await dropped
      const from = fabric.crossed.length
      await fabric.restartHelper(viewer)
      await fabric.connect(viewer, ownerOnViewer)
      const result = await call
      expect(result.message).toMatchObject({ text: 'once only' })
      // Its result was asked for by the same request id; the call was not sent again.
      const asked = fabric.crossed
        .slice(from)
        .filter((row) => row.from === viewer.endpoint && row.label === 'mousse.botrpc')
        .map((row) => (row.header.t === 'call' ? `call ${String(row.header.method)}` : String(row.header.t)))
        .filter((line) => line === 'result.get' || line === 'call bots.chat.send')
      expect(asked[0]).toBe('result.get')
      expect(send).toHaveBeenCalledTimes(1)
      expect(ownerChat().filter((text) => text === 'once only')).toHaveLength(1)
    } finally {
      send.mockRestore()
    }
  }, 120_000)

  it("hands a voice chat's message to the bot's computer as spoken, and sends one from before that word the message alone", async () => {
    const send = vi.spyOn(owner.mms.personalBots!.service, 'chatAccept')
    const client = viewer.mms.bridge.router.client
    // The class's own, not whatever an earlier test left spied on the instance.
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    try {
      await viewer.dispatch('bots.chat.send', { botId: q, text: 'Spoken here', clientRequestId: 'router-spoken-1', spoken: true })
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Spoken here', spoken: true }))
      const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
        const versions = await offered.apply(client, args)
        return versions && { ...versions, 'bots.chat.send': BOT_SPOKEN_SEND_VERSION - 1 }
      })
      try {
        await viewer.dispatch('bots.chat.send', { botId: q, text: 'Spoken there', clientRequestId: 'router-spoken-2', spoken: true })
      } finally {
        older.mockRestore()
      }
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Spoken there' }))
      expect(send.mock.lastCall![0]).not.toHaveProperty('spoken')
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  it('sends the selected place only to a bot computer that understands it', async () => {
    const source = owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: 'Now retry' })
    const quotes = [{ quote: 0, messageId: source.id, part: 0, start: 4, end: 9, before: 'Now ', after: '' }]
    const text = '> retry\n\nwhy?'
    const send = (clientRequestId: string) => viewer.dispatch('bots.chat.send', { botId: q, text, quotes, clientRequestId })
    expect((await send('router-quote-new')).message).toMatchObject({ text, quotes })
    const client = viewer.mms.bridge.router.client
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
      const versions = await offered.apply(client, args)
      return versions && { ...versions, 'bots.chat.send': 6 }
    })
    try {
      const { message } = await send('router-quote-old')
      expect(message.text).toBe(text)
      expect(message.quotes).toBeUndefined()
    } finally { older.mockRestore() }
  }, 60_000)

  it("hands which question a reply answers to the bot's computer, and sends one from before that word the reply alone", async () => {
    const send = vi.spyOn(owner.mms.personalBots!.service, 'chatAccept')
    const client = viewer.mms.bridge.router.client
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    const questionId = 'q_00000000-0000-4000-8000-000000000000'
    try {
      await viewer.dispatch('bots.chat.send', { botId: q, text: 'Sunday', clientRequestId: 'router-question-1', replyTo: 'bm_asked', questionId })
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Sunday', replyTo: 'bm_asked', questionId }))
      const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
        const versions = await offered.apply(client, args)
        return versions && { ...versions, 'bots.chat.send': BOT_QUESTION_SEND_VERSION - 1 }
      })
      try {
        await viewer.dispatch('bots.chat.send', { botId: q, text: 'Saturday', clientRequestId: 'router-question-2', replyTo: 'bm_asked', questionId })
      } finally {
        older.mockRestore()
      }
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Saturday', replyTo: 'bm_asked' }))
      expect(send.mock.lastCall![0]).not.toHaveProperty('questionId')
    } finally {
      send.mockRestore()
    }
  }, 60_000)

  it("hands Stop's turn to the bot's computer, and sends one from before that word the Stop alone", async () => {
    const stop = vi.spyOn(owner.mms.personalBots!.service, 'chatStop')
    const client = viewer.mms.bridge.router.client
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    try {
      await viewer.dispatch('bots.chat.stop', { botId: q, activationId: 'act_gone' })
      // With the computer it came from, whose Stop it is.
      expect(stop).toHaveBeenLastCalledWith(expect.any(String), 'act_gone', expect.stringMatching(/^nod_/))
      const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
        const versions = await offered.apply(client, args)
        return versions && { ...versions, 'bots.chat.stop': BOT_CHAT_STOP_TURN_VERSION - 1 }
      })
      try {
        await viewer.dispatch('bots.chat.stop', { botId: q, activationId: 'act_gone' })
      } finally {
        older.mockRestore()
      }
      expect(stop.mock.lastCall![1]).toBeUndefined()
    } finally {
      stop.mockRestore()
    }
  }, 60_000)

  it('replays a stale folder approval refusal and grants only the requested read on a fresh answer', async ({ onTestFinished }) => {
    const service = owner.mms.personalBots!.service
    const store = (owner.mms.personalBots as unknown as { store: BotStore }).store
    const fixture = ownedTemp('routed-folder-approval-')
    onTestFinished(() => fixture.close())
    const folder = fixture.path
    writeFileSync(fixture.child('dummy.txt'), 'approval fixture')
    const askId = 'esc_00000000-0000-0000-0000-000000000158'
    expect(store.insertEscalation({
      id: askId, botId: keeper, activationId: 'fixture', dispatchN: 1, toolCallId: null, kind: 'escalate',
      permission: { files: { folder, access: 'read' } }, reason: 'Read the fixture.', createdAt: store.now(),
      expiresAt: null, mode: 'ask', fingerprint: askId, title: null, note: null, messageId: null
    })).toBe(true)
    const params = { botId: q, change: { add: { path: folder, scope: 'folder', access: 'read' } }, askId }
    const method = 'bots.fileAccess.set'
    const apply = vi.spyOn(service, 'fileAccessSet')
    try {
      const revision = (await viewer.dispatch('bots.fileAccess.get', { botId: q })).setting.revision
      const stale = { ...params, expectedRevision: revision + 1 }
      expect(await refused(viewer.dispatch(method, stale))).toMatchObject({ code: 'conflict', details: { reason: 'stale' } })
      const dropped = new Promise<void>((resolve) => {
        fabric.decide = (row) => {
          if (row.from !== owner.endpoint || row.method !== method || row.header.t !== 'error') return
          fabric.decide = undefined
          viewer.kill()
          resolve()
          return 'drop'
        }
      })
      const from = fabric.crossed.length
      const reply = refused(viewer.dispatch(method, stale))
      await dropped
      await fabric.restartHelper(viewer)
      await fabric.connect(viewer, ownerOnViewer)
      expect(await reply).toMatchObject({ code: 'conflict', details: { reason: 'stale' } })
      const wire = fabric.crossed.slice(from).filter((row) => row.from === viewer.endpoint && row.label === 'mousse.botrpc')
      const requests = wire.filter((row) => row.header.t === 'call' && row.method === method)
      expect(requests).toHaveLength(1)
      expect(wire.some((row) => row.header.t === 'result.get' && row.header.id === requests[0]!.header.id)).toBe(true)
      expect(apply).toHaveBeenCalledTimes(2)
      expect(store.escalation(askId)?.status).toBe('open')
      expect(service.fileAccessGet(keeper).setting.revision).toBe(revision)

      const wrongFolder = { add: { path: fixture.child('other'), scope: 'folder', access: 'read' } }
      expect(await refused(viewer.dispatch(method, { ...params, change: wrongFolder, expectedRevision: revision }))).toMatchObject({
        code: 'conflict', details: { reason: 'invalid_answer' }
      })
      expect(store.escalation(askId)?.status).toBe('open')
      const view = await viewer.dispatch(method, { ...params, expectedRevision: revision })
      expect(view.entries.filter((entry: { kind: string }) => entry.kind === 'folder')).toMatchObject([{ access: 'read' }])
      expect(store.escalation(askId)?.status).toBe('allowed_bot')
      expect(await refused(viewer.dispatch(method, { ...params, expectedRevision: view.setting.revision }))).toMatchObject({
        code: 'conflict', details: { reason: 'ask_answered' }
      })
      expect(service.fileAccessGet(keeper).setting.revision).toBe(view.setting.revision)
    } finally {
      fabric.decide = undefined
      apply.mockRestore()
    }
  }, 120_000)

  it('refuses a write at once while the owner is away and keeps nothing to send; the chat reads from the copy', async () => {
    // The chat was shown once, so the viewer holds its copy.
    await viewer.dispatch('bots.focus', { botId: q, focused: true })
    await vi.waitFor(() => expect(registry().chats.messages(ownerOnViewer, keeper).length).toBeGreaterThan(0), { timeout: 20_000 })
    await viewer.dispatch('bots.focus', { botId: q, focused: false })

    const heardFrom = viewer.events.length
    await fabric.away(owner)
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)?.offline).toBe(true), { timeout: 30_000 })
    // The windows are told to list again, and list the bot as offline.
    expect(viewer.events.slice(heardFrom).some((event) => event.type === 'bots.changed' && event.data.remote === true)).toBe(true)
    expect((await viewer.dispatch('bots.remote.list', {})).bots).toEqual([expect.objectContaining({ id: q, lives: { node: ownerOnViewer, name: expect.any(String), offline: true } })])
    const from = fabric.crossed.length
    const started = Date.now()
    expect(await refused(viewer.dispatch('bots.chat.send', { botId: q, text: 'while away', clientRequestId: 'router-away-1' }))).toMatchObject({ code: 'computer_offline' })
    expect(Date.now() - started).toBeLessThan(1_000)
    const copy = await viewer.dispatch('bots.chat.list', { botId: q })
    expect(copy.stale).toBe(true)
    expect(copy.messages.map((message: { text: string }) => message.text)).toContain('The servers are up.')

    // Back: the refused message was never kept to send.
    await fabric.back(owner)
    await fabric.connect(viewer, ownerOnViewer)
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)?.offline).toBeUndefined(), { timeout: 30_000 })
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(sent(from).filter((method) => method === 'bots.chat.send')).toEqual([])
    expect(ownerChat()).not.toContain('while away')
    const live = await viewer.dispatch('bots.chat.list', { botId: q })
    expect(live.stale).toBeUndefined()
    await vi.waitFor(async () => expect((await viewer.dispatch('bots.remote.list', {})).bots[0].lives).toEqual({ node: ownerOnViewer, name: expect.any(String) }), { timeout: 10_000 })
  }, 120_000)

  it('answers a chat read from the copy when the owner is connected but does not answer in time', async () => {
    const options = (router() as unknown as { options: { readWaitMs?: number } }).options
    options.readWaitMs = 500
    // The call never reaches the owner, and the link stays up: the viewer hears nothing back, as from a slow owner.
    fabric.decide = (row) =>
      row.from === viewer.endpoint && row.label === 'mousse.botrpc' && row.header.t === 'call' && row.header.method === 'bots.chat.list' ? 'drop' : undefined
    try {
      expect(registry().row(ownerOnViewer, keeper)?.offline).toBeUndefined()
      const started = Date.now()
      const copy = await viewer.dispatch('bots.chat.list', { botId: q })
      expect(Date.now() - started).toBeLessThan(4_000)
      expect(copy.stale).toBe(true)
      expect(copy.messages.map((message: { text: string }) => message.text)).toContain('The servers are up.')
    } finally {
      fabric.decide = undefined
      delete options.readWaitMs
    }
  }, 60_000)

  it('passes on why the bot’s computer refused an action, and only that', async () => {
    const no = await refused(viewer.dispatch('bots.actions.answer', { botId: q, actionId: 'act_missing', digest: 'none', answer: 'send' }))
    expect(no.code).toBe('conflict')
    expect(no.details).toEqual({ node: ownerOnViewer, name: expect.any(String), reason: 'bot_action_gone' })
  }, 60_000)

  it('lets go of what a window showed when its connection ends or drops', async () => {
    const ended = new AbortController()
    const first = { id: 'window-ends', clientType: 'gui' as const, capabilities: new Set<string>(), binding: { profileId: viewer.mms.profileId, epoch: 1 }, lifetime: ended.signal }
    await dispatchMethod({ mms: viewer.mms, connection: first, globalSequence: () => 0 }, 'bots.focus', { botId: q, focused: true })
    expect(registry().chats.openChats()).toHaveLength(1)
    ended.abort()
    expect(registry().chats.openChats()).toEqual([])

    // A window whose socket drops: the server says the connection closed.
    const dropped = { id: 'window-drops', clientType: 'gui' as const, capabilities: new Set<string>(), binding: { profileId: viewer.mms.profileId, epoch: 1 } }
    await dispatchMethod({ mms: viewer.mms, connection: dropped, globalSequence: () => 0 }, 'bots.focus', { botId: q, focused: true })
    expect(registry().chats.openChats()).toHaveLength(1)
    viewer.mms.domains!.notifyConnectionClosed('window-drops')
    expect(registry().chats.openChats()).toEqual([])
    expect(router().attached.state()).toEqual([])
  }, 60_000)

  it('refuses staged ids from a window, and a copy of the bot’s files to a call from another computer; nothing is sent', async () => {
    const from = fabric.crossed.length
    // Only this computer stages files, from the paths a window gives: a window never names another device's staged ids.
    const staged = await refused(viewer.dispatch('bots.chat.send', { botId: q, text: 'Mine', clientRequestId: 'router-staged-1', staged: [`bst_${'a'.repeat(32)}`] }))
    expect(staged.code).toBe('invalid_params')
    expect(await refused(fromAnotherComputer('bots.remote.file', { botId: q, path: 'images/chart.png' }))).toMatchObject({ code: 'forbidden' })
    expect(sent(from)).toEqual([])
    expect(ownerChat()).not.toContain('Mine')
  }, 60_000)

  it('refuses a call too large to send, and sends nothing', async () => {
    const from = fabric.crossed.length
    const no = await refused(viewer.dispatch('bots.chat.send', { botId: q, text: 'x'.repeat(50 * 1024), clientRequestId: 'router-large-1' }))
    expect(no.code).toBe('too_large')
    expect(sent(from)).toEqual([])
  }, 60_000)

  it('sends a picture to the bot with its message, its bytes on the bulk lane, and shows the bot’s pictures here from a copy read from its files', async () => {
    const mine = join(viewer.home, 'outbox')
    mkdirSync(mine, { recursive: true })
    const picture = png(70 * 1024, 1)
    writeFileSync(join(mine, 'pic.png'), picture)
    // A reply with a picture keeps the message it answers.
    const asked = owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: 'Send me a picture.' })
    const from = fabric.crossed.length
    const { message } = await viewer.dispatch('bots.chat.send', { botId: q, text: 'Look', clientRequestId: 'router-pic-1', attachments: [{ name: 'pic.png', path: join(mine, 'pic.png') }], replyTo: asked.id })
    // One send, with "Work on threads" off on the owner: the send opened, the file's bytes on the bulk lane (no file
    // ahead of the message), then the message naming it; the bot's computer has it in the bot's files.
    expect(sent(from)).toEqual(['bots.send.open', 'bots.chat.send'])
    expect(bulkChunks(from)).toBeGreaterThan(0)
    expect(message.attachments).toEqual([{ name: 'pic.png', mime: 'image/png', image: true, path: expect.stringMatching(/^attachments\/.+\/pic\.png$/) }])
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    const there = owner.mms.personalBots!.service.chatList(keeper, {}).messages.find((row) => row.text === 'Look')!
    expect(there.attachments).toEqual([{ name: 'pic.png', path: join(folder, message.attachments[0].path) }])
    expect(readFileSync(there.attachments![0]!.path).equals(picture)).toBe(true)
    expect(message.replyTo).toMatchObject({ id: asked.id, text: 'Send me a picture.' })
    expect(there.replyTo).toMatchObject({ id: asked.id })
    // The window shows it from a file of this computer, the same bytes.
    const shown = await viewer.dispatch('bots.remote.file', { botId: q, path: message.attachments[0].path })
    expect(shown).toMatchObject({ name: 'pic.png', size: picture.length })
    expect(shown.path.startsWith(viewer.home)).toBe(true)
    expect(readFileSync(shown.path).equals(picture)).toBe(true)

    // The bot's picture: read from its files folder there, a page at a time, into a copy here.
    const made = png(90 * 1024, 2)
    mkdirSync(join(folder, 'images'), { recursive: true })
    writeFileSync(join(folder, 'images', 'chart.png'), made)
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: 'Here is the chart.', attachments: [{ name: 'chart.png', path: join(folder, 'images', 'chart.png') }] })
    const page = await viewer.dispatch('bots.chat.list', { botId: q })
    const reply = page.messages.find((row: { text: string }) => row.text === 'Here is the chart.')
    expect(reply.attachments).toEqual([{ name: 'chart.png', mime: 'image/png', image: true, path: 'images/chart.png' }])
    expect(JSON.stringify(page)).not.toContain(folder)
    const before = fabric.crossed.length
    const copy = await viewer.dispatch('bots.remote.file', { botId: q, path: 'images/chart.png' })
    expect(readFileSync(copy.path).equals(made)).toBe(true)
    expect(sent(before)).toEqual(['bots.chat.file', 'bots.chat.file', 'bots.chat.file'])
  }, 60_000)

  it('opens the bytes a newer message hands under the same name, the same size and first page as the copy here', async () => {
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    mkdirSync(join(folder, 'clips'), { recursive: true })
    const path = join(folder, 'clips', 'take.mp4')
    const first = Buffer.alloc(100 * 1024, 4)
    writeFileSync(path, first)
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: 'Take one.', attachments: [{ name: 'take.mp4', path }] })
    const idOf = async (text: string): Promise<string> => (await viewer.dispatch('bots.chat.list', { botId: q })).messages.find((row: { text: string }) => row.text === text).id
    const one = await viewer.dispatch('bots.remote.file', { botId: q, path: 'clips/take.mp4', messageId: await idOf('Take one.') })
    expect(readFileSync(one.path).equals(first)).toBe(true)

    // The bot hands the file again under its name: only its last byte differs.
    const second = Buffer.from(first)
    second[second.length - 1] = 5
    writeFileSync(path, second)
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: 'Take two.', attachments: [{ name: 'take.mp4', path }] })
    const two = await viewer.dispatch('bots.remote.file', { botId: q, path: 'clips/take.mp4', messageId: await idOf('Take two.') })
    expect(readFileSync(two.path).equals(second)).toBe(true)
  }, 60_000)

  it('shows a picture the bot’s words name by its full path there, read from its files folder by its place; one elsewhere, one gone and one this device may no longer use say why', async () => {
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    const made = png(60 * 1024, 3)
    mkdirSync(join(folder, 'mocks', 'system instructions'), { recursive: true })
    writeFileSync(join(folder, 'mocks', 'system instructions', 'panel.png'), made)
    const inside = join(folder, 'mocks', 'system instructions', 'panel.png')
    const gone = join(folder, 'mocks', 'gone.png')
    const elsewhere = join(owner.home, 'Desktop', 'panel.png')
    // A message whose picture has no copy (`keepPictures`), as those from before copies were kept.
    const { chat } = owner.mms.personalBots!
    const copying = vi.spyOn(chat as unknown as { keepPictures(id: string): void }, 'keepPictures').mockImplementation(() => {})
    chat.post({ botId: keeper, author: 'bot', kind: 'text', text: `The mocks:\n\n![Panel](<${inside}>)\n![Gone](<${gone}>)\n![Desktop](<${elsewhere}>)` })
    copying.mockRestore()
    // The window has the bot's words as the bot wrote them: full paths of that computer.
    const page = await viewer.dispatch('bots.chat.list', { botId: q })
    const words = page.messages.find((row: { text: string }) => row.text.startsWith('The mocks:')).text as string
    const [panel, missing, outside] = markdownImages(words).map((image) => botFileRef(localImagePath(image.src)!, parseQualifiedId(q)!.id))
    expect([panel, missing, outside]).toEqual(['mocks/system instructions/panel.png', 'mocks/gone.png', undefined])

    const before = fabric.crossed.length
    const copy = await viewer.dispatch('bots.remote.file', { botId: q, path: panel })
    expect(readFileSync(copy.path).equals(made)).toBe(true)
    expect(sent(before).every((method) => method === 'bots.chat.file')).toBe(true)
    expect(pictureFailure(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: missing })))).toBe('missing')

    // Taking the bot out of this device's reach hides it, including files it has already read.
    owner.mms.botPrivacy.set(keeper, true)
    try {
      const refusal = await refused(viewer.dispatch('bots.remote.file', { botId: q, path: panel }))
      expect(pictureFailure(refusal)).toBe('missing')
    } finally {
      await reachAgain()
    }
  }, 60_000)

  it('shows a picture the bot’s words show by its full path outside its files folder (a worktree’s screenshot), read through the message; never one the owner’s words name or the message does not show', async () => {
    // The screenshot as a bot names it on Windows: a drive path with forward slashes, in a worktree, not its files folder.
    const shots = join(owner.home, 'wt', 'thread-ef5a55', '.mousse-dev', 'qa', 'shots')
    mkdirSync(shots, { recursive: true })
    const made = png(70 * 1024, 6)
    writeFileSync(join(shots, 'guided.png'), made)
    writeFileSync(join(shots, 'other.png'), png(1024, 7))
    const shot = join(shots, 'guided.png').replaceAll('\\', '/')
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: `The onboarding:\n\n![New Mousse onboarding](${shot})` })
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'owner', kind: 'text', text: `Mine: ![Mine](${shot})` })
    const page = await viewer.dispatch('bots.chat.list', { botId: q })
    const idOf = (start: string): string => page.messages.find((row: { text: string }) => row.text.startsWith(start)).id
    const words = page.messages.find((row: { text: string }) => row.text.startsWith('The onboarding:')).text as string
    // The window names it as it reads the words: the path there, through the message that shows it.
    const path = localImagePath(markdownImages(words)[0]!.src)!
    expect(botFileRef(path, parseQualifiedId(q)!.id)).toBeUndefined()
    const ref = shownFileRef(idOf('The onboarding:'), path)!

    const before = fabric.crossed.length
    const copy = await viewer.dispatch('bots.remote.file', { botId: q, path: ref })
    expect(readFileSync(copy.path).equals(made)).toBe(true)
    expect(copy.path.startsWith(viewer.home)).toBe(true)
    expect(sent(before).every((method) => method === 'bots.chat.file')).toBe(true)

    // The owner's words name the same file: never handed over. Nor a file beside it the message does not show.
    expect(pictureFailure(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: shownFileRef(idOf('Mine:'), path)! })))).toBe('missing')
    expect(pictureFailure(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: shownFileRef(idOf('The onboarding:'), path.replace('guided.png', 'other.png'))! })))).toBe('missing')

    // A computer from before such pictures reads only its files folder, so it finds none there: it needs an update, not
    // "File not found".
    const client = viewer.mms.bridge.router.client
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
      const versions = await offered.apply(client, args)
      return versions && { ...versions, 'bots.chat.file': BOT_SHOWN_FILE_VERSION - 1 }
    })
    try {
      expect(pictureFailure(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: shownFileRef(idOf('The onboarding:'), path.replace('guided.png', 'gone.png'))! })))).toBe('update_there')
    } finally {
      older.mockRestore()
    }
  }, 60_000)

  it('shows a picture from the web the bot’s words show, fetched and kept by the bot’s computer alone; this device gets nothing once taken off the bot', async () => {
    const picture = png(50 * 1024, 5)
    const fetched: string[] = []
    // The web, scripted on the bot's computer; this computer must never fetch at all.
    ;(owner.mms as unknown as { webPicturesKept: WebPictures }).webPicturesKept = new WebPictures({
      folder: join(owner.home, 'web-pictures-test'),
      fetch: async (url) => {
        fetched.push(url)
        if (url.includes('inside.example')) throw new WebPictureError('blocked_address', 'private')
        return { bytes: picture, mimeType: 'image/png' }
      }
    })
    ;(viewer.mms as unknown as { webPicturesKept: WebPictures }).webPicturesKept = new WebPictures({
      folder: join(viewer.home, 'web-pictures-test'),
      fetch: async () => { throw new Error('The viewing computer fetched from the web.') }
    })
    const tower = 'https://upload.example/Tower_(1889).png'
    owner.mms.personalBots!.chat.post({ botId: keeper, author: 'bot', kind: 'text', text: `Found it:

![Tower](${tower})
![Router](https://inside.example/a.png)` })
    const page = await viewer.dispatch('bots.chat.list', { botId: q })
    const message = page.messages.find((row: { text: string }) => row.text.startsWith('Found it:'))
    const read = (src: string, offset?: number) => viewer.dispatch('bots.chat.webPicture', { botId: q, messageId: message.id, src, ...(offset ? { offset } : {}) })

    const before = fabric.crossed.length
    // In pages, joined here; only the one call crosses, and the web is asked once, there.
    const first = await read(tower)
    const bytes = [Buffer.from(first.dataB64, 'base64')]
    let received = bytes[0]!.length
    while (received < first.size) {
      const piece = await read(tower, received)
      bytes.push(Buffer.from(piece.dataB64, 'base64'))
      received += bytes.at(-1)!.length
    }
    expect(Buffer.concat(bytes).equals(picture)).toBe(true)
    expect(new Set(sent(before))).toEqual(new Set(['bots.chat.webPicture']))
    expect(fetched).toEqual([tower])

    // Why one could not be read crosses as a reason the window words; an address the words don't show is never fetched.
    expect(pictureFailure(await refused(read('https://inside.example/a.png')))).toBe('blocked')
    expect(pictureFailure(await refused(read('https://evil.example/leak?k=1')))).toBe('missing')
    expect(fetched).toEqual([tower, 'https://inside.example/a.png'])

    owner.mms.botPrivacy.set(keeper, true)
    try {
      expect(pictureFailure(await refused(read(tower)))).toBe('missing')
    } finally {
      await reachAgain()
    }
  }, 60_000)

  it('sends an SVG by its name or by its bytes, as a phone does, never reads one back, and refuses a way out of the bot’s files and a link out of them', async () => {
    const mine = join(viewer.home, 'outbox')
    mkdirSync(mine, { recursive: true })
    const logoSvg = '<svg xmlns="http://www.w3.org/2000/svg"/>'
    writeFileSync(join(mine, 'logo.svg'), logoSvg)
    const from = fabric.crossed.length
    // Named SVG: the bot's computer takes it as a file in the bot's folder, and never sends its bytes back to be shown.
    const { message: logo } = await viewer.dispatch('bots.chat.send', { botId: q, text: 'Logo', clientRequestId: 'router-svg-1', attachments: [{ name: 'logo.svg', path: join(mine, 'logo.svg') }] })
    expect(sent(from)).toEqual(['bots.send.open', 'bots.chat.send'])
    const logoThere = owner.mms.personalBots!.service.chatList(keeper, {}).messages.find((row) => row.text === 'Logo')!
    expect(readFileSync(logoThere.attachments![0]!.path, 'utf8')).toBe(logoSvg)
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: logo.attachments[0].path }))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
    // One that names itself a picture goes the same way.
    const sneakySvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>'
    writeFileSync(join(mine, 'sneaky.png'), sneakySvg)
    const again = fabric.crossed.length
    const { message: sneaky } = await viewer.dispatch('bots.chat.send', { botId: q, text: 'Sneaky', clientRequestId: 'router-svg-2', attachments: [{ name: 'sneaky.png', path: join(mine, 'sneaky.png') }] })
    expect(sent(again)).toEqual(['bots.send.open', 'bots.chat.send'])
    const there = owner.mms.personalBots!.service.chatList(keeper, {}).messages.find((row) => row.text === 'Sneaky')!
    expect(readFileSync(there.attachments![0]!.path, 'utf8')).toBe(sneakySvg)
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: sneaky.attachments[0].path }))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: '../../secret.png' }))).toMatchObject({ code: 'invalid_params' })
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: '/etc/hosts' }))).toMatchObject({ code: 'invalid_params' })
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'drawing.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    writeFileSync(join(owner.home, 'outside.png'), 'not the bot’s')
    symlinkSync(join(owner.home, 'outside.png'), join(folder, 'link.png'))
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: 'drawing.svg' }))).toMatchObject({ code: 'conflict', details: { reason: 'svg' } })
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: 'link.png' }))).toMatchObject({ code: 'stream_unknown' })
  }, 60_000)

  it('sends and reads a bot’s file over 25 MiB, as large as one attached here, and refuses a larger one before anything goes', async () => {
    const mine = join(viewer.home, 'outbox')
    mkdirSync(mine, { recursive: true })
    const large = join(mine, 'clip.mov')
    writeFileSync(large, png(64 * 1024, 7))
    truncateSync(large, 25 * 1024 * 1024 + 1)
    const from = fabric.crossed.length
    await viewer.dispatch('bots.chat.send', { botId: q, text: 'Clip', clientRequestId: 'router-large-1', attachments: [{ name: 'clip.mov', path: large }] })
    expect(sent(from)).toEqual(['bots.send.open', 'bots.chat.send'])
    const there = owner.mms.personalBots!.service.chatList(keeper, {}).messages.find((row) => row.text === 'Clip')!
    expect(readFileSync(there.attachments![0]!.path).equals(readFileSync(large))).toBe(true)
    // Past the limit: refused here, and nothing goes.
    const huge = join(mine, 'huge.mov')
    writeFileSync(huge, '')
    truncateSync(huge, MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
    const before = fabric.crossed.length
    expect(await refused(viewer.dispatch('bots.chat.send', { botId: q, text: 'Huge', clientRequestId: 'router-large-2', attachments: [{ name: 'huge.mov', path: huge }] })))
      .toMatchObject({ code: 'bot_attachment_refused' })
    expect(sent(before)).toEqual([])
    // A file the bot made over 25 MiB opens here whole; past the limit, its computer refuses it.
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    mkdirSync(folder, { recursive: true })
    const made = join(folder, 'report.bin')
    writeFileSync(made, png(64 * 1024, 9))
    truncateSync(made, 25 * 1024 * 1024 + 1)
    const copy = (await viewer.dispatch('bots.remote.file', { botId: q, path: 'report.bin' })) as { path: string; size: number }
    expect(copy.size).toBe(25 * 1024 * 1024 + 1)
    expect(readFileSync(copy.path).equals(readFileSync(made))).toBe(true)
    writeFileSync(join(folder, 'huge.bin'), '')
    truncateSync(join(folder, 'huge.bin'), MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
    expect(await refused(viewer.dispatch('bots.remote.file', { botId: q, path: 'huge.bin' }))).toMatchObject({ code: 'too_large' })
  }, 120_000)

  it('says plainly that a computer from before larger files or SVG needs an update, and sends it nothing', async () => {
    const client = viewer.mms.bridge.router.client
    // The class's own, not whatever an earlier test left spied on the instance.
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    const reporting = (change: (versions: Record<string, number>) => Record<string, number>) =>
      vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
        const versions = await offered.apply(client, args)
        return versions && change(versions)
      })
    const name = router().computer(ownerOnViewer).name
    const mine = join(viewer.home, 'outbox')
    mkdirSync(mine, { recursive: true })
    const large = join(mine, 'older.mov')
    writeFileSync(large, '')
    truncateSync(large, 25 * 1024 * 1024 + 1)
    writeFileSync(join(mine, 'older.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
    const send = (text: string, file: string) =>
      viewer.dispatch('bots.chat.send', { botId: q, text, clientRequestId: `router-older-${text}`, attachments: [{ name: file, path: join(mine, file) }] })
    const outdated = { code: 'bot_attachment_refused', message: expect.stringContaining(`Update Mousse on ${name}`), details: { reason: 'computer_outdated', name } }
    const failure = (call: Promise<unknown>) => call.then(() => { throw new Error('The call was not refused.') }, (error: unknown) => error)
    // Each row: what the bot's computer reports, the file, and what crosses (nothing, when it is refused here).
    const rows: Array<[string, (versions: Record<string, number>) => Record<string, number>, string, string[] | 'update']> = [
      ['sends from before larger files', (versions) => ({ ...versions, 'bots.send.open': 1 }), 'older.mov', 'update'],
      // A computer that takes sends took an SVG ahead of a message before sends came.
      ['sends from before larger files', (versions) => ({ ...versions, 'bots.send.open': 1 }), 'older.svg', ['bots.send.open', 'bots.chat.send']],
      ['no sends, parts from before', ({ 'bots.send.open': _open, ...rest }) => ({ ...rest, 'bots.chat.send': 1, 'bots.stage': 1 }), 'older.svg', 'update'],
      ['no sends, parts from before', ({ 'bots.send.open': _open, ...rest }) => ({ ...rest, 'bots.chat.send': 1, 'bots.stage': 1 }), 'older.mov', 'update'],
      ['no sends, parts that take SVG', ({ 'bots.send.open': _open, ...rest }) => ({ ...rest, 'bots.chat.send': 1 }), 'older.svg', ['bots.stage', 'bots.chat.send']]
    ]
    for (const [index, [label, change, file, crosses]] of rows.entries()) {
      const spy = reporting(change)
      try {
        const from = fabric.crossed.length
        if (crosses === 'update') {
          expect(await failure(send(`r${index}`, file)), label).toMatchObject(outdated)
          expect(sent(from), label).toEqual([])
        } else {
          await send(`r${index}`, file)
          expect(sent(from), label).toEqual(crosses)
        }
      } finally {
        spy.mockRestore()
      }
    }
    // A file the bot made that its computer, from before larger files, would not read here: an update there opens it.
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'older.bin'), '')
    truncateSync(join(folder, 'older.bin'), MAX_BOT_CHAT_ATTACHMENT_BYTES + 1)
    const spy = reporting((versions) => ({ ...versions, 'bots.chat.file': 2 }))
    try {
      expect(await failure(viewer.dispatch('bots.remote.file', { botId: q, path: 'older.bin' })))
        .toMatchObject({ code: 'too_large', message: expect.stringContaining(`Update Mousse on ${name}`), details: { reason: 'computer_outdated', name } })
    } finally {
      spy.mockRestore()
    }
  }, 120_000)

  it('sends each file ahead of the message, a part at a time, to a computer from before sends', async () => {
    // The owner as the viewer sees one from before `bots.send.open`.
    const client = viewer.mms.bridge.router.client
    // The class's own, not whatever an earlier test left spied on the instance.
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
      const versions = await offered.apply(client, args)
      if (!versions) return versions
      const { 'bots.send.open': _open, ...rest } = versions
      return { ...rest, 'bots.chat.send': 1 }
    })
    try {
      const mine = join(viewer.home, 'outbox')
      mkdirSync(mine, { recursive: true })
      const picture = png(40 * 1024, 3)
      writeFileSync(join(mine, 'old.png'), picture)
      const from = fabric.crossed.length
      await viewer.dispatch('bots.chat.send', { botId: q, text: 'Older', clientRequestId: 'router-old-1', attachments: [{ name: 'old.png', path: join(mine, 'old.png') }] })
      expect(sent(from)).toEqual(['bots.stage', 'bots.stage', 'bots.chat.send'])
      expect(bulkChunks(from)).toBe(0)
      const there = owner.mms.personalBots!.service.chatList(keeper, {}).messages.find((row) => row.text === 'Older')!
      expect(readFileSync(there.attachments![0]!.path).equals(picture)).toBe(true)
    } finally {
      older.mockRestore()
    }
  }, 60_000)

  it('refuses the bytes of a send for a bot the device no longer reaches, and holds none of them', async () => {
    const other = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Disk keeper', description: 'disks', clientRequestId: 'router-bot-2' })).bot.id
    owner.mms.botPrivacy.set(other, false)
    const session = await viewer.mms.bridge.router.client.reach(ownerOnViewer)
    const bytes = png(300 * 1024, 4)
    const manifest = { botId: other, send: `snd_${'6'.repeat(32)}`, items: [{ size: bytes.length, blob: `blb_${createHash('sha256').update(bytes).digest('hex')}` }] }
    const open = async () => (await session.rpc('bots.send.open', manifest, { id: newId('rpc'), idem: `open-${newId('rpc')}`, deadlineMs: 20_000 })) as { items: Array<{ stage: string; received: number }> }
    const { stage } = (await open()).items[0]!
    // The device is left out of the bot's Devices: its bytes go nowhere.
    owner.mms.botPrivacy.set(other, true)
    expect(await refused(session.putStaged!(stage, 0, bytes))).toMatchObject({ code: 'stream_unknown' })
    // Back in reach, the send holds nothing of them.
    owner.mms.botPrivacy.set(other, false)
    expect((await open()).items[0]!.received).toBe(0)
  }, 60_000)

  it('refuses a key the bot’s computer does not take from another device, and sends nothing', async () => {
    const from = fabric.crossed.length
    const no = await refused(viewer.dispatch('bots.chat.send', { botId: q, text: 'hi', clientRequestId: 'router-key-1', ceiling: 'full' }))
    expect(no.code).toBe('invalid_params')
    expect(sent(from)).toEqual([])
    expect(ownerChat()).not.toContain('hi')
  }, 60_000)

  it('tells a window that shows the chat what is left of the provider the bot talks on there, never this computer’s own reading, and each change', async () => {
    const bots = owner.mms.personalBots!
    // The owner's entries and their kept readings, set by hand: no provider is read on either computer.
    let talk = { instanceId: 'entry-a', model: 'model-a' }
    const slots = vi.spyOn(bots, 'ownerSlots').mockImplementation(() => ({ talk, work: null }))
    const listing = vi.spyOn(owner.mms.harness!, 'llmProviders').mockResolvedValue([
      { id: 'openrouter', instanceId: 'entry-a', label: 'Router A', models: [{ id: 'model-a', label: 'Model A' }] },
      { id: 'zai', instanceId: 'entry-b', label: 'Router B', models: [{ id: 'model-b', label: 'Model B' }] }
    ] as never)
    const listed = vi.spyOn(owner.mms.providerAccess, 'usageSlots').mockReturnValue([{ id: 'entry-a', label: 'Router A', instanceId: 'entry-a' }, { id: 'entry-b', label: 'Router B', instanceId: 'entry-b' }])
    const reading = (id: string, left: number, extra: Partial<ProviderUsage> = {}): ProviderUsage => ({ id, label: id, status: 'available', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: left }], ...extra })
    keepUsage(owner.mms, reading('entry-a', 64, {
      plan: 'Max', source: 'via proxy at 127.0.0.1:8317', windows: [],
      accounts: [{ id: 'acct-1', label: 'owner@example.com', windows: [{ id: 'five_hour', label: '5-hour', remainingPercent: 64 }] }]
    }))
    // This computer's own reading of an entry of the same name is of its own sign-ins.
    keepUsage(viewer.mms, reading('entry-a', 99))
    const before = viewer.events.length
    const told = () => viewer.events.slice(before).filter((event) => event.type === 'bots.usage').map((event) => event.data as { botId: string; usage: any })
    // The rows changed there, as saving a pick says (the bot's stream may still be open there from before).
    bots.events.emit('changed', { botId: keeper })
    await viewer.dispatch('bots.focus', { botId: q, focused: true })
    try {
      await vi.waitFor(() => expect(told().at(-1)).toMatchObject({
        botId: q,
        usage: { state: 'shown', provider: 'openrouter', limits: [{ label: '5-hour', left: 64, steps: [] }], accounts: { active: 1, total: 1 }, readAt: expect.any(String) }
      }), { timeout: 20_000 })
      // Only what the header shows: no account, proxy, plan, nor this computer's own reading (99% left).
      expect(JSON.stringify(told().map((event) => event.usage))).not.toMatch(/owner@example\.com|acct-1|127\.0\.0\.1|Max|"left":99/)
      // A new reading there reaches the window.
      keepUsage(owner.mms, reading('entry-a', 12))
      await vi.waitFor(() => expect(told().at(-1)?.usage.limits).toEqual([{ label: '5-hour', left: 12 }]), { timeout: 20_000 })
      // The bot is moved to another entry there: the window hears that entry's usage.
      keepUsage(owner.mms, reading('entry-b', 80))
      talk = { instanceId: 'entry-b', model: 'model-b' }
      bots.events.emit('changed', { botId: keeper })
      await vi.waitFor(() => expect(told().at(-1)?.usage).toMatchObject({ state: 'shown', provider: 'zai', limits: [{ label: '5-hour', left: 80 }] }), { timeout: 20_000 })
    } finally {
      await viewer.dispatch('bots.focus', { botId: q, focused: false })
      slots.mockRestore()
      listing.mockRestore()
      listed.mockRestore()
    }
  }, 60_000)

  // Each computer names the computers it pairs with by node ids of its own (the new networking): the owner's id for
  // Studio is not the viewer's. A thread the owner's bot started on a further computer comes with that computer's helper
  // identity, and the viewer names it by its own id for that computer: Studio's by its id for Studio, its own by its
  // plain id, and one on a computer it does not pair with as it came. Last here: it pairs a third computer.
  it('names the threads the bot started on a third computer and on the viewer as the viewer names them, in what the owner answers and in the list', async () => {
    const studio = await fabric.computer('studio')
    const studioOnOwner = (await fabric.pair(owner, studio)).callerOnOwner
    const studioOnViewer = (await fabric.pair(studio, viewer)).ownerOnCaller
    await fabric.settle()
    expect(studioOnViewer).not.toBe(studioOnOwner)
    const unpaired = newId('node')
    const at = new Date().toISOString()
    const started = (threadId: string, title: string, node?: NodeId) => {
      const computerKey = node && owner.mms.netEngine.endpointOf(node)
      return { threadId: node ? qualifyId(node, threadId) : threadId, title, status: 'running' as const, startedAt: at, updatedAt: at, ...(computerKey ? { computerKey } : {}) }
    }
    const threads = [
      started('here', 'On the owner'),
      started('s1', 'On Studio', studioOnOwner),
      started('mine', 'On the viewer', viewerOnOwner),
      { ...started('far', 'Not paired with the viewer'), threadId: qualifyId(unpaired, 'far'), computerKey: 'ab'.repeat(32) }
    ]
    expect(threads.slice(1, 3).every((thread) => typeof thread.computerKey === 'string')).toBe(true)
    const service = owner.mms.personalBots!.service
    const get = service.get.bind(service)
    vi.spyOn(service, 'get').mockImplementation((botId) => {
      const detail = get(botId)
      return { ...detail, summary: { ...detail.summary, threads } }
    })
    // Its id, and `!` for a row marked unreached: shown in the window, never opened or read there.
    const ids = (listed: Array<{ threadId: string; unreached?: true }> | undefined) => listed?.map((thread) => `${thread.threadId}${thread.unreached ? '!' : ''}`)
    const expected = [qualifyId(ownerOnViewer, 'here'), qualifyId(studioOnViewer, 's1'), 'mine', `${qualifyId(unpaired, 'far')}!`]
    try {
      const { summary } = await viewer.dispatch('bots.get', { botId: q })
      expect(ids(summary.threads)).toEqual(expected)
      // What every computer knows a computer by stays with the router: a window has no use for it.
      expect(JSON.stringify(summary)).not.toContain('computerKey')
      // The list reads the feed's row: the same threads, named the same way.
      const row = registry().row(ownerOnViewer, keeper)!
      vi.spyOn(registry(), 'rows').mockReturnValue([{ ...row, threads }])
      const { bots } = await viewer.dispatch('bots.remote.list', {})
      expect(ids(bots[0].threads)).toEqual(expected)
    } finally {
      vi.mocked(service.get).mockRestore()
      vi.mocked(registry().rows).mockRestore?.()
    }
  }, 120_000)

  it('lists the bot’s files folder there for its side panel, a folder at a time, and opens a file from it as a copy here; never this computer’s folder', async () => {
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)).toBeDefined(), { timeout: 30_000 })
    const folder = owner.mms.personalBots!.service.filesFolderOf(keeper)
    mkdirSync(join(folder, 'reports', '2026'), { recursive: true })
    writeFileSync(join(folder, 'reports', 'week.md'), '# Week 50')
    writeFileSync(join(folder, 'reports', '2026', 'plan.txt'), 'plan')
    writeFileSync(join(folder, 'brief.pdf'), 'pdf')
    // This computer has a folder at the same place for a bot of the same id: it is never what the panel lists.
    const here = botFilesFolder(viewer.mms.getProfileHomeDir(), keeper)
    mkdirSync(here, { recursive: true })
    writeFileSync(join(here, 'viewer-only.txt'), 'not the bot’s')

    const before = fabric.crossed.length
    const top = await viewer.dispatch('bots.remote.files', { botId: q, path: '' })
    expect(top.entries.map((entry: { name: string }) => entry.name)).toEqual(expect.arrayContaining(['reports', 'brief.pdf']))
    expect(top.entries.map((entry: { name: string }) => entry.name)).not.toContain('viewer-only.txt')
    expect(top.entries).toContainEqual({ name: 'reports', kind: 'directory' })
    expect(top.entries).toContainEqual({ name: 'brief.pdf', kind: 'file', size: 3 })
    // Folders first.
    const kinds = top.entries.map((entry: { kind: string }) => entry.kind)
    expect(kinds).toEqual([...kinds].sort((a, b) => (a === b ? 0 : a === 'directory' ? -1 : 1)))
    expect(await viewer.dispatch('bots.remote.files', { botId: q, path: 'reports' })).toEqual({ entries: [
      { name: '2026', kind: 'directory' },
      { name: 'week.md', kind: 'file', size: 9 }
    ] })
    // The raw id goes to the bot's computer, which answers inside that bot's folder.
    expect(new Set(sent(before))).toEqual(new Set(['bots.files.list']))
    const copy = await viewer.dispatch('bots.remote.file', { botId: q, path: 'reports/week.md' })
    expect(readFileSync(copy.path, 'utf8')).toBe('# Week 50')
    expect(copy.path.startsWith(here)).toBe(false)
  }, 60_000)

  it('moves a bot of that computer here from a window, and back as a private one, with its files', async () => {
    const mover = (await owner.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Mover', description: 'mover', clientRequestId: 'router-bot-move' })).bot.id
    owner.mms.botPrivacy.set(mover, false)
    const there = owner.mms.personalBots!.filesFolder(mover)
    const here = viewer.mms.personalBots!.filesFolder(mover)
    mkdirSync(there, { recursive: true })
    const film = createHash('sha512').update('film').digest().toString('hex').repeat(2_000)
    writeFileSync(join(there, 'film.mp4'), film)
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, mover)).toBeDefined(), { timeout: 30_000 })

    await viewer.dispatch('bots.transfer', { botId: qualifyId(ownerOnViewer, mover), targetNode: 'this_computer' })
    expect(readFileSync(join(here, 'film.mp4'), 'utf8')).toBe(film)

    viewer.mms.botPrivacy.set(mover, true)
    await viewer.dispatch('bots.transfer', { botId: mover, targetNode: ownerOnViewer })
    expect(readFileSync(join(there, 'film.mp4'), 'utf8')).toBe(film)
    expect(owner.mms.botPrivacy.private(mover)).toBe(true)
  }, 60_000)

  it('lists no bot files for the wrong computer, a bot of this one, a call from another computer, a device taken off the bot or a computer from before', async () => {
    await vi.waitFor(() => expect(registry().row(ownerOnViewer, keeper)).toBeDefined(), { timeout: 30_000 })
    const from = fabric.crossed.length
    // A bot of this computer opens its own folder here; another computer's call never goes on to a third.
    expect(await refused(viewer.dispatch('bots.remote.files', { botId: keeper, path: '' }))).toMatchObject({ code: 'invalid_params' })
    expect(await refused(fromAnotherComputer('bots.remote.files', { botId: q, path: '' }))).toMatchObject({ code: 'forbidden' })
    // A computer this one does not know, or a bot that computer does not list: nothing is asked.
    expect(await refused(viewer.dispatch('bots.remote.files', { botId: qualifyId(newId('node'), keeper), path: '' }))).toMatchObject({ code: 'bot_not_found' })
    expect(await refused(viewer.dispatch('bots.remote.files', { botId: qualifyId(ownerOnViewer, 'bot-000000000000'), path: '' }))).toMatchObject({ code: 'bot_not_found' })
    // A way out of the folder is refused here before anything goes.
    expect(await refused(viewer.dispatch('bots.remote.files', { botId: q, path: '../other' }))).toMatchObject({ code: 'invalid_params' })
    expect(sent(from)).toEqual([])

    // Taken off the bot there, this device is told the folder is not there, not what is in it.
    owner.mms.botPrivacy.set(keeper, true)
    try {
      const refusal = await refused(viewer.dispatch('bots.remote.files', { botId: q, path: '' }))
      // Refused there, or already dropped here: either way, not there.
      expect(['stream_unknown', 'bot_not_found']).toContain(refusal.code)
    } finally {
      await reachAgain()
    }

    // A computer from before the method is asked to update, and sent nothing.
    const client = viewer.mms.bridge.router.client
    const offered = (Object.getPrototypeOf(client) as RoutedClient).botVersions
    const older = vi.spyOn(client, 'botVersions').mockImplementation(async (...args) => {
      const { 'bots.files.list': _list, ...rest } = (await offered.apply(client, args)) ?? {}
      return rest
    })
    try {
      const before = fabric.crossed.length
      const name = router().computer(ownerOnViewer).name
      expect(await refused(viewer.dispatch('bots.remote.files', { botId: q, path: '' }))).toMatchObject({ code: 'computer_outdated', details: { name } })
      expect(sent(before)).toEqual([])
    } finally {
      older.mockRestore()
    }

    // Asking what that computer takes fails on the way: said as the call itself would be (away), so a window keeps what
    // it read, never as an error of this computer's own.
    const unreached = vi.spyOn(client, 'botVersions').mockRejectedValue(new NetError('peer_offline'))
    try {
      expect(await refused(viewer.dispatch('bots.remote.files', { botId: q, path: '' }))).toMatchObject({ code: 'computer_offline' })
    } finally {
      unreached.mockRestore()
    }
  }, 60_000)
})

describe('a paired-device picture reaches the host bot’s model', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('opens an uploaded JPG in the original chat with computer use off', async () => {
    const jpg = await sharp({ create: { width: 12, height: 8, channels: 3, background: '#ce23f6' } }).jpeg().toBuffer()
    const pick = { instanceId: 'claude', model: 'fixture' }
    const reply = 'I received the attached JPG.'
    const turns: string[] = []
    const adapter = new VendorAdapter(async ({ input, mcp }) => {
      turns.push(input.threadId)
      const path = input.prompt.match(/^- screenshot[.]jpg: (.+)$/m)?.[1]
      if (!mcp || !path) return 'The message had no readable attachment.'
      const result = await callTool(mcp, 'view_chat_attachment', { path })
      return result.content?.some((part) => part.type === 'image' && part.mimeType === 'image/jpeg' && part.data === jpg.toString('base64'))
        ? reply
        : 'The JPG did not reach the model.'
    })
    const owner = await fabric.computer('image-host', (mms) => {
      const instances = new ProviderInstanceService({
        store: { read: () => ({ instances: { claude: { driver: 'claude', enabled: true } } }), write: () => {} }
      })
      const harness = testHarness({
        profileHome: mms.config.getHomeDir(),
        drivers: [adapterDriver(adapter, { toolControl: 'exact', botControl: 'exact' })],
        instances
      })
      mms.harness = harness
      mms.orchestrator.setHarness(harness)
      const host = (mms.personalBots as unknown as { host: BotEngineHost }).host
      host.harness = harness
      host.models = { resolve: async () => ({ selection: pick }), markLimited: () => {} }
      mms.settings.set({ agentAccess: { computerUse: false }, provider: { ...pick, llmProvider: 'claude-subscription' } })
    })
    await owner.mms.start()
    const viewer = await fabric.computer('image-sender')
    const { callerOnOwner, ownerOnCaller } = await fabric.pair(owner, viewer)
    await fabric.settle()
    await fabric.connect(viewer, ownerOnCaller)
    const definition: BotDefinition = {
      format: 2, id: 'attachment-qa', name: 'Attachment QA', description: 'Reads uploads.',
      look: { colour: 'teal', accessory: 'cap' }, owner: { kind: 'person', id: 'self' },
      placement: { kind: 'this_computer' }, role: 'test',
      main: { key: 'main', title: 'Main', agent: { instructions: '' }, model: { mode: 'auto' } },
      context: [], triggers: { manual: true },
      permissions: { tools: [], appTools: ['threads'], mcp: [], skills: [], workspace: null, budget: { maxActiveMs: 60_000 }, audience: 'owner' }
    }
    const bots = owner.mms.personalBots!
    const draft = bots.save(definition)
    bots.publish(definition.id, draft.draftHash)
    bots.approve(definition.id, botManifestDigest(definition.permissions))
    owner.mms.botPrivacy.set(definition.id, false)

    const path = join(viewer.home, 'screenshot.jpg')
    writeFileSync(path, jpg)
    const botId = qualifyId(ownerOnCaller, definition.id)
    const { message } = await viewer.dispatch('bots.chat.send', {
      botId, text: 'What is in this screenshot?', clientRequestId: 'paired-attachment',
      attachments: [{ name: 'screenshot.jpg', path }]
    })
    expect(message.attachments).toEqual([{ name: 'screenshot.jpg', mime: 'image/jpeg', image: true, path: expect.stringMatching(/^attachments[/]/) }])
    const messages = () => bots.service.chatList(definition.id).messages
    const response = await vi.waitFor(() => {
      const answer = messages().find((row) => row.author === 'bot' && row.replyTo?.id === message.id)
      expect(answer).toBeDefined()
      return answer!
    }, { timeout: 30_000 })
    expect(response.text).toBe(reply)
    expect(turns).toHaveLength(1)
    expect(owner.mms.orchestrator.computerUseSetup().peek(turns[0]!)).toBeUndefined()
    expect(messages().filter((row) => row.kind === 'ask')).toEqual([])
    expect(bots.launchedThreads(definition.id)).toEqual([])
  }, 60_000)
})
