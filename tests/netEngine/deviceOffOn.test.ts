/**
 * One device turned off here and on again (`bridge.policy` `blocked`), between two real profile services paired over the
 * fake network: off, every call it makes is refused at once, after a restart too; on, both sides read exactly what they
 * read before, down to every custom switch and which bots were picked.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import { accessPreset } from '../../src/shared/net/accessPresets'
import { qualifyId } from '../../src/shared/threadRef'
import type { BotsForDeviceView } from '../../src/shared/bots/personal/deviceAccess'
import type { LiveSubject } from '../../src/shared/bridge/live'
import type { EnginePeerStore } from '../../src/mms/netEngine/store'
import { Fabric, eventually, type Computer } from './checks/harness'
import { readView } from './watchedView'

describe('a device turned off and on again', () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-revoke-local', 'grant-roles', 'grant-add-connected']
  afterAll(() => fabric.close(), 60_000)

  let made = 0
  function computer(name: string): Promise<Computer> {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.71.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
    return fabric.computer(name)
  }

  it('off refuses every call, across a restart; on gives back its access, every custom switch and its bots', async () => {
    const owner = await computer('switch-owner')
    // An identity of 32 bytes, as a real one.
    const laptop = await computer('switch-laptop'.padEnd(23, '-'))
    const { callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(owner, laptop)
    vi.spyOn(owner.mms.personalBots!, 'enqueueChat').mockResolvedValue(undefined as never)
    const bots: string[] = []
    for (const name of ['One', 'Two', 'Three', 'Four', 'Five'])
      bots.push((await owner.mms.personalBots!.service.create({
        look: { colour: 'teal', accessory: 'cap' }, name, description: name, clientRequestId: `switch-${name}`,
        access: { mode: name === 'Five' ? 'every_device' : 'this_computer' }
      })).bot.id)
    const custom = { maxPermissionMode: 'full', terminal: true, editor: true, work: true, agentReach: 'launched' }
    await owner.dispatch('bridge.policy', { node, ...custom }, true)
    // Two of five, and left out of the one on every device.
    await owner.dispatch('bots.forDevice.set', { node, botIds: [bots[1], bots[3]] }, true)
    const thread = newId('rpc')

    // Just after a restart the two computers may move to another connection, and a call then finds none for a moment. The
    // app asks again by itself (`RoutedClient`); these calls go below it, so they do too.
    const connected = async <T>(ask: () => Promise<T>): Promise<T> => {
      for (const until = Date.now() + 15_000; ; )
        try {
          await fabric.connect(laptop, host)
          return await ask()
        } catch (error) {
          if ((error as { code?: string }).code !== 'peer_offline' || Date.now() > until) throw error
        }
    }
    const call = (method: string, params: Record<string, unknown> = {}) =>
      connected(() => laptop.mms.netEngine.client(host).rpc(method, params, { id: newId('rpc'), deadlineMs: 10_000 })) as Promise<Record<string, unknown>>
    /** The code a call is refused with, or `answered`. */
    const answer = (method: string, params?: Record<string, unknown>) =>
      call(method, params).then(() => 'answered', (error: { code?: string }) => String(error.code))
    /** The same of a live view. */
    const reads = (subject: LiveSubject) =>
      connected(() => readView(laptop.mms.netEngine.client(host), subject)).then(() => 'answered', (error: { code?: string }) => String(error.code))
    const bothSides = async () => ({
      stored: owner.mms.net.runtime().policy.saved(node),
      applies: owner.mms.net.runtime().policy.get(node),
      row: ((await owner.dispatch('bridge.nodes', {}, true)) as { nodes: Array<{ node: NodeId; policy: unknown }> }).nodes.find((row) => row.node === node)?.policy,
      bots: ((await owner.dispatch('bots.forDevice.get', { node }, true)) as BotsForDeviceView).bots.map((bot) => bot.on),
      there: await call('bridge.access.mine'),
      opens: await Promise.all(bots.map((botId) => reads({ kind: 'bot', botId }))),
      threads: await answer('routed.threads.list')
    })
    const before = await bothSides()
    expect(before).toMatchObject({
      row: custom, bots: [false, true, false, true, false], threads: 'answered',
      there: { blocked: false, threads: true, work: true, terminal: true, editor: true, bots: 'full', maxPermissionMode: 'full', agentReach: 'launched' },
      opens: ['stream_unknown', 'answered', 'stream_unknown', 'answered', 'stream_unknown']
    })

    await owner.dispatch('bridge.policy', { node, blocked: true }, true)
    const refusesAll = async () => {
      expect(await call('bridge.access.mine')).toMatchObject({ blocked: true, threads: false, work: false, terminal: false, editor: false, bots: 'off', maxPermissionMode: 'ask', agentReach: 'none' })
      for (const [method, params] of [
        ['bots.get', { botId: bots[1] }],
        ['bots.chat.send', { botId: bots[1], text: 'Hello', clientRequestId: 'while-off' }],
        ['routed.threads.list', {}],
        ['routed.orchestrator.send', { threadId: thread, content: 'Hello' }],
        ['routed.pty.list', { threadId: thread }],
        ['routed.editor.folder', { threadId: thread }],
        ['devices.read', {}]
      ] as const) expect(['forbidden', 'policy_denied'], method).toContain(await answer(method, params))
      for (const subject of [{ kind: 'bots' }, { kind: 'bot', botId: bots[1] }, { kind: 'lists' }, { kind: 'thread', threadId: thread }] as const)
        expect(['forbidden', 'policy_denied'], subject.kind).toContain(await reads(subject))
    }
    await refusesAll()
    // Only the block is saved: the page still knows what it had.
    expect(owner.mms.net.runtime().policy.saved(node)).toEqual({ ...before.stored, blocked: true, bots: 'off' })
    await fabric.restartEngine(owner)
    await refusesAll()

    await owner.dispatch('bridge.policy', { node, blocked: false }, true)
    await eventually(async () => expect(await bothSides()).toEqual(before))
  }, 120_000)

  it('a thread open on the other computer goes on by itself once the device is on again', async () => {
    const owner = await computer('open-owner')
    const laptop = await computer('open-laptop')
    const { callerOnOwner: node, ownerOnCaller: host } = await fabric.pair(owner, laptop)
    await owner.dispatch('bridge.policy', { node, ...accessPreset('work').fields }, true)
    await fabric.connect(laptop, host)
    const threadId = owner.mms.threads.createThread('Open').id
    const open = qualifyId(host, threadId)
    const say = (content: string) => {
      const row = { id: newId('rpc'), role: 'assistant', content, timestamp: new Date().toISOString() }
      owner.mms.orchestrator.getOrCreateSession(threadId).messages.push(row as never)
      owner.mms.orchestrator.emit('thread-message', { threadId, message: row })
    }
    /** What the laptop's windows were told about the open thread, from `since` on. */
    const told = (type: string, since: number) => laptop.events.slice(since).filter((event) => event.type === type && event.data?.threadId === open)
    const stale = () => told('thread.freshness', 0).at(-1)?.data.cached === true

    await laptop.dispatch('threads.focus', { threadId: open })
    await laptop.dispatch('thread.snapshot', { threadId: open })
    const { connection } = laptop.mms.netEngine.client(host)
    say('Before')
    await eventually(() => expect(JSON.stringify(laptop.events)).toContain('Before'))

    await owner.dispatch('bridge.policy', { node, blocked: true }, true)
    await eventually(() => expect(stale()).toBe(true))
    say('While off')
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(JSON.stringify(laptop.events)).not.toContain('While off')

    // Nobody touches the laptop: no window reads the thread, and its connection never closed.
    await owner.dispatch('bridge.policy', { node, blocked: false }, true)
    await eventually(() => expect(stale()).toBe(false))
    say('After')
    await eventually(() => expect(JSON.stringify(laptop.events)).toContain('After'))
    expect(laptop.mms.netEngine.client(host).connection === connection && connection.isOpen()).toBe(true)
    const shown = (await laptop.dispatch('thread.snapshot', { threadId: open })) as { messages: Array<{ content: string }> }
    expect(shown.messages.map((row) => row.content)).toEqual(['Before', 'While off', 'After'])
  }, 60_000)

  it('a phone keeps that its bots were picked', async () => {
    const owner = await computer('switch-phone-owner')
    const node = owner.mms.netEngine.pair({ endpoint: '7'.repeat(64), fingerprint: '7777', grant: '9901', name: 'Phone', state: 'connected' }).localId
    ;(owner.mms.netEngine as unknown as { started: { peers: EnginePeerStore } }).started.peers.update(node, { deviceKind: 'phone' })
    owner.mms.netEngine.botsPickedFor(node)
    expect(owner.mms.netEngine.phoneBotsPicked(node)).toBe(true)
    await owner.dispatch('bridge.policy', { node, blocked: true }, true)
    expect(owner.mms.botReach!.level(node)).toBe('off')
    await owner.dispatch('bridge.policy', { node, blocked: false }, true)
    expect(owner.mms.netEngine.phoneBotsPicked(node)).toBe(true)
    expect(owner.mms.botReach!.level(node)).toBe('use')
  }, 60_000)
})
