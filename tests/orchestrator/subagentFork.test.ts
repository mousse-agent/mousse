/**
 * Issue #3456: where a forked subagent's copy of its parent's conversation ends, and what that copy holds.
 *
 * Inputs that change the outcome (one row each):
 * - fork point: default (latest finished run), `atRunOrdinal`, `headEntryId`; the named run or message running,
 *   unknown, or not model-delivered; no runs; a committed head that is still / no longer in the transcript.
 * - transcript: a `/clear` before the head, rows the model never saw (hidden, not sent, an owner relay), messages after
 *   the head, an excerpt that needs room in the budget.
 */
import { describe, expect, it } from 'vitest'
import { buildSubagentForkPrompt, resolveForkPoint, type ForkRunView } from '../../src/mms/orchestrator/subagentFork'
import type { ChatMessage } from '../../src/shared/types'

let seq = 0
const msg = (role: 'user' | 'assistant', content: string, turnId: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: `m${++seq}`, role, content, timestamp: '2026-12-01T00:00:00.000Z', turnId, ...extra }) as ChatMessage

const runs: ForkRunView[] = [
  { runId: 'r1', ordinal: 1, status: 'completed' },
  { runId: 'r2', ordinal: 2, status: 'interrupted' },
  { runId: 'r3', ordinal: 3, status: 'running' }
]
const q1 = msg('user', 'Plan the cache', 'r1')
const a1 = msg('assistant', 'Use an LRU', 'r1')
const q2 = msg('user', 'And eviction?', 'r2')
const a2 = msg('assistant', 'Evict by size', 'r2')
const hiddenA2 = msg('assistant', 'secret draft', 'r2', { hidden: true })
const q3 = msg('user', 'Now write it', 'r3')
const transcript = [q1, a1, q2, a2, hiddenA2, q3]

describe('resolveForkPoint', () => {
  const rows: Array<[string, Parameters<typeof resolveForkPoint>[0], ReturnType<typeof resolveForkPoint>]> = [
    ['default: the latest finished run (an interrupted one counts), never the running one', { runs, messages: transcript },
      { ok: true, sourceRunId: 'r2', sourceRunOrdinal: 2, headEntryId: a2.id }],
    ['a committed head still in the transcript wins', { runs, messages: transcript, committedHead: () => q2.id },
      { ok: true, sourceRunId: 'r2', sourceRunOrdinal: 2, headEntryId: q2.id }],
    ['a committed head no longer in the transcript (undone) falls back to the run\'s latest model message', { runs, messages: transcript, committedHead: () => 'gone' },
      { ok: true, sourceRunId: 'r2', sourceRunOrdinal: 2, headEntryId: a2.id }],
    ['atRunOrdinal names an earlier finished run', { runs, messages: transcript, atRunOrdinal: 1 },
      { ok: true, sourceRunId: 'r1', sourceRunOrdinal: 1, headEntryId: a1.id }],
    ['atRunOrdinal of the running run is refused', { runs, messages: transcript, atRunOrdinal: 3 },
      { ok: false, code: 'run_not_forkable', message: expect.any(String) } as never],
    ['atRunOrdinal of no run is refused', { runs, messages: transcript, atRunOrdinal: 9 },
      { ok: false, code: 'run_not_found', message: expect.any(String) } as never],
    ['headEntryId of a finished turn ends the copy there', { runs, messages: transcript, headEntryId: q2.id },
      { ok: true, sourceRunId: 'r2', sourceRunOrdinal: 2, headEntryId: q2.id }],
    ['headEntryId in the running turn is refused', { runs, messages: transcript, headEntryId: q3.id },
      { ok: false, code: 'run_not_forkable', message: expect.any(String) } as never],
    ['headEntryId of a row the model never saw is refused', { runs, messages: transcript, headEntryId: hiddenA2.id },
      { ok: false, code: 'entry_not_forkable', message: expect.any(String) } as never],
    ['headEntryId not in the thread is refused', { runs, messages: transcript, headEntryId: 'nope' },
      { ok: false, code: 'entry_not_found', message: expect.any(String) } as never],
    ['a thread with no finished run is refused', { runs: [runs[2]!], messages: [q3] },
      { ok: false, code: 'no_forkable_run', message: expect.any(String) } as never]
  ]
  it.each(rows)('%s', (_name, input, expected) => {
    expect(resolveForkPoint(input)).toEqual(expected)
  })

  // `/clear` adds a row of no run and starts no run, so the latest finished run's committed head is still the message
  // before it: a fork after it must still copy nothing.
  it('a /clear after the latest finished run forks with an empty copy, whatever that run committed', () => {
    const cleared = { ...msg('assistant', 'Context cleared', 'r1', { kind: 'context_cleared' }), turnId: undefined } as ChatMessage
    const point = resolveForkPoint({ runs: runs.slice(0, 1), messages: [q1, a1, cleared], committedHead: () => a1.id })
    expect(point).toMatchObject({ ok: true, sourceRunOrdinal: 1, headEntryId: null })
    const built = buildSubagentForkPrompt({ messages: [q1, a1, cleared], headEntryId: point.ok ? point.headEntryId : 'x', budgetChars: 10_000, sourceLabel: 'T' })
    expect(built.promptBlock).toBe('')
  })

  it('a committed head the model no longer sees (hidden since) gives way to the run\'s latest model message', () => {
    expect(resolveForkPoint({ runs, messages: transcript, committedHead: () => hiddenA2.id })).toMatchObject({ ok: true, sourceRunOrdinal: 2, headEntryId: a2.id })
  })
})

