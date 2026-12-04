/**
 * The provider's background tasks reach the app by name: what a runtime reports to its live host
 * (`LiveProcessHost.backgroundTasks`) is what `thread.backgroundWork` gives the composer's island, while the provider's
 * work runs, and the app is told each time it changes.
 */
import { describe, expect, it } from 'vitest'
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
  orch.setHarness({ setLiveHost: (next: LiveProcessHost | null) => { host = next }, setMcpAttachment: () => undefined } as never)
  const told: string[] = []
  orch.on('background-work', ({ threadId }: { threadId: string }) => told.push(threadId))
  return { orch, host: () => host!, told }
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
})
