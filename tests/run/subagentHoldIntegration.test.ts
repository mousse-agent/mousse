/**
 * Issue #142, nested results through a real orchestrator, run engine and effect worker with scripted
 * providers: P starts a Coordinator, which starts a Reader. The Coordinator's result reaches P only
 * after the Reader's was read by a run of the Coordinator that committed (the hold rule itself, with
 * every trigger, is `subagentHold.test.ts`).
 */
import { describe, expect, it } from 'vitest'
import type { DelegationToolHost } from '../../src/mms/run/mcp/appTools/delegation'
import { childBusy } from '../../src/mms/run/delegation/hold'
import { waitFor } from './phase6Fixture'
import { useSubagentWorld, type Json } from './subagentWorld'

describe('P -> Coordinator -> Reader through the orchestrator (issue #142)', () => {
  const world = useSubagentWorld()

  /**
   * The parent starts "Coordinator"; the Coordinator starts "Reader" and ends its turn; the Reader
   * answers once `release` is called. Every other Coordinator turn (its wake) answers `final`.
   */
  const scene = async (options: { final?: string } = {}) => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const final = options.final ?? 'Coordinator final: the Reader found nothing.'
    const w = world(async (input, delegation: DelegationToolHost | undefined) => {
      if (input.prompt.includes('Review Coordinator')) {
        w.out.reader = await w.start(delegation!, 'Reader', {}, 'start:Reader')
        return 'Coordinator started the Reader.'
      }
      if (input.prompt.includes('Review Reader')) {
        await gate
        return 'Reader result.'
      }
      return final
    })
    w.steps.go = async (tools) => { w.out.coordinator = await w.start(tools, 'Coordinator') }
    await w.say('go')
    const coordinator = w.out.coordinator
    await waitFor(() => Boolean(w.out.reader), 'the Reader to start')
    await w.settled(coordinator.childRunId)
    const task = (id: string) => w.d.engine.delegations.get(id)!
    const parentTurns = () => w.adapter.turns.filter((turn) => turn.threadId === w.parent.id).map((turn) => turn.prompt)
    return { ...w, coordinator, reader: w.out.reader as Json, release, task, parentTurns, status: () => (w.d.orch as any).taskStatus(w.parent.id, { delegationId: coordinator.delegationId }) as Json }
  }

  describe('an integration run an older version queued (issue #142)', () => {
    it('merges nothing: it ends cancelled with a notice the Coordinator must read, so the answer that predates it is not published', async () => {
      let integration: string | undefined
      const w = world(async (input, delegation: DelegationToolHost | undefined) => {
        if (input.prompt.includes('Review Coordinator')) { w.out.reader = await w.start(delegation!, 'Reader', {}, 'start:Reader'); return 'Coordinator started the Reader.' }
        if (input.prompt.includes('Review Reader')) return 'Reader result.'
        if (input.prompt.startsWith('<mousse_notice kind="subagent_result"') && input.prompt.includes('Subagent "Reader"')) {
          // What `integrate_delegation` queued before Mousse stopped merging results.
          const delegationId = /kind="subagent_result" ref="(delegation:[0-9a-f-]+)"/.exec(input.prompt)![1]
          const queued = await w.d.engine.dispatch({ kind: 'send', threadId: input.threadId, clientRequestId: 'integration:legacy', source: 'integration' })
          if (queued.status !== 'accepted') throw new Error('not queued')
          integration = queued.runId
          w.d.engine.outbox.enqueue({ effectId: `effect:${queued.runId}:turn.start:1`, threadId: input.threadId, runId: queued.runId, kind: 'turn.start', payload: { kind: 'integration', threadId: input.threadId, runId: queued.runId, delegationId } })
          return 'Coordinator asked for the old merge.'
        }
        return 'Coordinator final after the integration notice.'
      })
      w.steps.go = async (tools) => { w.out.coordinator = await w.start(tools, 'Coordinator') }
      await w.say('go')
      const coordinator = w.out.coordinator
      await waitFor(() => Boolean(w.out.reader), 'the Reader to start')
      await w.settled(coordinator.childRunId)
      await w.settled(w.out.reader.childRunId)
      const task = () => w.d.engine.delegations.get(coordinator.delegationId)!
      w.reconciler.runOnce()
      await waitFor(() => Boolean(integration) && w.d.engine.getRun(integration!)?.status === 'cancelled', 'the old integration run to end')
      // It ran nothing: its outcome is an unread row that says why, and the transcript says it too.
      const notices = w.d.engine.inbox.listByStatus(coordinator.childThreadId, 'pending').filter((row) => row.kind === 'reconcile_notice')
      expect(notices).toHaveLength(1)
      expect(notices[0]).toMatchObject({ runId: integration, payload: { type: 'integration_failed', text: expect.stringContaining('Mousse no longer merges subagent results') } })
      expect(w.d.orch.getMessages(coordinator.childThreadId).some((entry) => entry.role === 'system' && entry.content.includes('was not run'))).toBe(true)
      expect(task().status).toBe('running')
      // The Coordinator reads it in a wake of its own, and its answer to it is the result.
      const wake = w.reconciler.runOnce().wakes.wakes.find((id) => w.d.engine.getRun(id)!.threadId === coordinator.childThreadId)!
      await waitFor(() => task().status !== 'running', 'the task to publish')
      expect(task().result).toMatchObject({ text: 'Coordinator final after the integration notice.', runId: wake })
    })
  })
})
