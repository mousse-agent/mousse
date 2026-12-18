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

const messages = [helper(1), helper(2), helper(3)]
const working = (live: ReturnType<typeof nativeBackgroundLive>, turnActive: boolean) =>
  nativeSubagentsOfMessages(messages, live, turnActive).filter((card) => card.state === 'working').map((card) => card.title)
const work = (over: Partial<ThreadBackgroundWork>): ThreadBackgroundWork => ({ threadId: 't', items: [], providerWork: false, ...over })

describe('native background subagent liveness', () => {
  it('a new turn does not revive helpers the provider no longer runs', () => {
    for (const turnActive of [false, true, false, true]) {
      expect(working(nativeBackgroundLive(work({}), true, turnActive), turnActive)).toEqual([])
      // Before the first background picture arrives, a running turn alone says nothing about old helpers.
      expect(working(nativeBackgroundLive(undefined, true, turnActive), turnActive)).toEqual(turnActive ? [] : ['Helper 1', 'Helper 2', 'Helper 3'])
    }
  })

  it('a helper the provider still names stays working across turns; the others do not', () => {
    const live = work({ providerWork: true, providerTasks: [
      { id: 'call2', kind: 'agent', description: 'Helper 2' },
      { id: 'call3', kind: 'agent', description: 'Helper 3', ended: true }
    ] })
    for (const turnActive of [false, true]) expect(working(nativeBackgroundLive(live, true, turnActive), turnActive)).toEqual(['Helper 2'])
  })

  it('provider work with no task list keeps the rows working', () => {
    expect(working(nativeBackgroundLive(work({ providerWork: true }), true, true), true)).toHaveLength(3)
  })
})
