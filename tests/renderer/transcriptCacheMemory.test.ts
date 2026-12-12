/**
 * The revisit cache of transcripts holds no second copy of what the store shows, and stays within its size limit
 * without dropping the thread on screen.
 */
import { describe, expect, it } from 'vitest'
import { MESSAGE_CACHE_MAX_BYTES, estimateMessagesBytes, peekCachedMessages, useAppStore } from '../../src/renderer/stores/appStore'
import type { ChatMessage } from '../../src/shared/types'

function page(threadId: string, count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `${threadId}-m${index}`,
    role: index % 2 ? 'assistant' : 'user',
    content: `message ${index}`,
    timestamp: new Date(Date.UTC(2026, 11, 1, 12, 0, index)).toISOString()
  }) as ChatMessage)
}

describe('transcript revisit cache', () => {
  it('keeps the very array the store shows when a view repeats the transcript', () => {
    const held = page('t1', 200)
    useAppStore.setState({ profileId: 'cache-memory', activeThreadId: 't1', openingThreadId: null, messages: held })
    // The service sends the same 200 messages again as fresh objects (a catch-up or reconnect).
    useAppStore.getState().applyThreadView({ threadId: 't1', messages: held.map((message) => ({ ...message })) })
    const shown = useAppStore.getState().messages
    expect(shown).toBe(held)
    expect(peekCachedMessages('t1')).toBe(shown)
  })

  it('takes a changed view into the store and the cache as one array', () => {
    const held = page('t2', 3)
    useAppStore.setState({ activeThreadId: 't2', openingThreadId: null, messages: held })
    const next = [...held.map((message) => ({ ...message })), { id: 't2-new', role: 'assistant', content: 'new', timestamp: '2026-12-01T13:00:00.000Z' } as ChatMessage]
    useAppStore.getState().applyThreadView({ threadId: 't2', messages: next })
    const shown = useAppStore.getState().messages
    expect(shown.map((message) => message.id)).toContain('t2-new')
    expect(peekCachedMessages('t2')).toBe(shown)
  })

  it('drops the oldest threads past the size limit and never the one on screen', () => {
    // Each of these is a quarter of the limit's worth of text, give or take the message's other fields.
    const quarter = 'x'.repeat(Math.floor(MESSAGE_CACHE_MAX_BYTES / 2 / 4) - 4096)
    const big = (threadId: string, content = quarter): ChatMessage[] => [{ id: `${threadId}-big`, role: 'assistant', content, timestamp: '2026-12-01T12:00:00.000Z' }]
    expect(estimateMessagesBytes(big('probe')) * 4).toBeLessThanOrEqual(MESSAGE_CACHE_MAX_BYTES)

    const visit = (threadId: string, messages: ChatMessage[]) => {
      useAppStore.getState().switchToThread(threadId)
      useAppStore.getState().setMessages(messages)
    }
    for (const threadId of ['a', 'b', 'c', 'd']) visit(threadId, big(threadId))
    expect(['a', 'b', 'c', 'd'].every((threadId) => peekCachedMessages(threadId))).toBe(true)
    visit('e', big('e'))
    expect(peekCachedMessages('a')).toBeUndefined()
    expect(['b', 'c', 'd', 'e'].every((threadId) => peekCachedMessages(threadId))).toBe(true)

    // A thread larger than the whole limit stays while it is on screen; every other one leaves.
    visit('huge', big('huge', 'y'.repeat(MESSAGE_CACHE_MAX_BYTES)))
    expect(peekCachedMessages('huge')).toBe(useAppStore.getState().messages)
    expect(['b', 'c', 'd', 'e'].some((threadId) => peekCachedMessages(threadId))).toBe(false)
  })
})
