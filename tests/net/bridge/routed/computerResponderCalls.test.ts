/**
 * Calls that set up a Group bot on another computer, refused by that computer's access check. Inputs: refused before the
 * request went out (not offered, or not yet), and refused in place of its answer, for a read and for a change. Through a real
 * `RoutedClient` and `EngineClient` over a fake link to a real `EngineHost`, as the wire carries it.
 */
import { expect, it } from 'vitest'
import { COMPUTER_RESPONDER_METHODS, COMPUTER_RESPONDER_VERSIONS } from '../../../../src/shared/bridge/computerGroups'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { fakeLink, helloFirst } from '../../../netEngine/fakeLink'

function computer(offered: Readonly<Record<string, number>>) {
  const caller = newId('node') as NodeId
  const node = newId('node') as NodeId
  const link = fakeLink({ ownerOnCaller: node, callerOnOwner: caller, grant: '1', endpoint: 'e' })
  const asked: string[] = []
  const state = { offered, reads: 0, answers: false }
  new EngineHost(link.inbound, {
    gate: () => undefined,
    level: () => 'full',
    check: () => undefined,
    caller: () => ({ node: caller, grant: '1' }),
    revoked: () => new AbortController().signal,
    now: () => Date.now(),
    name: () => 'Studio',
    rpc: {
      dispatch: async (method: string) => {
        if (method === 'net.info') return (state.reads++, { routed: state.offered, bots: {} })
        asked.push(method)
        if (state.answers) return { ok: true, result: {} }
        throw new NetError('forbidden')
      },
      result: async () => null,
      cancel: async () => undefined
    }
  } as never)
  helloFirst(link.outbound)
  const session = new EngineClient(link.outbound, {})
  const routed = new RoutedClient({
    session: () => session,
    changed: () => new Promise(() => undefined),
    computer: () => ({ node, name: 'Studio' }),
    signal: new AbortController().signal
  })
  return { node, routed, asked, state }
}

it.each(COMPUTER_RESPONDER_METHODS)('%s sends nothing where it is not offered', async (method) => {
  const c = computer({})
  expect(await c.routed.callComputerGroup(c.node, method, {})).toMatchObject({ ok: false, error: { code: 'not_available' } })
  expect(c.asked).toEqual([])
})

it('takes in access that was given while the computers were connected, and reads what is offered no more often than that', async () => {
  const [method] = COMPUTER_RESPONDER_METHODS
  const c = computer({})
  c.state.answers = true
  expect(await c.routed.callComputerGroup(c.node, method, {})).toMatchObject({ ok: false, error: { code: 'not_available' } })
  expect(c.state.reads).toBe(2)
  c.state.offered = COMPUTER_RESPONDER_VERSIONS
  expect(await c.routed.callComputerGroup(c.node, method, {})).toMatchObject({ ok: true })
  expect(await c.routed.callComputerGroup(c.node, method, {})).toMatchObject({ ok: true })
  expect([c.state.reads, c.asked.length]).toEqual([3, 2])
})

it('sends no change once access was taken while the computers were connected, and says that nothing was done', async () => {
  const c = computer(COMPUTER_RESPONDER_VERSIONS)
  c.state.answers = true
  expect(await c.routed.callComputerGroup(c.node, 'groups.computer.responders.choices', {})).toMatchObject({ ok: true })
  c.state.offered = {}
  for (const method of ['save', 'change', 'pause'] as const)
    expect(await c.routed.callComputerGroup(c.node, `groups.computer.responders.${method}`, {})).toMatchObject({ ok: false, error: { code: 'not_available' } })
  expect(c.asked).toHaveLength(1)
})

it('calls a change uncertain when a refusal came in place of its answer, and a read refused', async () => {
  const reads = ['groups.computer.responders.choices', 'groups.computer.responders.read', 'groups.computer.responders.reporting']
  for (const method of COMPUTER_RESPONDER_METHODS) {
    const c = computer(COMPUTER_RESPONDER_VERSIONS)
    await expect(c.routed.callComputerGroup(c.node, method, {})).rejects.toMatchObject({
      code: reads.includes(method) ? 'computer_forbidden' : 'outcome_uncertain'
    })
    expect(c.asked).toHaveLength(1)
  }
})
