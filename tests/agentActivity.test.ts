import { describe, expect, it } from 'vitest'
import { activityFromToolCall, capTail } from '../src/shared/agentActivity'

const startedAt = '2026-01-01T00:00:00.000Z'

const from = (toolName: string, input?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  activityFromToolCall({ toolName, input, startedAt, ...extra })

describe('activityFromToolCall', () => {
  it('keeps only the bounded record of a Mousse delegation call', () => {
    const item = from('delegate_task', { title: 'Research', prompt: 'SECRET PROMPT TEXT', subagent: 'scout' })
    expect(item).toMatchObject({ kind: 'generic', input: { title: 'Research', subagent: 'scout' } })
    expect(JSON.stringify(item)).not.toContain('SECRET PROMPT TEXT')
    expect(JSON.stringify(from('mcp__mousse__delegate_task', { prompt: 'SECRET PROMPT TEXT' }))).not.toContain('SECRET PROMPT TEXT')
  })
})

describe('capTail', () => {
  it('strips ANSI sequences and NUL bytes before measuring', () => {
    const result = capTail('\u001b[31mred\u001b[0m\u0000 text\u001b]0;title\u0007', 100)
    expect(result.text).toBe('red text')
    expect(result.bytes).toBe(8)
  })
})
