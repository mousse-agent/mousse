/**
 * A native subagent row its turn closed as "Running in the background" stays working only while the provider still
 * runs it. A later turn must not revive rows of agents that are gone (three idle helpers shown Working for an hour
 * during a new turn after an interrupt), and an agent the provider still names stays working across turns.
 */
import { describe, expect, it } from 'vitest'
import { nativeSubagentsOfMessages } from '../../src/renderer/chat/adapters/nativeSubagents'
import { nativeBackgroundLive } from '../../src/renderer/hooks/useNativeSubagents'
import { BACKGROUND_SUMMARY } from '../../src/shared/agentActivity'
import type { ThreadBackgroundWork } from '../../src/shared/backgroundWork'
import type { ChatMessage } from '../../src/shared/types'

function helper(n: number): ChatMessage {
  return {
    id: `m${n}`,
    role: 'assistant',
    content: '',
    timestamp: '2026-12-18T10:00:00.000Z',
    activity: {
      kind: 'subagent',
      id: `a${n}`,
      callId: `call${n}`,
      toolName: 'invoke_subagent',
      status: 'done',
      summary: BACKGROUND_SUMMARY,
      background: true,
      description: `Helper ${n}`,
      startedAt: '2026-12-18T10:00:00.000Z',
      endedAt: '2026-12-18T10:00:05.000Z'
    }
  } as unknown as ChatMessage
}

const user = { id: 'u', role: 'user', content: '', timestamp: '' } as unknown as ChatMessage
const messages = [user, helper(1), helper(2), helper(3), user]
const working = (live: ReturnType<typeof nativeBackgroundLive>, turnActive: boolean, list = messages) =>
  nativeSubagentsOfMessages(list, live, turnActive).filter((card) => card.state === 'working').map((card) => card.title)
const work = (over: Partial<ThreadBackgroundWork>): ThreadBackgroundWork => ({ threadId: 't', items: [], providerWork: false, ...over })

describe('native background subagent liveness', () => {
  it('a new turn does not revive helpers the provider no longer runs', () => {
    for (const turnActive of [false, true, false, true]) {
      // Before the first background picture arrives too: thread activity says nothing about old helpers.
      for (const picture of [work({}), undefined]) expect(working(nativeBackgroundLive(picture), turnActive)).toEqual([])
    }
  })

  it('a helper the provider still names stays working across turns; the others do not', () => {
    const live = work({ providerWork: true, providerTasks: [
      { id: 'call2', kind: 'agent', description: 'Helper 2' },
      { id: 'call3', kind: 'agent', description: 'Helper 3', ended: true }
    ] })
    for (const turnActive of [false, true]) expect(working(nativeBackgroundLive(live), turnActive)).toEqual(['Helper 2'])
  })

  it('provider work with no task list keeps the rows working', () => {
    expect(working(nativeBackgroundLive(work({ providerWork: true })), true)).toHaveLength(3)
  })

  it('a call of the running turn stays working until that turn settles', () => {
    expect(working(false, true, [...messages, helper(4)])).toEqual(['Helper 4'])
  })
})
