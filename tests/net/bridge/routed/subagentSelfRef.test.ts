import { describe, expect, it, vi } from 'vitest'
import { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import type { HandlerContext } from '../../../../src/mms/protocol/handlers'
import { collectNeedingInput, needingInputLabel } from '../../../../src/renderer/components/subagentBannerLogic'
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

function routerWithReply(reply: unknown) {
  const call = vi.fn(async () => reply)
  const routed = new ThreadRouter({
    services: {} as never,
    net: { runtime: () => ({ identity: { self: () => ({ node: SELF }) } }) } as never,
    peers: {
      client: () => ({}) as never,
      computers: () => [],
      online: (node: NodeId) => node === STARTER,
      name: () => 'AEONIX',
      accountDevices: () => [STARTER, THIRD],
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

  it('omits "on <computer>" in the needing-input label and opens the plain local id when local is true', () => {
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
    expect(needingInputLabel(entries[0]!)).toBe('Airtel checker has a question')

    expect(entries[1]).toMatchObject({ openId: qualifyId(THIRD, 'far-1'), computer: 'mac-mini' })
    expect(needingInputLabel(entries[1]!)).toBe('Other has a question on mac-mini')
  })
})
