/**
 * What only the older networking has, over two daemons linked by it: a device's capabilities and kind on the signed
 * list, Disconnect, and its wire form of a refusal. This file goes with it.
 */
import { EventEmitter } from 'node:events'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { NodePolicyChange } from '../../../../src/mms/net/store/nodePolicy'
import { NetError, newId, type WireMessage } from '../../../../src/shared/net'
import type { BridgeAccessThere } from '../../../../src/shared/net/local'
import { validateWireMessage } from '../../../../src/shared/net/schemas'
import { legacyRemoteError, legacyWireError } from './legacyActionErrors'
import { linkedOverOldNet } from './oldNetFixture'
import { cleanupAll, cleanups } from './routerFixture'

let t: Awaited<ReturnType<typeof linkedOverOldNet>>
beforeAll(async () => {
  t = await linkedOverOldNet()
}, 120_000)
afterAll(cleanupAll)

const call = (method: string, params: unknown) =>
  t.caller.net.session(t.node).rpc(method, params, { id: newId('rpc'), deadlineMs: 15_000, idem: newId('rpc') })
const policy = (change: NodePolicyChange) => t.owner.net.request('bridge.policy', { node: t.callerNode, ...change })
/** What the caller's Devices page is told about the owner. */
const access = async () => {
  const answer = (await t.caller.net.request('bridge.access.there', { node: t.node })) as BridgeAccessThere
  if (answer.state !== 'known') throw new Error(`Expected an answer, got ${JSON.stringify(answer)}`)
  return answer.access
}

it('a device with Full access here whose grant has no write reports Use, as its real Full calls are refused', async () => {
  const nodes = (await t.owner.net.request('bridge.nodes', {})) as { nodes: Array<{ node: string; caps: string[] }> }
  const caps = nodes.nodes.find((row) => row.node === t.callerNode)!.caps
  await policy({ maxPermissionMode: 'full' })
  try {
    expect(await access()).toMatchObject({ bots: 'full' })
    for (const narrowed of [['read'], ['read', 'chat']]) {
      await t.owner.net.request('bridge.setCaps', { node: t.callerNode, caps: narrowed })
      expect(await access(), narrowed.join(',')).toMatchObject({ bots: 'use' })
      await expect(call('bots.update', { botId: 'bot-0123456789ab', name: 'Pip' })).rejects.toMatchObject({ code: 'forbidden' })
    }
  } finally {
    await t.owner.net.request('bridge.setCaps', { node: t.callerNode, caps })
    await policy({ maxPermissionMode: 'accept_edits' })
  }
}, 60_000)