describe('buildSubagentForkPrompt', () => {
  it('copies only model-delivered messages from the latest /clear through the head, never after it', () => {
    const before = msg('user', 'Before the clear', 'r1')
    const cleared = msg('assistant', 'Context cleared', 'r1', { kind: 'context_cleared' })
    const relayed = msg('user', 'Owner answer relayed by a bot', 'r1', { ownerRelay: true } as Partial<ChatMessage>)
    const unsent = msg('user', 'Never sent', 'r1', { notSent: true } as Partial<ChatMessage>)
    const after = msg('user', 'After the head', 'r3')
    const built = buildSubagentForkPrompt({ messages: [before, cleared, q1, relayed, unsent, a1, hiddenA2, after], headEntryId: hiddenA2.id, budgetChars: 10_000, sourceLabel: 'Cache work' })
    expect(built.promptBlock).toContain('User: Plan the cache')
    expect(built.promptBlock).toContain('Assistant: Use an LRU')
    expect(built.promptBlock).toContain('<transfer label="fork of Cache work">')
    for (const leaked of ['Before the clear', 'Owner answer relayed', 'Never sent', 'secret draft', 'After the head']) expect(built.promptBlock).not.toContain(leaked)
    expect(built.includedEntryIds).toEqual([q1.id, a1.id])
  })

  it('reserves the excerpt\'s room first: the excerpt is whole and older exchanges give way', () => {
    const long = 'x'.repeat(400)
    const old = [msg('user', `old question ${long}`, 'r1'), msg('assistant', `old answer ${long}`, 'r1')]
    const recent = [msg('user', 'recent question', 'r2'), msg('assistant', 'recent answer', 'r2')]
    const excerpt = `Excerpt: ${'e'.repeat(600)}`
    const messages = [...old, ...recent]
    const roomy = buildSubagentForkPrompt({ messages, headEntryId: recent[1]!.id, budgetChars: 1_400, sourceLabel: 'T' })
    expect(roomy.includedEntryIds).toHaveLength(4)
    const tight = buildSubagentForkPrompt({ messages, headEntryId: recent[1]!.id, excerpt: { text: excerpt }, budgetChars: 1_400, sourceLabel: 'T' })
    expect(tight.promptBlock).toContain(`<transfer label="excerpt to review">\n${excerpt}\n</transfer>`)
    expect(tight.includedEntryIds).toEqual(recent.map((message) => message.id))
    expect(tight.omittedCount).toBe(2)
  })

  it('with no head (forked after /clear) carries only the excerpt', () => {
    const built = buildSubagentForkPrompt({ messages: transcript, headEntryId: null, excerpt: { text: 'Look at this line' }, budgetChars: 10_000, sourceLabel: 'T' })
    expect(built.promptBlock).toBe('<transfer label="excerpt to review">\nLook at this line\n</transfer>')
    expect(built.includedEntryIds).toEqual([])
  })
})
