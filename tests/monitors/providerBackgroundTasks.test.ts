/**
 * The provider's background tasks reach the app by name: what a runtime reports to its live host
 * (`LiveProcessHost.backgroundTasks`) is what `thread.backgroundWork` gives the composer's island, while the provider's
 * work runs, and the app is told each time it changes.
 */
import { describe, expect, it, vi } from 'vitest'
import { providerTaskStopId } from '../../src/shared/backgroundWork'
import { ClaudeSubscriptionAdapter } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { testHarness } from '../../src/mms/run/testkit/harness'
import { AgentRegistry } from '../../src/mms/agents/AgentRegistry'
import { TaskQueue } from '../../src/mms/tasks/TaskQueue'
import { OrchestratorService } from '../../src/mms/orchestrator/OrchestratorService'
import { PtyManager } from '../../src/mms/terminals/PtyManager'
import { WorktreeManager } from '../../src/mms/worktree/WorktreeManager'
import type { LiveProcessHost } from '../../src/mms/harness/driver'
import { getDefaultSettings } from '../../src/shared/settings'
import { tmpdir } from 'node:os'

function orchestrator() {
  const orch = new OrchestratorService(
    new AgentRegistry(), new TaskQueue(), new WorktreeManager(tmpdir()), new PtyManager(),
    { get: () => getDefaultSettings() } as never, {} as never
  )
  let host: LiveProcessHost | null = null
  const stopBackgroundTask = vi.fn(async (_threadId: string, _taskId: string): Promise<'stopped' | 'not_active'> => 'stopped')
  const stopThread = vi.fn(async () => 'stopped' as const)
  orch.setHarness({ setLiveHost: (next: LiveProcessHost | null) => { host = next }, setMcpAttachment: () => undefined, stopBackgroundTask, stopThread } as never)
  const told: string[] = []
  orch.on('background-work', ({ threadId }: { threadId: string }) => told.push(threadId))
  return { orch, host: () => host!, told, stopBackgroundTask, stopThread }
}

describe('the provider background tasks in a thread\'s background work', () => {
  it('lists the tasks the runtime names while its work runs, and drops them when they or the work end', () => {
    const { orch, host, told } = orchestrator()
    host().backgroundWork!('t1', true)
    expect(orch.backgroundWork('t1').providerTasks).toBeUndefined()

    told.length = 0
    host().backgroundTasks!('t1', [{ id: 'b1', kind: 'shell', description: 'Run\n  the tests' }, { id: 'a1', kind: 'agent', description: 'Look into the picker' }])
    expect(told).toEqual(['t1'])
    expect(orch.backgroundWork('t1')).toMatchObject({
      providerWork: true,
      providerTasks: [{ id: 'b1', kind: 'shell', description: 'Run the tests' }, { id: 'a1', kind: 'agent', description: 'Look into the picker' }]
    })
    expect(orch.backgroundWork('t2').providerTasks).toBeUndefined()

    // The work ended before its last task list did: no task is shown as running.
    host().backgroundWork!('t1', false)
    expect(orch.backgroundWork('t1').providerTasks).toBeUndefined()

    told.length = 0
    host().backgroundTasks!('t1', [])
    expect(told).toEqual(['t1'])
    host().backgroundWork!('t1', true)
    expect(orch.backgroundWork('t1').providerTasks).toBeUndefined()
  })

  it('the harness reaches Claude\'s stop of one task through its adapter', async () => {
    const stopBackgroundTask = vi.fn(async (): Promise<'stopped' | 'not_active'> => 'stopped')
    const claude = new ClaudeSubscriptionAdapter(() => ({ stopBackgroundTask }) as never)
    const harness = testHarness({ adapters: [claude] })
    harness.instanceMap.setEntry('claude', { driver: 'claude', enabled: true, config: {} })
    // The runtime starts on first use, as a turn starts it; a thread with a task has had one.
    harness.nativeToolNames('claude', [])
    try {
      await expect(harness.stopBackgroundTask!('t1', 'b1')).resolves.toBe('stopped')
      expect(stopBackgroundTask).toHaveBeenCalledExactlyOnceWith('t1', 'b1')
      stopBackgroundTask.mockResolvedValue('not_active')
      await expect(harness.stopBackgroundTask!('t1', 'b1')).resolves.toBe('not_active')
    } finally {
      harness.stop()
    }
  })

  it('stops one task the provider listed as stoppable, and nothing else', async () => {
    const { orch, host, stopBackgroundTask, stopThread } = orchestrator()
    host().backgroundWork!('t1', true)
    host().backgroundTasks!('t1', [
      { id: 'b1', kind: 'shell', description: 'Run the tests', stoppable: true },
      { id: 'b2', kind: 'shell', description: 'Old build', ended: true }
    ])
    expect(orch.backgroundWork('t1').providerTasks?.map((task) => [task.id, task.stoppable, task.ended])).toEqual([['b1', true, undefined], ['b2', undefined, true]])
    expect(await orch.stopBackground('t1', providerTaskStopId('b1'))).toBe(true)
    expect(stopBackgroundTask).toHaveBeenCalledExactlyOnceWith('t1', 'b1')
    // Not stoppable, not listed, or another thread's: refused without reaching the provider.
    expect(await orch.stopBackground('t1', providerTaskStopId('b2'))).toBe(false)
    expect(await orch.stopBackground('t1', providerTaskStopId('zz'))).toBe(false)
    expect(await orch.stopBackground('t2', providerTaskStopId('b1'))).toBe(false)
    expect(stopBackgroundTask).toHaveBeenCalledTimes(1)
    expect(stopThread).not.toHaveBeenCalled()
  })

  it('a stop the provider fails says so in the thread, as a warning', async () => {
    const { orch, host, stopBackgroundTask } = orchestrator()
    const noted = vi.spyOn(orch, 'noteThreadUpdate').mockResolvedValue('delivered')
    stopBackgroundTask.mockRejectedValueOnce(new Error('Claude Code did not answer the stop in time.'))
    host().backgroundWork!('t1', true)
    host().backgroundTasks!('t1', [{ id: 'b1', kind: 'shell', description: 'Run the tests', stoppable: true }])
    expect(await orch.stopBackground('t1', providerTaskStopId('b1'))).toBe(false)
    expect(noted).toHaveBeenCalledExactlyOnceWith('t1', expect.stringContaining('did not answer the stop in time'), expect.objectContaining({ kind: 'warning' }))
  })
})
