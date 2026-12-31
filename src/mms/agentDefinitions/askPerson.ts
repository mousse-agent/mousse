import { randomUUID } from 'node:crypto'
import { relative } from 'node:path'
import type { AgentRuntimeToolApprovalRequest } from '../../shared/agents/execution'
import { spellHiddenCharacters } from '../../shared/agentActivity'
import { canonicalJson } from '../../shared/agents/hashes'
import type { UserQuestion } from '../../shared/types'
import type { UserQuestionService } from '../orchestrator/UserQuestionService'
import { DomainRpcError } from '../protocol/domainRegistry'
import { insideFolder } from '../run/mcp/appTools/appearance'

const toolQuestion = (prompt: string): UserQuestion => ({
  id: 'approval',
  prompt,
  options: [{ id: 'approve', label: 'Allow this action' }, { id: 'reject', label: 'Reject' }]
})

/**
 * Asks about a tool call that a saved agent's own rules send to a person, on the run's thread, with its exact arguments.
 * Only a person answers it: an agent could otherwise start the saved agent and allow its calls itself.
 */
export async function askPersonForTool(
  questions: Pick<UserQuestionService, 'requestAnswers'>,
  request: AgentRuntimeToolApprovalRequest,
  signal?: AbortSignal
): Promise<boolean> {
  const question = toolQuestion(`Allow ${request.canonicalToolName}?\nDigest: ${request.argumentDigest}\nArguments: ${canonicalJson(request.arguments)}`)
  const answers = await questions.requestAnswers([question], request.threadId, { personOnly: true, ...(signal ? { signal } : {}) })
  return answers.approval === 'approve'
}

/** The files a call writes or edits, relative to the folder it runs in when they are inside it; none for any other call. */
export function changedFiles({ classification, workspacePaths: [folder, ...files] }: Pick<AgentRuntimeToolApprovalRequest, 'classification' | 'workspacePaths'>): string[] {
  if (classification !== 'write') return []
  return [...new Set(files)].map((file) => (insideFolder(folder, file) ? relative(folder!, file) : file).replaceAll('\n', '\\n').replaceAll('\t', '\\t'))
}

/**
 * What a workflow's step asks about a tool call: as a plain turn, the file it changes (not its text) or the command it
 * runs; of any other tool, its name and its arguments, one on each line.
 */
export function stepToolPrompt(request: AgentRuntimeToolApprovalRequest): string {
  return spellHiddenCharacters(toolPrompt(request))
}

function toolPrompt(request: AgentRuntimeToolApprovalRequest): string {
  const files = changedFiles(request)
  if (files.length) return [`Allow the agent to ${request.canonicalToolName} this file?`, ...files].join('\n')
  const { arguments: args, mcpTool } = request
  if (request.classification === 'script' && typeof args.command === 'string') return `Allow the agent to run this command?\n${args.command}`
  const tool = mcpTool ? `${mcpTool.serverName} / ${mcpTool.toolName}` : `the ${request.canonicalToolName.replaceAll('_', ' ')} tool`
  // A line that continues an argument is set in, so no text in it reads as another argument.
  const lines = Object.entries(args).map(([name, value]) => `${name}: ${typeof value === 'string' && value ? value : JSON.stringify(value)}`.replace(/\r\n?|\n/g, '\n    '))
  return [`Allow the agent to use ${tool}?`, ...lines].join('\n')
}

/**
 * Asks about a tool call of a workflow's agent step on `threadId`, the workflow's own thread, where its other steps ask
 * and the person looks, not on the thread the step's agent works in. The step keeps the request (`HeldAsk`), so a message
 * or a turn of that thread neither answers nor clears it; it goes with the answer or the step (`signal`).
 */
export function askPersonForStepTool(
  questions: Pick<UserQuestionService, 'showHeldAsks'>,
  threadId: string,
  request: AgentRuntimeToolApprovalRequest,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  const requestId = `wf_${randomUUID()}`
  return new Promise((resolve) => {
    const withdraw = (): void => {
      questions.showHeldAsks(requestId, [])
      resolve(false)
    }
    signal.addEventListener('abort', withdraw, { once: true })
    questions.showHeldAsks(requestId, [{
      requestId,
      threadId,
      questions: [{ ...toolQuestion(stepToolPrompt(request)), workflow: 'allow' }],
      settle: (answers) => {
        const answer = answers ? answers.approval : 'reject'
        if (answer !== 'approve' && answer !== 'reject') throw new DomainRpcError('invalid_input', 'Pick Allow this action or Reject')
        signal.removeEventListener('abort', withdraw)
        resolve(answer === 'approve')
        return { ok: true, decision: answer === 'approve' ? 'allow' : 'reject' }
      }
    }])
  })
}
