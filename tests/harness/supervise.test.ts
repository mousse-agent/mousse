import { afterEach, describe, expect, it, vi } from 'vitest'
import { interruptWithDeadline, recoverActiveRun } from '../../src/mms/harness/supervise'

const ref = { provider: 'acp', instanceId: 'acp:agent', model: 'm' }

describe('interruptWithDeadline', () => {
  afterEach(() => vi.useRealTimers())

  it('kills the process tree and forgets the session when the cancel misses its deadline', async () => {
    vi.useFakeTimers()
    const terminate = vi.fn()
    const forgetConversation = vi.fn()
    const result = interruptWithDeadline({ interrupt: () => new Promise(() => {}), terminate, forgetConversation }, ref, { threadId: 'thread-1' })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(terminate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('interrupted')
    expect(terminate).toHaveBeenCalledExactlyOnceWith(ref)
    expect(forgetConversation).toHaveBeenCalledExactlyOnceWith('thread-1')
  })

  it('kills at once when the cancel fails', async () => {
    const terminate = vi.fn()
    expect(await interruptWithDeadline({ interrupt: async () => { throw new Error('pipe closed') }, terminate }, ref)).toBe('interrupted')
    expect(terminate).toHaveBeenCalledOnce()
  })
})

describe('recoverActiveRun', () => {
  const ownership = { nativeAgentId: 'agent-1', recordedRunIds: new Set(['run-a']) }

  it('cancels the thread’s own run once and sends the current message again', async () => {
    const cancelRun = vi.fn(async () => {})
    const resend = vi.fn(async () => 'sent')
    expect(await recoverActiveRun({ agentId: 'agent-1', runId: 'run-a' }, ownership, { cancelRun, resend })).toEqual({ recovered: true, value: 'sent' })
    expect(cancelRun).toHaveBeenCalledExactlyOnceWith('run-a')
    expect(resend).toHaveBeenCalledOnce()
  })

  it.each([
    ['another agent', { agentId: 'agent-2', runId: 'run-a' }],
    ['a run Mousse did not record', { agentId: 'agent-1', runId: 'run-x' }],
    ['an unnamed run', { agentId: 'agent-1' }]
  ])('never touches %s', async (_name, conflict) => {
    const cancelRun = vi.fn(async () => {})
    const resend = vi.fn(async () => 'sent')
    expect(await recoverActiveRun(conflict, ownership, { cancelRun, resend })).toEqual({ recovered: false, reason: 'not_owned' })
    expect(cancelRun).not.toHaveBeenCalled()
    expect(resend).not.toHaveBeenCalled()
  })
})