it('a device the owner disconnected is refused, in words, until it is connected again', async () => {
  const threadId = t.thread().id
  const read = () => t.client().call(t.node, 'threads.get', { threadId })
  await expect(read()).resolves.toBeDefined()
  // Disconnected on the owner, the caller keeps its session with it (the keeper) and its calls are refused.
  await t.owner.net.request('bridge.disconnect', { node: t.callerNode })
  const disconnected = await t.refused(read())
  expect(disconnected).toMatchObject({ code: 'computer_forbidden', details: { reason: 'not_connected' } })
  expect(disconnected.message).toMatch(/hasn't connected this computer\.$/)
  await t.owner.net.request('bridge.connect', { node: t.callerNode })
  await expect(read()).resolves.toBeDefined()
}, 60_000)

it('a refused bot answer crosses as a generic conflict an older device can read, and one of an older computer stays a conflict', async () => {
  const sent: WireMessage[] = []
  const session = t.owner.net.session(t.callerNode) as unknown as { send(header: WireMessage, ...rest: unknown[]): Promise<void> }
  const send = session.send.bind(session)
  session.send = (header, ...rest) => { sent.push(header); return send(header, ...rest) }
  const bot = 'bot-0123456789ab'
  const action = { actionId: 'ba_00000000-0000-0000-0000-000000000000', digest: 'a'.repeat(64) }
  const message = { id: 'bm_1', seq: 1, author: 'bot', kind: 'notice', chips: [], text: 'Review', at: '2026-11-17T09:00:00Z', action: { ...action, title: 'Send', serverName: 'Mail', args: {}, hasHiddenValues: false, hiddenPaths: [], status: 'open' } }
  let refusal: Error = new Error()
  const service = {
    get: () => ({ summary: { id: bot, name: 'Mail' }, permissions: [], runs: [] }),
    actionMessage: () => message,
    actionCheck: () => { throw refusal }
  }
  const real = Object.getOwnPropertyDescriptor(t.owner, 'personalBots')!
  cleanups.push(() => void Object.defineProperty(t.owner, 'personalBots', real))
  Object.defineProperty(t.owner, 'personalBots', { value: { service, events: new EventEmitter(), liveActivity: () => undefined }, configurable: true })
  t.owner.botDeviceAccess.set(bot, { mode: 'chosen', nodes: [t.callerNode] })
  /** How the owner's refusal crossed, after the caller read it as `reads`. */
  const refused = async (error: Error, reads: object) => {
    refusal = error
    sent.length = 0
    await expect(call('bots.actions.answer', { botId: bot, ...action, answer: 'send' })).rejects.toMatchObject(reads)
    const response = sent.find((header) => header.t === 'rpc.result' && 'error' in header)
    if (response?.t !== 'rpc.result' || !('error' in response)) throw new Error('Missing refusal')
    return response
  }
  const generic = new NetError('conflict').message
  const response = await refused(Object.assign(new Error('DO NOT SEND THIS NAME'), { code: 'bot_action_paused' }), { code: 'conflict', details: { reason: 'bot_action_paused' } })
  expect(validateWireMessage(response)).toBe(true)
  // The frozen decoder of an older device, on what this computer really sent.
  expect(legacyRemoteError(response.error)).toMatchObject({ code: 'conflict', message: generic })
  expect(response.error).toMatchObject({ message: generic, cause: [{ code: 'application.bot_action_paused', message: generic }] })
  expect(JSON.stringify(response)).not.toContain('DO NOT SEND THIS NAME')
  expect(JSON.stringify(response)).not.toContain('Mail')
  const older = new NetError('conflict')
  expect(await refused(older, { code: 'conflict' })).toMatchObject({ error: legacyWireError(older) })
  expect(t.caller.net.session(t.node).state()).toBe('open')
}, 60_000)

it('a phone call of the older networking follows Work on threads', async () => {
  await policy({ work: false })
  try {
    for (const [method, params] of [['threads.create', { name: 'From a phone' }], ['orchestrator.send', { threadId: t.thread().id, content: 'From a phone' }]] as const)
      await expect(call(method, params), method).rejects.toMatchObject({ code: 'forbidden', details: { reason: 'work_off' } })
  } finally {
    await policy({ work: true })
  }
}, 60_000)

// Last: it leaves the caller with fewer capabilities.
it('does not list a phone, and lists a computer again when its kind is computer', async () => {
  // On the owner, which is the authority: the caller is a computer; marking it a phone takes it out.
  const ownerLists = t.owner.bridge.router
  expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
  await t.owner.net.request('bridge.setKind', { node: t.callerNode, kind: 'phone' })
  expect(ownerLists.pairedComputers()?.map((row) => row.node) ?? []).not.toContain(t.callerNode)
  await t.owner.net.request('bridge.setKind', { node: t.callerNode, kind: 'computer' })
  // A phone loses "Works on threads"; the computer gets it back.
  await t.owner.net.request('bridge.setCaps', {
    node: t.callerNode,
    caps: ['read', 'chat', 'write', 'settings']
  })
  expect(ownerLists.pairedComputers()?.map((row) => row.node)).toContain(t.callerNode)
}, 60_000)
