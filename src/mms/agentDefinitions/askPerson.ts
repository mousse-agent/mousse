import { randomUUID } from 'node:crypto'
import type { AgentRuntimeToolApprovalRequest } from '../../shared/agents/execution'
import { canonicalJson } from '../../shared/agents/hashes'
import type { UserQuestion } from '../../shared/types'
import type { UserQuestionService } from '../orchestrator/UserQuestionService'

/** The question about one tool call, with its exact arguments. */
function toolQuestion(request: AgentRuntimeToolApprovalRequest): UserQuestion {
  return {
    id: 'approval',
    prompt: `Allow ${request.canonicalToolName}?\nDigest: ${request.argumentDigest}\nArguments: ${canonicalJson(request.arguments)}`,
    options: [{ id: 'approve', label: 'Allow this action' }, { id: 'reject', label: 'Reject' }]
  }
}

/**
 * Asks about a tool call that a saved agent's own rules send to a person, on the run's thread, with its exact arguments.
 * Only a person answers it: an agent could otherwise start the saved agent and allow its calls itself.
 */
export async function askPersonForTool(
  questions: Pick<UserQuestionService, 'requestAnswers'>,
  request: AgentRuntimeToolApprovalRequest,
  signal?: AbortSignal
): Promise<boolean> {
  const answers = await questions.requestAnswers([toolQuestion(request)], request.threadId, { personOnly: true, ...(signal ? { signal } : {}) })
  return answers.approval === 'approve'
}

/**
 * The same for a tool call of a workflow's agent step: asked on `threadId`, the workflow's own thread, where its other
 * steps ask and the person looks, not on the thread the step's agent works in. The step keeps the request (`HeldAsk`),
 * so a message or a turn of that thread neither answers nor clears it; it goes with the answer or the step (`signal`).
 */
export function askPersonForStepTool(
  questions: Pick<UserQuestionService, 'showHeldAsks'>,
  threadId: string,
  request: AgentRuntimeToolApprovalRequest,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  const requestId = `wf_tool_${randomUUID()}`
  return new Promise((resolve) => {
    const withdraw = (): void => {
      questions.showHeldAsks(requestId, [])
      resolve(false)
    }
    signal.addEventListener('abort', withdraw, { once: true })
    questions.showHeldAsks(requestId, [{
      requestId,
      threadId,
      questions: [{ ...toolQuestion(request), workflow: 'allow' }],
      settle: (answers) => {
        signal.removeEventListener('abort', withdraw)
        resolve(answers?.approval === 'approve')
        return { ok: true }
      }
    }])
  })
}
