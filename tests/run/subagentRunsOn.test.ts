/**
 * A subagent started without naming a model runs on its parent's, and its row says so for good: what it runs on is
 * recorded at launch, so a later switch of the parent's model never changes the icon or model a subagent shows.
 * A row from before launches recorded it reads the subagent's own run, never the parent's current model.
 * A real `OrchestratorService`, Run Engine and effect worker with a scripted pi adapter (`subagentWorld`).
 */
import { describe, expect, it } from 'vitest'
import { CLAUDE, PI, waitFor } from './phase6Fixture'
import { useSubagentWorld, type Json } from './subagentWorld'

describe('what an inherited subagent runs on', () => {
  const world = useSubagentWorld()

  const startInherited = async () => {
    const w = world()
    w.d.orch.setThreadModelOverride(w.parent.id, PI)
    w.steps['delegate'] = async (tools) => {
      w.out.task = await w.start(tools, 'Inheritor')
    }
    await w.say('delegate')
    await waitFor(() => Boolean(w.out.task?.childRunId), 'the subagent to start')
    await w.settled(w.out.task!.childRunId)
    const childBinding = w.d.engine.bindingForRun(w.out.task!.childRunId)!
    // The parent switches to another agent and model after the subagent ran.
    w.d.orch.setThreadModelOverride(w.parent.id, CLAUDE)
    const row = () => ((w.d.orch as any).subagentView(w.parent.id) as Json[]).find((entry) => entry.childThreadId === w.out.task!.childThreadId)!
    return { w, childBinding, row }
  }

  it('records the inherited agent and model at launch, and keeps them when the parent switches', async () => {
    const { w, childBinding, row } = await startInherited()
    expect(childBinding).toMatchObject({ instanceId: PI.instanceId, model: PI.model })
    expect(w.d.engine.delegations.get(w.out.task!.delegationId)).toMatchObject({ provider: PI.instanceId, model: PI.model })
    expect(row()).toMatchObject({ provider: PI.instanceId, model: PI.model })
  })

  it('reads an older row with nothing recorded from the subagent\'s own run, not from its parent', async () => {
    const { w, row } = await startInherited()
    // As launches before this change wrote an inherited subagent's row.
    w.d.engine.store.db.statement('UPDATE delegations SET provider = NULL, model = NULL, effort = NULL WHERE delegation_id = ?').run(w.out.task!.delegationId)
    expect(w.d.engine.delegations.get(w.out.task!.delegationId)).toMatchObject({ provider: null, model: null })
    expect(row()).toMatchObject({ provider: PI.instanceId, model: PI.model })
  })
})
