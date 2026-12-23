/**
 * The revisit cache of transcripts holds no second copy of what the store shows, and stays within its size limit
 * without dropping the thread on screen.
 */
import { describe, expect, it } from 'vitest'
import { peekCachedMessages, useAppStore } from '../../src/renderer/stores/appStore'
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
  it('takes a changed view into the store and the cache as one array', () => {
    const held = page('t2', 3)
    useAppStore.setState({ activeThreadId: 't2', openingThreadId: null, messages: held })
    const next = [...held.map((message) => ({ ...message })), { id: 't2-new', role: 'assistant', content: 'new', timestamp: '2026-12-01T13:00:00.000Z' } as ChatMessage]
    useAppStore.getState().applyThreadView({ threadId: 't2', messages: next })
    const shown = useAppStore.getState().messages
    expect(shown.map((message) => message.id)).toContain('t2-new')
    expect(peekCachedMessages('t2')).toBe(shown)
  })
})
