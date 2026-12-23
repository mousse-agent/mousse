import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { isModelDeliveredMessage, latestModelHeadEntryId, sliceRecentExchanges } from '../../src/mms/orchestrator/sliceRecentExchanges'

const msg = (id: string, role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role,
  content,
  timestamp: '2026-12-19T00:00:00.000Z',
  ...extra
})

describe('sliceRecentExchanges and model head selection', () => {
  it('excludes hidden, streaming, notSent, ownerRelay, launchedThread, secretShare, unaccepted or handed-back steers, and presentation kinds', () => {
    const messages: ChatMessage[] = [
      msg('u1', 'user', 'hello'),
      msg('a1', 'assistant', 'hi there'),
      msg('h1', 'user', 'hidden undone', { hidden: true }),
      msg('s1', 'assistant', 'still streaming', { streaming: true }),
      msg('ns1', 'user', 'never sent after restart', { notSent: true }),
      msg('or1', 'user', 'private owner relay', { ownerRelay: { requestId: 'r1', question: 'q', answer: 'secret', botId: 'b1', botName: 'Bot', at: '2026-12-19T00:00:00.000Z' } as never }),
      msg('lt1', 'assistant', 'launched', { launchedThread: { threadId: 'child-1' } }),
      msg('ss1', 'assistant', 'secret shared', { secretShare: { shareId: 'sh1', names: ['API_KEY'] } }),
      // A steer has a transcript row only once the turn read it (`consumeSteers`).
      msg('as1', 'user', 'accepted steer', { steered: true }),
      msg('cmp', 'assistant', 'Context compacted', { kind: 'context_compaction' }),
      msg('thk', 'assistant', 'thinking...', { kind: 'thinking' }),
      msg('ret', 'assistant', 'Retrying...', { kind: 'provider_retry' })
    ]

    expect(messages.filter(isModelDeliveredMessage).map((m) => m.id)).toEqual(['u1', 'a1', 'as1'])
    expect(latestModelHeadEntryId(messages)).toBe('as1')

    const sliced = sliceRecentExchanges({ messages, budgetChars: 10_000 })
    expect(sliced.includedEntryIds).toEqual(['u1', 'a1', 'as1'])
    expect(sliced.promptBlock).toContain('hello')
    expect(sliced.promptBlock).toContain('accepted steer')
    expect(sliced.promptBlock).not.toContain('private owner relay')
    expect(sliced.promptBlock).not.toContain('never sent after restart')
    expect(sliced.promptBlock).not.toContain('hidden undone')
  })

  it('keeps the head on the last reply when a background task\'s approval is answered after the turn, while a handoff still reads the answer', () => {
    const answered = { questionAnswers: [{ prompt: 'Allow Claude Code to run a command (Bash)?', chosen: ['Allow once'] }] }
    const messages: ChatMessage[] = [
      msg('u1', 'user', 'merge both PRs'),
      msg('a1', 'assistant', 'Both are merged.'),
      msg('qa1', 'user', 'Q: Allow Claude Code to run a command (Bash)?\nA: Allow once', answered),
      msg('u2', 'user', 'are they live?')
    ]

    expect(latestModelHeadEntryId(messages, 'u2')).toBe('a1')
    expect(sliceRecentExchanges({ messages, beforeEntryId: 'u2', budgetChars: 10_000 }).promptBlock).toContain('A: Allow once')
  })

  it('stops hard at the latest /clear row and respects beforeEntryId', () => {
    const messages: ChatMessage[] = [
      msg('u1', 'user', 'old topic'),
      msg('a1', 'assistant', 'old answer'),
      msg('clr', 'assistant', 'Context cleared', { kind: 'context_cleared' }),
      msg('u2', 'user', 'new topic'),
      msg('a2', 'assistant', 'new answer'),
      msg('u3', 'user', 'current prompt')
    ]

    expect(latestModelHeadEntryId(messages, 'u3')).toBe('a2')
    expect(latestModelHeadEntryId(messages.slice(0, 3))).toBeNull()

    const sliced = sliceRecentExchanges({ messages, beforeEntryId: 'u3', budgetChars: 10_000 })
    expect(sliced.includedEntryIds).toEqual(['u2', 'a2'])
    expect(sliced.promptBlock).not.toContain('old topic')
    expect(sliced.promptBlock).not.toContain('current prompt')
  })

  it('always reserves approvalNotes and transfers first, then packs whole recent exchanges inside one combined budget', () => {
    const messages: ChatMessage[] = [
      msg('u1', 'user', 'first '.repeat(20)),
      msg('a1', 'assistant', 'reply one '.repeat(20)),
      msg('u2', 'user', 'second question'),
      msg('a2', 'assistant', 'second answer')
    ]

    const sliced = sliceRecentExchanges({
      messages,
      budgetChars: 260,
      approvalNotes: ['Approved Bash: npm test'],
      transfers: [{ label: 'fork-a', body: 'Fork found root cause in parser.ts.' }]
    })

    expect(sliced.promptBlock).toContain('Approved Bash: npm test')
    expect(sliced.promptBlock).toContain('Fork found root cause in parser.ts.')
    expect(sliced.includedEntryIds).toEqual(['u2', 'a2'])
    expect(sliced.omittedCount).toBe(2)
    expect(sliced.promptBlock).toContain('[2 earlier messages omitted]')
    expect(sliced.promptBlock).not.toContain('first first')
  })

  it('truncates an oversized single recent exchange instead of dropping all history', () => {
    const messages: ChatMessage[] = [
      msg('u1', 'user', 'A'.repeat(500)),
      msg('a1', 'assistant', 'B'.repeat(500))
    ]
    const sliced = sliceRecentExchanges({ messages, budgetChars: 200 })
    expect(sliced.includedEntryIds).toEqual(['u1', 'a1'])
    expect(sliced.promptBlock).toContain('[truncated]')
    expect(sliced.usedChars).toBeLessThanOrEqual(210)
  })
})
