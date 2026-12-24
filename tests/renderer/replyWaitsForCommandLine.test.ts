/** The live row's line while a reply stays open for a command that went on in the background. */
import type { UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'
import { announcementOf, describeTurnProgress, type TurnProgressState } from '../../src/renderer/chat/components/agent-elements/turn-progress'

const messages = [
  { id: 'u', role: 'user', parts: [{ type: 'text', text: 'run the tests' }] },
  { id: 'a', role: 'assistant', parts: [{ type: 'text', text: 'The tests still run.' }] }
] as UIMessage[]
const line = (state: TurnProgressState) => describeTurnProgress({ state, messages, now: 0 })

describe('a reply that waits for a command', () => {
  it('says so below the words already written, and a screen reader hears the same', () => {
    const progress = line({ phase: 'responding', step: { kind: 'command', command: 'npm test' } })
    expect(progress).toMatchObject({ label: 'Waiting for', detail: 'npm test' })
    expect(announcementOf(progress)).toBe('Waiting for npm test')
  })

  it('shows a long command short, and names one it does not know "a command"', () => {
    expect(line({ phase: 'responding', step: { kind: 'command', command: `echo ${'x'.repeat(500)}` } })!.detail).toHaveLength(118)
    expect(announcementOf(line({ phase: 'responding', step: { kind: 'command', command: '' } }))).toBe('Waiting for a command')
  })

  it('a Stop is said first', () => {
    expect(line({ phase: 'responding', stopping: true, step: { kind: 'command', command: 'npm test' } })!.kind).toBe('stopping')
  })
})
