import { afterEach, describe, expect, it, vi } from 'vitest'
import { claudeChildToolDenial } from '../../src/mms/harness/vendors/claude/childPolicy'
import { grantHoldsCall } from '../../src/shared/toolAliases'
import { appToolRegistry, appTurn, denied, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture, type DelegationFixture } from './delegationFixture'

describe('the subagent tools as variants of the thread tools', () => {
  let fx: DelegationFixture | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
  })

  const world = async () => {
    fx = delegationFixture()
    const callerRun = await fx.runningRun('caller')
    const targetRun = await fx.runningRun('target')
    const ledger = { start: vi.fn(() => 'inv'), commit: vi.fn(), failed: vi.fn() }
    const fake = fakeAppToolHost({
      threadMeta: (id) => ({ id, name: id, createdAt: '', updatedAt: '', startedAt: '', projectId: 'p1' }) as never,
      toolLedger: () => ledger,
      stopRun: vi.fn(async () => ({ status: 'accepted' as const, runId: targetRun.runId, sequence: 1, replayed: false }))
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'caller', runId: callerRun.runId }))
    const call = (name: string, args: Record<string, unknown>, toolCallId?: string) =>
      registry.call(name, args, request({ threadId: 'caller', runId: callerRun.runId, ...(toolCallId ? { toolCallId } : {}) }))
    return { call, registry, fake, ledger, targetRun }
  }

  it('a read-only subagent lists thread_stop, as it listed task_cancel, and the tools its old variants read', () => {
    fx = delegationFixture()
    const { registry } = appToolRegistry(fx.engine, fakeAppToolHost().host)
    const names = registry.listFor({ threadId: 'caller', readOnly: true }).map((tool) => tool.name)
    for (const name of ['thread_stop', 'thread_wait', 'thread_list', 'thread_send']) expect(names).toContain(name)
  })

  it('a call that names a thread is the new tool\'s: stopping a thread that is not yours needs its run, and stops nothing without it', async () => {
    const { call, fake, targetRun } = await world()
    const refusal = await denied(call('thread_stop', { threadId: 'target' }))
    expect(refusal?.message).toContain('runId')
    expect(fake.delegation.taskCancel).not.toHaveBeenCalled()
    expect(fake.host.stopRun).not.toHaveBeenCalled()
    // With the run it read, the Stop is the new tool's, as before.
    expect((await call('thread_stop', { threadId: 'target', runId: targetRun.runId })).isError).toBeFalsy()
    expect(fake.host.stopRun).toHaveBeenCalledTimes(1)
  })

  it('a grant of an old name holds only its variant', () => {
    expect(grantHoldsCall('task_cancel', 'thread_stop', { subagent: 'x' })).toBe(true)
    expect(grantHoldsCall('task_cancel', 'thread_stop', { threadId: 'target', runId: 'r' })).toBe(false)
    expect(grantHoldsCall('task_status', 'thread_wait', { threadId: 'target' })).toBe(false)
    expect(grantHoldsCall('list_subagents', 'thread_list', {})).toBe(false)
    expect(grantHoldsCall('continue_subagent', 'thread_send', { threadId: 'target', content: 'x' })).toBe(false)
    expect(grantHoldsCall('continue_subagent', 'thread_send', { subagent: 'x', content: 'x', intent: 'note' })).toBe(false)
    expect(grantHoldsCall('list_delegations', 'thread_read', { view: 'delegations' })).toBe(true)
    expect(grantHoldsCall('list_delegations', 'thread_read', { view: 'delegations', threadId: 'caller' }, 'caller')).toBe(true)
    expect(grantHoldsCall('list_delegations', 'thread_read', { view: 'delegations', threadId: 'other' }, 'caller')).toBe(false)
  })

  it('a read-only Claude child keeps what the old tools allowed it, and no more', () => {
    const child = { readOnly: true } as Parameters<typeof claudeChildToolDenial>[0]
    const verdict = (tool: string, args: Record<string, unknown> = {}) => claudeChildToolDenial(child, `mcp__mousse__${tool}`, args) === undefined
    expect(verdict('thread_stop', { subagent: 'x' })).toBe(true)
    expect(verdict('thread_send', { subagent: 'x', content: 'p' })).toBe(true)
    expect(verdict('thread_stop', { threadId: 'target', runId: 'r' })).toBe(false)
  })
})
