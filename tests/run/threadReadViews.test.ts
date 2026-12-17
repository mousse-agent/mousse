/**
 * `thread_read`'s short views for an agent (a thread pointed at by reference): `summary` (what the thread is, none of its
 * content) and `recent` (its last turns, trimmed), beside the paged `messages`. The registry and the real Run Engine; the
 * host is a fake that holds the threads.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Thread } from '../../src/shared/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { appToolRegistry, appTurn, fakeAppToolHost } from './appToolsFixture'
import { RECENT_ANSWER_CHARS } from '../../src/mms/run/mcp/appTools/threadViews'

const NOW = '2026-11-16T10:00:00.000Z'
const thread = (id: string, patch: Partial<Thread> = {}): Thread => ({ id, name: `Thread ${id}`, createdAt: NOW, updatedAt: NOW, startedAt: NOW, projectId: 'p1', order: 0, ...patch }) as Thread
const message = (index: number, role: ChatMessage['role'], content: string): ChatMessage => ({ id: `m${index}`, role, content, timestamp: NOW })

/** Four turns: each a prompt, a progress note and an answer. The last answer is long. */
const TRANSCRIPT: ChatMessage[] = [0, 1, 2, 3].flatMap((turn) => [
  message(turn * 3, 'user', `Prompt ${turn}`),
  message(turn * 3 + 1, 'assistant', `Checking step ${turn}\nwith a second line`),
  message(turn * 3 + 2, 'assistant', turn === 3 ? `Final answer 3 ${'x'.repeat(RECENT_ANSWER_CHARS)}` : `Answer ${turn}`)
])

describe('thread_read summary and recent for an agent', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const world = async () => {
    fx = delegationFixture()
    const callerRun = await fx.runningRun('caller')
    const targetRun = await fx.runningRun('target')
    fx.finish(targetRun.runId)
    const threads = new Map<string, Thread>([
      ['caller', thread('caller')],
      ['target', thread('target', {
        name: 'Design notes',
        modelOverride: { instanceId: 'claude', llmProvider: 'claude', model: 'claude-fable-5-2', name: 'Claude Fable 5.2', effort: 'high' },
        pullRequest: { number: 42, url: 'https://github.com/o/r/pull/42', host: 'github.com', nameWithOwner: 'o/r', headRefName: 'design', baseRefName: 'main', headRepository: null, isCrossRepository: false, linkedAt: NOW }
      })],
      ['private', thread('private', { localOnly: true })],
      ['bot-chat', thread('bot-chat', { botOwned: true } as Partial<Thread>)]
    ])
    const fake = fakeAppToolHost({
      threadMeta: (id) => threads.get(id),
      listThreads: () => [...threads.values()],
      listProjects: () => [{ id: 'p1', name: 'Web app' }],
      threadMessages: (id) => (id === 'target' || id === 'private' ? TRANSCRIPT : []),
      threadActivity: () => ({ queuedCount: 0, pendingQuestions: [] }),
      botRole: (id) => (id === 'bot-chat' ? 'activation' : undefined)
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'caller', runId: callerRun.runId }))
    const read = async (args: Record<string, unknown>) => {
      try {
        const outcome = await registry.call('thread_read', args, request({ threadId: 'caller', runId: callerRun.runId }))
        return outcome.isError ? { error: outcome.text } : { body: JSON.parse(outcome.text) as Record<string, any> }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    return { read, completedAt: fx.engine.getRun(targetRun.runId)!.completedAt }
  }

  // Who may read what, by view: the short views are held to the transcript's own rules.
  it.each([
    ['a thread of the profile', 'target', true],
    ['a private thread, from a shared one', 'private', false],
    ['a bot\'s chat', 'bot-chat', false],
    ['a thread that does not exist', 'gone', false]
  ])('%s: summary, recent and messages are all %s', async (_name, threadId, readable) => {
    const { read } = await world()
    for (const view of ['summary', 'recent', 'messages']) {
      const result = await read({ threadId, view })
      expect({ view, readable: result.error === undefined }).toEqual({ view, readable })
    }
  })
})
