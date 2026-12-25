import { expect, onTestFinished, vi } from 'vitest'
import type { MousseMainService } from '../../src/mms/MousseMainService'
import { endsOf } from '../../src/mms/access/revokePerson'
import { testHarness } from '../../src/mms/run/testkit/harness'
import type { NodeId } from '../../src/shared/net'
import { PI } from '../run/phase6Fixture'
import { ScriptedPi } from '../run/subagentWorld'

export const NOTHING = { turns: 0, messages: 0, goals: 0, schedules: 0, terminals: 0 }
/** What `withWork` leaves going. */
export const WORK = { turns: 1, messages: 1, goals: 1, schedules: 1, terminals: 0 }

/** Starts `mms`, and what `node` has going there: a goal with its turn, a schedule and a waiting message. */
export async function withWork(mms: MousseMainService, node: NodeId) {
  let finish = () => {}
  const turn = new Promise<string>((resolve) => { finish = () => resolve('Done.') })
  onTestFinished(finish)
  await mms.start()
  mms.settings.set({ provider: PI })
  mms.orchestrator.setHarness(testHarness({ adapters: [new ScriptedPi(() => turn)], profileHome: mms.getProfileHomeDir() }))
  const threadId = mms.threads.createThread('Goal').id
  mms.orchestrator.threadGoal(threadId, 'set', node, 'Wait.')
  await vi.waitFor(() => expect(mms.runEngine.listRuns(threadId)[0]?.status).toBe('running'), { timeout: 15_000 })
  await mms.orchestrator.send('Wait.', false, { threadId, source: 'gui', starter: node, forceQueue: true, awaitMode: 'ack' })
  mms.scheduled.createJob({ name: 'Report', prompt: 'Go.', schedule: { kind: 'interval', minutes: 60 }, threadId, starter: node } as never)
  expect(endsOf(mms, [node])).toEqual(WORK)
  return {
    /** The agent notices a stop only when it answers. */
    finish,
    ended: (on = mms) => vi.waitFor(() => expect(endsOf(on, [node])).toEqual(NOTHING), { timeout: 15_000 })
  }
}
