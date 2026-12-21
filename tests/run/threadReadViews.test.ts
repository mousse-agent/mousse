/**
 * `thread_read`'s short views for an agent (a thread pointed at by reference): `summary` (what the thread is, none of its
 * content) and `recent` (its last turns, trimmed), beside the paged `messages`. The registry and the real Run Engine; the
 * host is a fake that holds the threads.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Thread } from '../../src/shared/types'
import { delegationFixture, type DelegationFixture } from './delegationFixture'
import { appToolRegistry, appTurn, fakeAppToolHost, refusalOf } from './appToolsFixture'
import { THREAD_MESSAGE_MAX_CHARS, THREAD_READ_MAX_BYTES } from '../../src/mms/run/mcp/appTools/thread'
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

  const world = async (archiveBlockers?: (threadId: string) => Array<{ kind: 'command' | 'turn'; label: string; itemId?: string }>) => {
    fx = delegationFixture()
    const callerRun = await fx.runningRun('caller')
    const otherCallerRun = await fx.runningRun('other-caller')
    const targetRun = await fx.runningRun('target')
    fx.finish(targetRun.runId)
    const threads = new Map<string, Thread>([
      ['caller', thread('caller')],
      ['other-caller', thread('other-caller')],
      ['target', thread('target', {
        name: 'Design notes',
        modelOverride: { instanceId: 'claude', llmProvider: 'claude', model: 'claude-fable-5-2', name: 'Claude Fable 5.2', effort: 'high' },
        pullRequest: { number: 42, url: 'https://github.com/o/r/pull/42', host: 'github.com', nameWithOwner: 'o/r', headRefName: 'design', baseRefName: 'main', headRepository: null, isCrossRepository: false, linkedAt: NOW }
      })],
      ['second', thread('second', { name: 'Second thread' })],
      ['private', thread('private', { localOnly: true })],
      ['bot-chat', thread('bot-chat', { botOwned: true } as Partial<Thread>)]
    ])
    const transcripts = new Map<string, ChatMessage[]>([
      ['target', TRANSCRIPT.map((m) => ({ ...m }))],
      ['second', TRANSCRIPT.map((m) => ({ ...m }))],
      ['private', TRANSCRIPT.map((m) => ({ ...m }))]
    ])
    const botChats = new Map<string, { botId: string; name: string; description: string; messages: Array<{ id: string; author: 'owner' | 'bot'; text: string; at: string }> }>([
      ['loki-id', { botId: 'loki-id', name: 'Loki', description: 'Helper bot', messages: [{ id: 'b0', author: 'owner', text: 'Hi', at: NOW }, { id: 'b1', author: 'bot', text: 'Hello', at: NOW }] }],
      ['other-bot-id', { botId: 'other-bot-id', name: 'Other', description: 'Other bot', messages: [{ id: 'o0', author: 'owner', text: 'Yo', at: NOW }] }]
    ])
    const fake = fakeAppToolHost({
      threadMeta: (id) => threads.get(id),
      listThreads: () => [...threads.values()],
      listProjects: () => [{ id: 'p1', name: 'Web app' }],
      threadMessages: (id) => transcripts.get(id) ?? [],
      readBotChat: (ref) => {
        const key = ref.replace(/^bot:/i, '').toLowerCase()
        for (const chat of botChats.values()) if (chat.botId.toLowerCase() === key || chat.name.toLowerCase() === key) return chat
        return undefined
      },
      threadActivity: () => ({ queuedCount: 0, pendingQuestions: [] }),
      botRole: (id) => (id === 'bot-chat' ? 'activation' : undefined),
      ...(archiveBlockers ? { archiveBlockers } : {})
    })
    fake.delegation.listDelegations = () => [{ delegationId: 'd-1', status: 'running' }]
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'caller', runId: callerRun.runId }))
    turns.register(appTurn({ threadId: 'other-caller', runId: otherCallerRun.runId }))
    const callAs = (who: 'caller' | 'other-caller', args: Record<string, unknown>) =>
      registry.call('thread_read', args, request({ threadId: who, runId: who === 'caller' ? callerRun.runId : otherCallerRun.runId }))
    const read = async (args: Record<string, unknown>, who: 'caller' | 'other-caller' = 'caller') => {
      try {
        const outcome = await callAs(who, args)
        return outcome.isError ? { error: outcome.text, refusal: refusalOf(outcome) } : { body: JSON.parse(outcome.text) as Record<string, any> }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
    return { read, transcripts, botChats, completedAt: fx.engine.getRun(targetRun.runId)!.completedAt }
  }

  it('fits the continuation in the byte limit and resumes at the first omitted message', async () => {
    const { read, transcripts } = await world()
    const rows = Array.from({ length: 40 }, (_, i) => message(i, 'assistant', '字'.repeat(1324)))
    transcripts.set('target', rows)
    const first = (await read({ threadId: 'target', view: 'messages', limit: 40 })).body!
    expect(first.capped).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(THREAD_READ_MAX_BYTES)
    const second = (await read(first.readMore.args)).body!
    expect(second.messages[0].id).toBe(rows[first.messages.length].id)
  })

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

  it('pages messages with opaque readMore.args cursors, continues truncated rows, and hides internal paging fields', async () => {
    const { read, transcripts } = await world()
    const longText = `START:${'a'.repeat(THREAD_MESSAGE_MAX_CHARS)}${'b'.repeat(THREAD_MESSAGE_MAX_CHARS)}:END`
    transcripts.set('target', [
      message(0, 'user', 'First'),
      message(1, 'assistant', longText),
      message(2, 'assistant', 'Done'),
      message(3, 'system', '')
    ])

    const page1 = (await read({ threadId: 'target', view: 'messages', limit: 2 })).body!
    expect(page1.messages.map((m: { index: number }) => m.index)).toEqual([0, 1])
    expect(page1).toMatchObject({ complete: false, nextCursor: expect.any(String), readMore: { tool: 'thread_read', args: { threadId: 'target', view: 'messages', cursor: page1.nextCursor, limit: 2 } } })
    expect(page1).not.toHaveProperty('nextAfterIndex')
    const truncatedRow = page1.messages[1]
    expect(truncatedRow).toMatchObject({ truncated: true, totalChars: longText.length, readMore: { tool: 'thread_read', args: { threadId: 'target', view: 'messages', cursor: expect.any(String), limit: 1 } } })
    expect(truncatedRow).not.toHaveProperty('textHash')
    expect(truncatedRow).not.toHaveProperty('nextTextOffset')
    expect(truncatedRow).not.toHaveProperty('textOffset')

    // Reconstruct the truncated message by following readMore.args alone.
    let reconstructed = truncatedRow.text as string
    let nextArgs = truncatedRow.readMore.args as Record<string, unknown>
    for (let step = 0; step < 3; step += 1) {
      const chunk = (await read(nextArgs)).body!
      expect(chunk.messages).toHaveLength(1)
      reconstructed += chunk.messages[0].text
      if (!chunk.messages[0].truncated) break
      nextArgs = chunk.messages[0].readMore.args
    }
    expect(reconstructed).toBe(longText)

    // Trailing empty system row yields no extra page (hasMore is false even though total > last.index + 1).
    const beforeAppend = (await read(page1.readMore.args)).body!
    expect(beforeAppend.messages.map((m: { index: number }) => m.index)).toEqual([2])
    expect(beforeAppend).toMatchObject({ complete: true, nextCursor: null })
    expect(beforeAppend).not.toHaveProperty('readMore')

    // Appending a new message after the anchor does not break a page cursor.
    transcripts.get('target')!.push(message(4, 'user', 'New'))
    const page2 = (await read(page1.readMore.args)).body!
    expect(page2.messages.map((m: { index: number }) => m.index)).toEqual([2, 4])
    expect(page2).toMatchObject({ complete: true, nextCursor: null })
    expect(page2).not.toHaveProperty('readMore')

    // recent gives a ready-to-use readMore.args cursor into view "messages".
    const recent = (await read({ threadId: 'target', view: 'recent', turns: 1 })).body!
    expect(recent.readMore).toMatchObject({ tool: 'thread_read', args: { threadId: 'target', view: 'messages', cursor: expect.any(String) } })
    expect(recent.hint).not.toContain('afterIndex')
    const fullFromRecent = (await read(recent.readMore.args)).body!
    expect(fullFromRecent.messages[0].index).toBe(recent.fromIndex)
  })

  it('rejects offset args, non-messages cursor, malformed, mismatched, and stale cursors', async () => {
    const { read, transcripts } = await world()
    expect((await read({ threadId: 'target', view: 'messages', afterIndex: 0 })).refusal).toMatchObject({ code: 'unsupported_paging_arg' })
    expect((await read({ threadId: 'target', view: 'messages', textOffset: 10 })).refusal).toMatchObject({ code: 'unsupported_paging_arg' })
    expect((await read({ threadId: 'target', view: 'events', cursor: 'anything' })).refusal).toMatchObject({ code: 'invalid_cursor' })
    expect((await read({ threadId: 'target', view: 'messages', cursor: 'not-a-cursor' })).refusal).toMatchObject({ code: 'invalid_cursor' })

    const page1 = (await read({ threadId: 'target', view: 'messages', limit: 2 })).body!
    const cursor = page1.nextCursor as string
    expect((await read({ threadId: 'target', view: 'messages', cursor }, 'other-caller')).refusal).toMatchObject({ code: 'cursor_mismatch' })
    expect((await read({ threadId: 'second', view: 'messages', cursor })).refusal).toMatchObject({ code: 'cursor_mismatch' })

    // Edited anchor content invalidates the page cursor.
    transcripts.set('target', TRANSCRIPT.map((m, i) => (i === 1 ? { ...m, content: 'Edited' } : { ...m })))
    expect((await read({ threadId: 'target', view: 'messages', cursor })).refusal).toMatchObject({ code: 'stale_cursor' })

    // Replaced/deleted anchor id invalidates the cursor.
    transcripts.set('target', TRANSCRIPT.map((m, i) => (i === 1 ? { ...m, id: 'replaced-id' } : { ...m })))
    expect((await read({ threadId: 'target', view: 'messages', cursor })).refusal).toMatchObject({ code: 'stale_cursor' })

    // Cleared transcript invalidates the cursor.
    transcripts.set('target', [])
    expect((await read({ threadId: 'target', view: 'messages', cursor })).refusal).toMatchObject({ code: 'stale_cursor' })

    // Shrunk truncated message invalidates its row continuation cursor.
    transcripts.set('target', [message(0, 'assistant', 'z'.repeat(THREAD_MESSAGE_MAX_CHARS + 50))])
    const truncated = (await read({ threadId: 'target', view: 'messages' })).body!.messages[0]
    transcripts.set('target', [message(0, 'assistant', 'short')])
    expect((await read(truncated.readMore.args)).refusal).toMatchObject({ code: 'stale_cursor' })
  })

  it('canonicalizes bot chat cursor target and rejects cross-bot continuation', async () => {
    const { read } = await world()
    const page1 = (await read({ threadId: 'bot:Loki', limit: 1 })).body!
    expect(page1.readMore.args).toMatchObject({ threadId: 'bot:loki-id', view: 'messages', cursor: expect.any(String), limit: 1 })
    const page2 = (await read(page1.readMore.args)).body!
    expect(page2.messages.map((m: { id: string }) => m.id)).toEqual(['b1'])
    expect((await read({ threadId: 'bot:Other', view: 'messages', cursor: page1.nextCursor })).refusal).toMatchObject({ code: 'cursor_mismatch' })
  })

  it('accepts explicit self on view "delegations" and rejects other threads', async () => {
    const { read } = await world()
    const omitted = (await read({ view: 'delegations' })).body!
    const explicit = (await read({ view: 'delegations', threadId: 'caller' })).body!
    const byLink = (await read({ view: 'delegations', threadId: 'mousse://thread/caller' })).body!
    expect(explicit).toEqual(omitted)
    expect(byLink).toEqual(omitted)
    expect(explicit.delegations).toEqual([{ delegationId: 'd-1', status: 'running' }])
    expect((await read({ view: 'delegations', threadId: 'target' })).error).toContain('leave out threadId or pass your own threadId')
  })

  it('includes archiveBlockers in summary when present and omits it when empty', async () => {
    let blockers: Array<{ kind: 'command' | 'turn'; label: string; itemId?: string }> = [{ kind: 'command', label: 'npm run dev', itemId: 'bg-1' }]
    const { read } = await world((id) => (id === 'target' ? blockers : []))
    expect((await read({ threadId: 'target', view: 'summary' })).body?.archiveBlockers).toEqual(blockers)
    blockers = []
    expect((await read({ threadId: 'target', view: 'summary' })).body).not.toHaveProperty('archiveBlockers')
  })
})
