/**
 * What work started on the PC brings to a third computer, seen there (docs/plans/access-by-device.md, section 2). Three
 * real daemons over the engine: the PC, a laptop and a Mac. The laptop and the Mac know nothing of each other, and
 * everything enters through the calls of a window or of an agent's tools: nothing here asks the way out itself.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { BotEngineHost } from '../../src/mms/bots/activation/BotEngine'
import type { Starter } from '../../src/shared/access'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import { adapterDriver, testHarness } from '../../src/mms/run/testkit/harness'
import { botTag } from '../../src/shared/botLink'
import type { NodeId } from '../../src/shared/net'
import { DEFAULT_PERMISSION_MODE } from '../../src/shared/permissionMode'
import { qualifyId } from '../../src/shared/threadRef'
import { Fabric, type Computer } from '../netEngine/checks/harness'
import { PI } from '../run/phase6Fixture'
import { ScriptedPi } from '../run/subagentWorld'
import { give } from './modes'

type Told = { text: string; isError?: boolean }
/** What the Mac says to work of the laptop, which it doesn't know. */
const CAME = 'This work also came from a device that may not do that'

describe('what arrives at a third computer', () => {
  const fabric = new Fabric()
  let pc: Computer, mac: Computer, laptop: Computer
  let lap: NodeId, pcOnLaptop: NodeId, pcOnMac: NodeId, macOnPc: NodeId
  /** Alpha is on the PC, Beta on the Mac, Loki on the laptop. */
  let alpha: string, beta: string, loki: string
  let macThread: string
  /** The thread on the PC that an agent on the Mac writes to. */
  let pcThread = ''
  const told = new Map<string, Told>()
  const held = new Map<string, () => void>()
  /** Every word an agent on the Mac was given, one on the laptop, and one in `pcThread`. */
  let arrived = ''
  let onLaptop = ''
  let onPc = ''
  let n = 0

  /** The agent of every turn: it does what its message says, with the tools of its own turn. */
  const agent = (mms: MousseMainService) => testHarness({
    // Every call goes through Mousse's own registry, which holds a bot to its permissions.
    drivers: [adapterDriver(new ScriptedPi(async ({ prompt, threadId, runId }) => {
      if (mms === mac.mms) arrived += `${prompt}\n`
      if (mms === laptop.mms) onLaptop += `${prompt}\n`
      if (mms === pc.mms && threadId === pcThread) onPc += `${prompt}\n`
      const word = /\b(tell-\w+)\b(?![\s\S]*\btell-)/.exec(prompt)?.[1]
      if (prompt.includes('Hold on.')) return new Promise<string>((resolve) => held.set(runId, () => resolve('Done.')))
      if (!word) return 'Done.'
      const asks = word.startsWith('tell-ask')
      const onMac = word.startsWith('tell-mac')
      if (mms !== (asks ? laptop : onMac ? mac : pc).mms) return 'Done.'
      const to = prompt.includes(`${word} the bot`) ? { thread: 'bot:Beta' } : { threadId: qualifyId(macOnPc, macThread) }
      const [tool, args] = asks ? ['message_parent', { content: 'Which branch? tell-reply' }]
        : word === 'tell-mac1' ? ['message_parent', { content: 'Which branch?' }]
        : word === 'tell-mac2' ? ['thread_send', { threadId: qualifyId(pcOnMac, pcThread), content: 'Said from the Mac.' }]
        : word === 'tell-start' ? ['thread_create', { kind: 'thread', computer: lap, title: 'On the laptop', message: 'tell-ask1' }]
        : word === 'tell-reply' ? ['thread_send', { threadId: JSON.parse(told.get('tell-start')!.text).threadId, content: 'Use main.' }]
        : ['thread_send', { ...to, content: `Said for ${word}.` }]
      const out = await mms.orchestrator.mcpToolRegistry().call(tool as string, { ...(args as object), clientRequestId: `req-${word}` }, {
        credential: { threadId, runId, provider: 'codex', accessLevel: 'manage', binding: 'drained_turn', current: () => true } as never,
        toolCallId: `call-${word}`,
        signal: new AbortController().signal
      })
      told.set(word, { text: out.text, ...(out.isError ? { isError: true } : {}) })
      return 'Told.'
    }), { toolControl: 'exact', botControl: 'exact' })],
    profileHome: mms.getProfileHomeDir()
  })

  beforeAll(async () => {
    ;[pc, mac, laptop] = [await fabric.computer('pc'), await fabric.computer('mac'), await fabric.computer('laptop')]
    ;({ callerOnOwner: lap, ownerOnCaller: pcOnLaptop } = await fabric.pair(pc, laptop))
    ;({ callerOnOwner: pcOnMac, ownerOnCaller: macOnPc } = await fabric.pair(mac, pc))
    await fabric.settle()
    await fabric.connect(laptop, pcOnLaptop)
    await fabric.connect(pc, lap)
    await fabric.connect(pc, macOnPc)
    give(pc, lap, 'full')
    give(mac, pcOnMac, 'full')
    give(laptop, pcOnLaptop, 'full')
    for (const c of [pc, mac, laptop]) {
      await c.mms.start()
      c.mms.settings.set({ provider: PI })
      c.mms.orchestrator.setHarness(agent(c.mms))
      vi.spyOn(c.mms.harness, 'checkPolicy').mockReturnValue({ ok: true })
      vi.spyOn(c.mms.harness, 'nativeToolNames').mockReturnValue({ ok: true, names: [] })
      const host = (c.mms.personalBots as unknown as { host: BotEngineHost }).host
      host.models = { resolve: async () => ({ selection: PI }), markLimited: () => {} } as never
    }
    const make = async (c: Computer, name: string) => {
      const { bot } = await c.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name, description: `${name} helps.`, clientRequestId: `make-${name}` })
      c.mms.personalBots!.setFullTrust(bot.id, true)
      return bot.id
    }
    alpha = await make(pc, 'Alpha')
    beta = await make(mac, 'Beta')
    loki = await make(laptop, 'Loki')
    macThread = mac.mms.threads.createThread('On the Mac').id
    await vi.waitFor(() => expect(pc.mms.personalBots!.tools.bots!.list(alpha, 'local').map((bot) => bot.name).sort()).toEqual(['Beta', 'Loki']), { timeout: 30_000 })
  }, 180_000)
  afterEach(() => { for (const end of held.values()) end() })
  afterAll(async () => { await fabric.close() }, 60_000)

  // Threads here are made listed (`started`): one found empty when the list is read again waits for a window's first
  // message, which has to name the settings it shows.
  const heard = async (word: string): Promise<Told> => {
    await vi.waitFor(() => expect(told.has(word)).toBe(true), { timeout: 20_000 })
    return told.get(word)!
  }

  it('from a thread: the PC’s own message, and nothing of the laptop’s', async () => {
    const [mine, theirs] = ['Mine', 'The laptop’s'].map((name) => pc.mms.threads.createThread(name, undefined, undefined, { started: true }).id) as [string, string]
    for (const id of [mine, theirs]) pc.mms.threads.updateThreadMeta(id, { permissionMode: 'full' })
    await laptop.dispatch('orchestrator.send', { threadId: qualifyId(pcOnLaptop, theirs), content: 'tell-lap1 the thread', mode: 'agent', clientRequestId: `send-${++n}` })
    expect((await heard('tell-lap1')).text).toContain(CAME)
    await pc.dispatch('orchestrator.send', { threadId: mine, content: 'tell-me1 the thread', mode: 'agent', clientRequestId: `send-${++n}` })
    await heard('tell-me1')
    await vi.waitFor(() => expect(arrived).toContain('Said for tell-me1.'), { timeout: 15_000 })
    // A tag of Beta in the thread's message, passed on by its agent.
    const chip = botTag(qualifyId(macOnPc, beta), 'Beta')
    await laptop.dispatch('orchestrator.send', { threadId: qualifyId(pcOnLaptop, theirs), content: `${chip} tell-lap5 the bot`, mode: 'agent', clientRequestId: `send-${++n}` })
    expect((await heard('tell-lap5')).text).toContain(CAME)
    await pc.dispatch('orchestrator.send', { threadId: mine, content: `${chip} tell-me5 the bot`, mode: 'agent', clientRequestId: `send-${++n}` })
    await vi.waitFor(() => expect(arrived).toContain('Said for tell-me5.'), { timeout: 15_000 })
    expect(arrived).not.toMatch(/tell-lap[15]/)
  }, 60_000)

  it('from a thread the PC’s started on the laptop: its question, whose answer goes back; from one opened there: nothing', async () => {
    const mine = pc.mms.threads.createThread('Starts one', undefined, undefined, { started: true }).id
    pc.mms.threads.updateThreadMeta(mine, { permissionMode: 'full' })
    await pc.dispatch('orchestrator.send', { threadId: mine, content: 'tell-start', mode: 'agent', clientRequestId: `send-${++n}` })
    expect(JSON.parse((await heard('tell-start')).text)).toMatchObject({ firstMessage: 'sent' })
    expect((await heard('tell-ask1')).text).toContain('"to":"thread"')
    expect(JSON.parse((await heard('tell-reply')).text)).toMatchObject({ runId: expect.any(String) })
    await vi.waitFor(() => expect(onLaptop).toContain('Use main.'), { timeout: 15_000 })
    // The turn the question woke is the PC's, as the run that started the thread was.
    expect(pc.mms.runEngine.listRuns(mine, { limit: 5 }).map((run) => run.starter)).toEqual(['local', 'local'])

    // The laptop's own thread, and its own turn in the thread the PC's started.
    const theirs = laptop.mms.threads.createThread('Its own', undefined, undefined, { started: true }).id
    const started = laptop.mms.threads.listAllThreads().find((thread) => thread.name === 'On the laptop')!.id
    for (const [threadId, word] of [[theirs, 'tell-ask2'], [started, 'tell-ask3']] as const) {
      await laptop.dispatch('orchestrator.send', { threadId, content: word, mode: 'agent', clientRequestId: `send-${++n}` })
      expect((await heard(word)).text, word).toContain('no parent to message')
    }
    expect(laptop.mms.orchestrator.parentMessages!.waiting(pcOnLaptop)).toEqual([])
    expect(pc.mms.runEngine.listRuns(mine, { limit: 5 })).toHaveLength(2)
  }, 60_000)

  it('from a thread opened on the Mac from the PC by hand: it is told to write to the PC itself, and the PC takes that', async () => {
    give(pc, macOnPc, 'full')
    await fabric.connect(mac, pcOnMac)
    const { thread } = await pc.dispatch('threads.create', { node: macOnPc, name: 'By hand' })
    const there = qualifyId(macOnPc, mac.mms.threads.listAllThreads().find((one) => one.name === 'By hand')!.id)
    expect(thread.id).toBe(there)
    pcThread = pc.mms.threads.createThread('Written to').id
    const say = (content: string, shown = {}) => pc.dispatch('orchestrator.send', { threadId: there, content, mode: 'agent', clientRequestId: `send-${++n}`, ...shown })
    // Its first message names the mode the window shows, as a window's does.
    await say('tell-mac1', { expect: { permissionMode: thread.permissionMode ?? DEFAULT_PERMISSION_MODE } })
    const { text } = await heard('tell-mac1')
    expect(text).toContain('This thread was opened by hand from pc computer, so no thread there started it. If you need one there, message it with thread_send.')
    await say('tell-mac2')
    expect(JSON.parse((await heard('tell-mac2')).text)).toMatchObject({ runId: expect.any(String) })
    await vi.waitFor(() => expect(onPc).toContain('Said from the Mac.'), { timeout: 15_000 })
  }, 60_000)

  it('from a bot: the PC’s own message, and nothing of the laptop’s', async () => {
    // Named or tagged, Beta is refused in the same words at once: nothing says that a message waits for the Mac.
    const says = (text: string) => laptop.dispatch('bots.chat.send', { botId: qualifyId(pcOnLaptop, alpha), text, clientRequestId: `send-${++n}` })
    for (const [word, text] of [['tell-lap2', 'tell-lap2 the bot'], ['tell-lap4', `${botTag(qualifyId(macOnPc, beta), 'Beta')} tell-lap4 the bot`]] as const) {
      await says(text)
      expect((await heard(word)).text, word).toContain(CAME)
    }
    // Were Beta listed to the laptop's turn, the message itself is held.
    const bots = pc.mms.personalBots as unknown as { elsewhereNow(starter: Starter): unknown }
    const asOwner = bots.elsewhereNow.bind(bots, 'local')
    const listed = vi.spyOn(bots, 'elsewhereNow').mockImplementation(asOwner)
    await laptop.dispatch('bots.chat.send', { botId: qualifyId(pcOnLaptop, alpha), text: 'tell-lap3 the bot', clientRequestId: `send-${++n}` })
    expect((await heard('tell-lap3')).text).toContain(CAME)
    listed.mockRestore()
    await pc.dispatch('bots.chat.send', { botId: alpha, text: 'tell-me2 the bot', clientRequestId: `send-${++n}` })
    await heard('tell-me2')
    await vi.waitFor(() => expect(arrived).toContain('Said for tell-me2.'), { timeout: 15_000 })
    expect(arrived).not.toMatch(/tell-lap[234]/)
  }, 60_000)

  it('from a chat of a bot on the laptop: the tag written there from the PC, and not one written on the laptop', async () => {
    const chip = botTag(qualifyId(macOnPc, beta), 'Beta')
    await laptop.dispatch('bots.chat.send', { botId: loki, text: `${chip} from the laptop`, clientRequestId: `send-${++n}` })
    await pc.dispatch('bots.chat.send', { botId: qualifyId(lap, loki), text: `${chip} from the PC`, clientRequestId: `send-${++n}` })
    await vi.waitFor(() => expect(arrived).toContain('from the PC'), { timeout: 20_000 })
    expect(arrived).not.toContain('from the laptop')
  }, 60_000)

  it('whatever ends the bot’s turns does it as the device that asked, so nothing the PC’s turn has on the Mac is stopped as its own', async () => {
    const { bot } = await pc.mms.personalBots!.service.create({ look: { colour: 'teal', accessory: 'cap' }, name: 'Gamma', description: 'Helps.', clientRequestId: 'make-Gamma' })
    const stopped = vi.spyOn(pc.mms.orchestrator, 'stopThread')
    for (const [method, params] of [['bots.chat.clear', {}], ['bots.memory.wipe', { keep: 'saved' }], ['bots.reset', {}], ['bots.delete', {}]] as const) {
      const before = new Set(held.keys())
      await pc.dispatch('bots.chat.send', { botId: bot.id, text: 'Hold on.', clientRequestId: `send-${++n}` })
      const runId = await vi.waitFor(() => {
        const started = [...held.keys()].find((id) => !before.has(id))
        expect(started).toBeDefined()
        return started!
      }, { timeout: 15_000 })
      stopped.mockClear()
      const done = laptop.dispatch(method, { botId: qualifyId(pcOnLaptop, bot.id), ...params })
      await vi.waitFor(() => expect(stopped, method).toHaveBeenCalled(), { timeout: 15_000 })
      expect(stopped.mock.calls.map(([, , options]) => options?.starter), method).toEqual([lap])
      // This agent notices a stop only when it answers.
      held.get(runId)!()
      await done
    }
    stopped.mockRestore()
  }, 90_000)
})
