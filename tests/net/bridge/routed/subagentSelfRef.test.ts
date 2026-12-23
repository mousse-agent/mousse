import { describe, expect, it, vi } from 'vitest'
import { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import type { HandlerContext } from '../../../../src/mms/protocol/handlers'
import { collectNeedingInput } from '../../../../src/renderer/components/subagentBannerLogic'
import { hello, pairRows, three, type Computer } from '../../../refs/threeComputers'
import { newId, type NodeId } from '../../../../src/shared/net'
import type { SubagentSummary } from '../../../../src/shared/subagents'
import { qualifyId } from '../../../../src/shared/threadRef'

const SELF = newId('node')
const STARTER = newId('node')
const THIRD = newId('node')

const cli = {
  mms: {} as never,
  globalSequence: () => 0,
  connection: { id: 'cli-1', clientType: 'cli', capabilities: new Set() }
} as unknown as HandlerContext

function routerWithReply(reply: unknown, services: unknown = {}, owner: NodeId = STARTER) {
  const call = vi.fn(async () => reply)
  const routed = new ThreadRouter({
    services: services as never,
    net: { runtime: () => ({ identity: { self: () => ({ node: SELF }) } }) } as never,
    peers: {
      client: () => ({}) as never,
      computers: () => [],
      online: (node: NodeId) => node === owner,
      name: () => 'AEONIX',
      accountDevices: () => [owner, THIRD],
      isEngine: () => true
    },
    enabled: () => true,
    hub: {} as never,
    signal: new AbortController().signal,
    client: { call } as never
  })
  return { routed, call }
}

function summary(over: Partial<SubagentSummary>): SubagentSummary {
  return {
    childThreadId: 'standin-1',
    title: 'Airtel checker',
    state: 'needs_input',
    provider: 'codex',
    model: 'default',
    workspace: 'shared',
    role: 'default',
    createdAt: '2026-12-19T20:00:00.000Z',
    updatedAt: '2026-12-19T20:09:00.000Z',
    waitingOn: [],
    tasks: [],
    ...over
  }
}

/**
 * On the new networking every computer has its own private name for each other one, so what the owner calls the computer a
 * subagent runs on means nothing to the computer reading the thread: only that computer's public id says which one it is.
 */
describe('a subagent on another computer, read from a third', () => {
  /** The stand-in `owner` keeps for a subagent on `runs`, and the row it lists it by, as `reader` names them. */
  const readBy = async (reader: Computer, owner: Computer, runs: Computer) => {
    const services = { computer: { id: () => reader.id }, netEngine: { computers: () => reader.computers } }
    const node = owner.rows.get(runs.name)!
    const ref = qualifyId(node, 'far-1')
    const from = reader.rows.get(owner.name)!
    const ask = async (method: string, reply: unknown) =>
      ((await routerWithReply(reply, services, from).routed.dispatch(cli, method, { threadId: qualifyId(from, 'parent-1') })) as { result: any }).result
    const thread = await ask('threads.get', { thread: { id: 'standin-1', name: 'Checker', runsOn: { node, computerName: runs.name, computer: runs.id, ref } } })
    const list = await ask('subagents.list', {
      threadId: 'parent-1',
      subagents: [summary({ computer: { node, name: runs.name, online: true, computer: runs.id, ref } })],
      removed: []
    })
    return { runsOn: thread.thread.runsOn, computer: list.subagents[0].computer }
  }

  it('is a thread of this computer when it runs here', async () => {
    const { a, b } = await three()
    const { runsOn, computer } = await readBy(b, a, b)
    for (const named of [runsOn, computer]) expect(named).toMatchObject({ ref: 'far-1', local: true })
  })

  it('opens through the pairing this computer has with the computer it runs on', async () => {
    const { a, b, c } = await three()
    pairRows(b, c)
    await hello(c, b)
    const { runsOn, computer } = await readBy(a, b, c)
    for (const named of [runsOn, computer]) {
      expect(named).toMatchObject({ node: a.rows.get('C'), ref: qualifyId(a.rows.get('C')!, 'far-1') })
      expect(named.local).toBeUndefined()
    }
  })

  it('offers nothing to open when this computer is not paired with the computer it runs on', async () => {
    const { a, b, c } = await three()
    const { runsOn, computer } = await readBy(c, a, b)
    for (const named of [runsOn, computer]) {
      expect(named).toMatchObject({ unpaired: true })
      expect(named.ref).toBeUndefined()
    }
  })
})

describe('remote subagent running on this computer', () => {
  it('unwraps computer.ref to the plain local thread id and marks it local in ThreadRouter', async () => {
    const localChildId = 'local-thread-123'
    const otherChildId = 'third-thread-456'
    const { routed } = routerWithReply({
      threadId: 'parent-1',
      subagents: [
        summary({
          childThreadId: 'standin-local',
          computer: { node: 'remote-alias-for-self', name: 'Linux x64', online: true, ref: qualifyId(SELF, localChildId) }
        }),
        summary({
          childThreadId: 'standin-third',
          computer: { node: THIRD, name: 'mac-mini', online: true, ref: qualifyId(THIRD, otherChildId) }
        })
      ],
      removed: [
        summary({
          childThreadId: 'standin-removed',
          computer: { node: 'remote-alias-for-self', name: 'Linux x64', online: true, ref: qualifyId(SELF, 'old-local') }
        })
      ]
    })

    const out = (await routed.dispatch(cli, 'subagents.list', { threadId: qualifyId(STARTER, 'parent-1') })) as {
      result: { subagents: SubagentSummary[]; removed: SubagentSummary[] }
    }

    expect(out.result.subagents[0]?.computer).toMatchObject({ ref: localChildId, local: true })
    expect(out.result.subagents[1]?.computer?.ref).toBe(qualifyId(THIRD, otherChildId))
    expect(out.result.subagents[1]?.computer?.local).toBeUndefined()
    expect(out.result.removed[0]?.computer).toMatchObject({ ref: 'old-local', local: true })
  })

  it('names no computer for a question here and opens the plain local id when local is true', () => {
    const localChildId = 'local-thread-123'
    const entries = collectNeedingInput(
      {
        parent: [
          summary({
            childThreadId: 'standin-local',
            computer: { node: 'nod_sender_view', name: 'Linux x64', online: true, ref: localChildId, local: true }
          }),
          summary({
            childThreadId: 'standin-far',
            title: 'Other',
            computer: { node: THIRD, name: 'mac-mini', online: true, ref: qualifyId(THIRD, 'far-1') }
          })
        ]
      },
      'parent'
    )

    expect(entries[0]).toMatchObject({ openId: localChildId })
    expect(entries[0]?.computer).toBeUndefined()

    expect(entries[1]).toMatchObject({ openId: qualifyId(THIRD, 'far-1'), computer: 'mac-mini' })
  })
})
