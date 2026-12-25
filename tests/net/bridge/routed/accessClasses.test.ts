/**
 * Every remote method has an access class (`shared/net/accessClasses.ts`), and "Work on threads from
 * this device" off (`net_node_policy.work`) leaves a device to view threads; its bot level is separate. Over two real daemons
 * paired with each other, each the receiver in turn. What is checked is the receiver's dispatcher, the one place every
 * call and every lookup of a saved result passes.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { newId, type NodeId, type RpcId } from '../../../../src/shared/net'
import type { RoutedAgentMark } from '../../../../src/shared/bridge/routed'
import {
  ACCESS_CLASSES,
  METHOD_ACCESS
} from '../../../../src/shared/net/accessClasses'
import { ACCESS_PRESETS, accessPreset, accessPresetOf } from '../../../../src/shared/net/accessPresets'
import type { MousseMainService } from '../../../../src/mms/MousseMainService'
import type { BridgeNodePolicy } from '../../../../src/shared/net/local'
import { cleanupAll, cleanups, linked } from './routerFixture'

let t: Awaited<ReturnType<typeof linked>>
beforeAll(async () => {
  t = await linked()
  // The caller lets its other computers work on its threads too, so the owner can call it.
  await t.callerComputer.dispatch('netEngine.workOnThreads', { enabled: true }, true)
}, 120_000)
afterAll(cleanupAll)

describe('the access table', () => {
  it('classes every method another device can call here, in every family, and names none that is not there', () => {
    const registered = t.owner.net.runtime().rpc.methods()
    // Each family is there: Net's own, routed rows and transport, the phone API, lists, the hub, bots and speech.
    for (const name of ['net.info', 'authority.transfer.import', 'routed.orchestrator.send', 'routed.stage.open', 'thread.snapshot', 'bridge.dispatch', 'bots.create', 'speech.listen'])
      expect(registered, name).toContain(name)
    expect(registered.filter((name) => !Object.hasOwn(METHOD_ACCESS, name))).toEqual([])
    expect(Object.keys(METHOD_ACCESS).filter((name) => !registered.includes(name))).toEqual([])
    for (const value of Object.values(METHOD_ACCESS)) expect(ACCESS_CLASSES).toContain(value)
  })
})

describe('speech (dictation and read-aloud)', () => {
  it('is admitted for every access preset and refused only to a blocked device', async () => {
    // Deleting a model, changing speech settings and Voice Learning change this computer: they follow "Work on threads".
    const manage = ['speech.delete', 'speech.configure', 'speech.setLearning']
    const speech = Object.keys(METHOD_ACCESS).filter((name) => name.startsWith('speech.') && !manage.includes(name))
    expect(speech).toContain('speech.listen')
    // Its own class, which no device switch reads: not the bots class it shared before.
    for (const method of speech) expect(METHOD_ACCESS[method as keyof typeof METHOD_ACCESS], method).toBe('speech')
    for (const method of manage) expect(METHOD_ACCESS[method as keyof typeof METHOD_ACCESS], method).toBe('work')
    const peer = t.callerHere
    const admitted = (method: string): boolean => {
      try {
        t.owner.net.runtime().rpc.authorizedMethod(method, peer)
        return true
      } catch {
        return false
      }
    }
    try {
      for (const preset of ACCESS_PRESETS) {
        await t.policy({ ...preset.fields })
        for (const method of speech) expect(admitted(method), `${preset.id}: ${method}`).toBe(true)
        for (const method of manage) expect(admitted(method), `${preset.id}: ${method}`).toBe(preset.fields.work)
      }
      // The one device-level rule speech had, and keeps: a blocked device gets nothing.
      await t.policy({ blocked: true })
      for (const method of speech) expect(admitted(method), method).toBe(false)
    } finally {
      await t.policy({ ...accessPreset('work').fields, blocked: false })
    }
  }, 60_000)
})

const denied = (reason: string) => ({ code: 'policy_denied', details: { reason } })
const mark = (): RoutedAgentMark => ({ thread: 'sender-thread', run: 'sender-run', title: 'Planner', hops: 1, mode: 'accept_edits', webhookRooted: false })
const BOT = 'bot-0123456789ab'

/** The receiver's bots as Bridge reads them: one bot, and a record of what reached it. No turn runs. */
function standInBots(receiver: MousseMainService) {
  const reached: string[] = []
  const bot = { id: BOT, name: 'Notes' }
  const service = {
    list: () => ({ bots: [bot] }),
    get: (botId: string) => {
      if (botId !== BOT) throw Object.assign(new Error('No such bot.'), { code: 'bot_not_found' })
      return { summary: bot, permissions: [], runs: [] }
    },
    chatAccept: async (input: { text: string }) => {
      reached.push(`chatAccept:${input.text}`)
      return { message: { seq: 1, role: 'owner', text: input.text, at: new Date().toISOString() } }
    },
    create: async () => {
      reached.push('create')
      return { bot }
    },
    withdrawQueued: async () => 0
  }
  const real = Object.getOwnPropertyDescriptor(receiver, 'personalBots')
  Object.defineProperty(receiver, 'personalBots', { value: { service, liveActivity: () => undefined, events: new EventEmitter() }, configurable: true })
  // The daemon's own bots are put back before it stops.
  cleanups.push(() => {
    if (real) Object.defineProperty(receiver, 'personalBots', real)
  })
  return reached
}

