import type { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { EffectWorker } from '../../src/mms/run/EffectWorker'
import type { RunEngine } from '../../src/mms/run/RunEngine'

/** Delivers answers for provider and approval-store tests that do not run an orchestrator. */
export function approvalWorker(engine: RunEngine, questions: UserQuestionService): EffectWorker {
  return new EffectWorker({
    outbox: engine.outbox,
    owner: engine.leaseOwner,
    executors: {
      'request.respond': async (effect) => { questions.deliver((effect.payload as { requestId: string }).requestId) }
    }
  })
}
