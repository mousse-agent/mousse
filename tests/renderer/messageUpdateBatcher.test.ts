import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMessageUpdateBatcher } from '../../src/renderer/stores/messageUpdateBatcher'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ChatMessage } from '../../src/shared/types'

const reply = (content: string, id = 'r1'): ChatMessage =>
  ({ id, role: 'assistant', content, timestamp: '2026-11-10T10:00:00.000Z', streaming: true }) as ChatMessage

/** A hand-driven frame clock. */
function frames() {
  let queued: Array<() => void> = []
  return {
    schedule: (run: () => void) => {
      queued.push(run)
      return () => { queued = queued.filter((entry) => entry !== run) }
    },
    tick: () => {
      const due = queued
      queued = []
      for (const run of due) run()
    },
    pending: () => queued.length
  }
}

describe('createMessageUpdateBatcher', () => {
  it('applies held text before a turn-state event, so a turn never shows ended without its last words', () => {
    const clock = frames()
    useAppStore.setState({
      activeThreadId: 't1',
      earlierByThread: {},
      messages: [{ id: 'u1', role: 'user', content: 'Hi', timestamp: '2026-11-10T09:59:00.000Z' } as ChatMessage, reply('The first')]
    })
    const batcher = createMessageUpdateBatcher({
      apply: (_t, messages) => useAppStore.getState().updateMessages(messages),
      isCurrent: () => true,
      schedule: clock.schedule
    })
    batcher.push('t1', reply('The first and the last words'))
    let shownWhenEnded = ''
    // As App wires the daemon's turn-state events.
    const onTurnState = batcher.flushBefore((phase: string) => {
      shownWhenEnded = `${phase}: ${useAppStore.getState().messages.at(-1)!.content}`
    })
    onTurnState('idle')
    expect(shownWhenEnded).toBe('idle: The first and the last words')
    // Nothing is left for the frame.
    expect(clock.pending()).toBe(0)
  })

  afterEach(() => {
    vi.useRealTimers()
  })
})