describe('a device that may view threads only, at bot level Use', () => {
  // The computer that showed the invitation receives, then the one that joined.
  const directions = () => [
    { at: t.ownerComputer, caller: t.caller, receiverNode: t.node, callerNode: t.callerNode },
    { at: t.callerComputer, caller: t.owner, receiverNode: t.callerNode, callerNode: t.node }
  ]

  for (const index of [0, 1])
    it(`reads the transcript and chats with bots; starting, sending, steering, stopping and making a bot are refused (${index ? 'the one that joined' : 'the one that invited'} receives)`, async () => {
      const { at, caller, receiverNode, callerNode } = directions()[index]!
      const receiver = at.mms
      const reached = standInBots(receiver)
      // A bot reaches only its own computer until the owner adds a device to its Devices: the calling device is added.
      receiver.botDeviceAccess.set(BOT, { mode: 'chosen', nodes: [callerNode] })
      const session = caller.netEngine.client(receiverNode)
      const rpc = (method: string, params: unknown, extra: { id?: RpcId; idem?: string } = {}) =>
        session.rpc(method, params, { id: extra.id ?? newId('rpc'), deadlineMs: 15_000, ...(extra.idem ? { idem: extra.idem } : {}) })
      const policyOf = async () =>
        ((await at.dispatch('bridge.nodes', {}, true)) as { nodes: Array<{ node: NodeId; policy: BridgeNodePolicy }> }).nodes.find((row) => row.node === callerNode)!.policy

      // A device starts out working on threads: the Work on threads preset.
      expect(accessPresetOf(await policyOf())).toBe('work')
      const thread = receiver.threads.createThread('Plan', undefined, undefined, { started: true })
      // A change made while the device could still work, whose result is kept for a retry.
      const renamed = newId('rpc')
      expect(await rpc('routed.threads.rename', { threadId: thread.id, name: 'Plan B' }, { id: renamed, idem: `rename-${index}` })).toMatchObject({ ok: true })

      await at.dispatch('bridge.policy', { node: callerNode, work: false }, true)
      expect(await policyOf()).toMatchObject({ work: false })

      // Reads pass: the transcript, the list, and a bot's chat.
      expect(await rpc('routed.thread.snapshot', { threadId: thread.id })).toMatchObject({ ok: true })
      expect(await rpc('routed.threads.list', {})).toMatchObject({ ok: true })
      expect(await rpc('bots.get', { botId: BOT })).toMatchObject({ summary: { id: BOT } })
      expect(await rpc('bots.chat.send', { botId: BOT, text: 'What is on today?', clientRequestId: `chat-${index}` }, { idem: `chat-${index}` })).toMatchObject({ message: { text: 'What is on today?' } })
      expect(reached).toEqual(['chatAccept:What is on today?'])

      // Work is refused, a person's call and an agent's alike, in every family, before anything runs.
      const refused: Array<[string, Record<string, unknown>]> = [
        ['routed.threads.create', { name: 'New' }],
        ['routed.threads.create', { name: 'New', agent: mark() }],
        ['routed.orchestrator.send', { threadId: thread.id, content: 'Go on' }],
        ['routed.orchestrator.send', { threadId: thread.id, content: 'Go on', agent: mark() }],
        ['routed.orchestrator.steer', { threadId: thread.id, text: 'Stop there' }],
        ['routed.orchestrator.steer', { threadId: thread.id, text: 'Stop there', agent: mark() }],
        ['routed.orchestrator.abort', { threadId: thread.id }],
        ['routed.orchestrator.abort', { threadId: thread.id, agent: mark() }],
        ['routed.files.read', { threadId: thread.id, path: 'a.txt' }],
        // Taking the thread's browser there and using it is work too; watching it is not (its view stream is held to
        // `routed.browser.view.get`).
        ['routed.browser.view.hold', { threadId: thread.id, viewId: 'view-1', request: { op: 'take' } }],
        ['routed.browser.view.resume', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', requestId: 'ask_1' }],
        ['routed.browser.view.send', { threadId: thread.id, viewId: 'view-1', holdId: 'hold_1', inputs: [] }],
        ['routed.browser.view.tab', { threadId: thread.id, viewId: 'view-1', request: { op: 'show', tabId: 'tab_1' } }]
      ]
      for (const [method, params] of refused)
        await expect(rpc(method, params, { idem: `${method}-${index}-${JSON.stringify(params).length}` }), method).rejects.toMatchObject(denied('work_off'))
      // The older networking's phone calls are not taken here at all.
      await expect(rpc('threads.create', { name: 'From a phone' }, { idem: `phone-${index}` })).rejects.toMatchObject({ code: 'policy_denied' })
      // Making a bot follows the bot level, not Work on threads: at Use (the default) it is refused for that.
      const make = { look: { colour: 'teal', accessory: 'cap' }, description: 'Tidy notes', clientRequestId: `make-${index}` }
      await expect(rpc('bots.create', make, { idem: `make-${index}` })).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'bots_full_needed' } })
      expect(reached).toEqual(['chatAccept:What is on today?'])
      expect(receiver.threads.getThread(thread.id)?.name).toBe('Plan B')
      // The result it asked for earlier cannot be read back either.
      await expect(session.rpcResult(renamed, { deadlineMs: 15_000 })).rejects.toMatchObject(denied('work_off'))

      // On again, the same device works again, and gets its saved result.
      await at.dispatch('bridge.policy', { node: callerNode, work: true }, true)
      expect(await session.rpcResult(renamed, { deadlineMs: 15_000 })).toMatchObject({ ok: true })
      expect(await rpc('routed.threads.pin', { threadId: thread.id, pinned: true }, { idem: `pin-${index}` })).toMatchObject({ ok: true })
    }, 120_000)

  it('a person and an agent on the calling computer are told why, in words', async () => {
    await t.policy({ work: false })
    try {
      const thread = t.thread('Shared')
      const client = t.client()
      const person = await t.refused(client.call(t.node, 'orchestrator.send', { threadId: thread.id, content: 'Go on' }, { idem: 'person-send' }))
      expect(person).toMatchObject({ code: 'computer_forbidden', details: { reason: 'work_off' } })
      expect(person.message).toContain('view threads only')
      const agent = await t.refused(client.call(t.node, 'threads.create', { name: 'Launched', agent: mark() }, { idem: 'agent-create' }))
      expect(agent).toMatchObject({ code: 'computer_forbidden', details: { reason: 'work_off' } })
      // Reading goes on.
      expect(await client.call(t.node, 'threads.get', { threadId: thread.id })).toBeTruthy()
    } finally {
      await t.policy({ work: true })
    }
  }, 60_000)
})
