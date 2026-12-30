import type { AgentRuntimeToolApprovalRequest } from '../../shared/agents/execution'
import { canonicalJson } from '../../shared/agents/hashes'
import type { UserQuestionService } from '../orchestrator/UserQuestionService'

/**
 * Asks about a tool call that a saved agent's own rules send to a person, on the run's thread, with its exact arguments.
 * Only a person answers it: an agent could otherwise start the saved agent and allow its calls itself.
 */
export async function askPersonForTool(
  questions: Pick<UserQuestionService, 'requestAnswers'>,
  request: AgentRuntimeToolApprovalRequest,
  signal?: AbortSignal
): Promise<boolean> {
  const answers = await questions.requestAnswers([{
    id: 'approval',
    prompt: `Allow ${request.canonicalToolName}?\nDigest: ${request.argumentDigest}\nArguments: ${canonicalJson(request.arguments)}`,
    options: [{ id: 'approve', label: 'Allow this action' }, { id: 'reject', label: 'Reject' }]
  }], request.threadId, { personOnly: true, ...(signal ? { signal } : {}) })
  return answers.approval === 'approve'
}
