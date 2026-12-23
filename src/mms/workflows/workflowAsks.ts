import type { UserQuestion } from '../../shared/types'
import { getNodeCatalogEntry, isPlainObject, type BoundedJsonSchema, type CompiledNode, type DurableApprovalRecord, type WorkflowRunSnapshot } from '../../shared/workflows'
import { DomainRpcError } from '../protocol/domainRegistry'
import { sha256Utf8 } from './hash'
import { workflowJsonSchemaValidator } from './schema/boundedJsonSchema'

/**
 * A step of a run that waits for a person, as the question card shows it. The run's checkpoint and approval keep the
 * request; this is read from them each time they change, so an answer from the CLI and one on the card can't disagree.
 */
export interface WorkflowStepAsk {
  requestId: string
  question: UserQuestion
  instanceKey: string
  /** The approval the step waits on; absent for a step that asks. */
  approvalId?: string
  /** What the answer to a step that asks must look like. */
  schema?: BoundedJsonSchema
}

const TEXT_CHARS = 300
const line = (text: string, limit = TEXT_CHARS): string => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat
}

/**
 * What a step is about to do, after "wants to": the approval's description, on the card and in the CLI. Never what it
 * types or sends, and of an address only the site.
 */
export function describeWorkflowStep(node: Pick<CompiledNode, 'type' | 'config'>, inputs: unknown): string {
  const of = (key: string): string => {
    const value = (isPlainObject(inputs) ? inputs[key] : undefined) ?? node.config[key]
    return typeof value === 'string' ? line(value) : ''
  }
  switch (node.type) {
    case 'browser-session': {
      const url = of('url')
      return url && URL.canParse(url) && new URL(url).host ? `open ${new URL(url).host} in the browser` : 'open the browser'
    }
    case 'browser-observe': return 'look at the page in the browser'
    case 'browser-action':
      switch (of('action')) {
        case 'type': return 'type into the page in the browser'
        case 'key': return `press ${of('key') || 'a key'} in the browser`
        case 'scroll': return 'scroll the page in the browser'
        default: return 'click in the page in the browser'
      }
    case 'script': return 'run a script'
    case 'tool': return `use the tool ${isPlainObject(node.config.tool) ? line(String(node.config.tool.id)) : ''}`.trim()
    case 'mcp-tool': return `use the tool ${of('toolName')} of ${of('serverId')}`
    case 'subworkflow': return 'run another workflow'
    case 'agent':
    case 'instruction': return 'start an agent'
    case 'write-artifact': return `save the file ${of('name')}`.trim()
    case 'render-report': return 'write a report'
    case 'approval': return `go on with: ${of('action') || of('proposal')}`
    default: return `run a ${getNodeCatalogEntry(node.type)?.label ?? node.type} step`
  }
}

/** The answers a step that asks offers as choices: its schema's list, or yes and no. Anything else is typed. */
function choicesOf(schema: BoundedJsonSchema | undefined): Array<string | number | boolean | null> {
  return schema?.enum ?? (schema?.type === 'boolean' ? [true, false] : [])
}

/** The steps of `snapshot`'s run that wait for a person now. A step of a workflow it runs is that run's own. */
export function workflowStepAsks(snapshot: WorkflowRunSnapshot, approval: (id: string) => DurableApprovalRecord | undefined): WorkflowStepAsk[] {
  const { state, runId } = snapshot.manifest
  const waiting = state.startsWith('waiting-')
  // While another of its steps runs, the run takes a decision but no answer.
  if (!waiting && state !== 'running') return []
  const name = line(snapshot.compiled.name, 100)
  return (snapshot.pendingWaits ?? []).flatMap((wait): WorkflowStepAsk[] => {
    if (wait.childRunId) return []
    if (wait.approvalId) {
      const record = approval(wait.approvalId)
      if (!record || record.consumedAt || record.revokedAt) return []
      return [{
        requestId: `wf_${record.approvalId}`,
        instanceKey: wait.instanceKey,
        approvalId: record.approvalId,
        question: {
          id: 'step',
          prompt: `Workflow “${name}” wants to ${record.description} (step ${wait.nodeId}).`,
          options: [{ id: 'allow', label: 'Allow' }, { id: 'refuse', label: 'Refuse' }],
          workflow: 'allow'
        }
      }]
    }
    if (!wait.pendingInput || !waiting) return []
    const { prompt, schema } = wait.pendingInput
    return [{
      requestId: `wf_${runId}_${sha256Utf8(wait.instanceKey).slice(0, 16)}`,
      instanceKey: wait.instanceKey,
      ...(schema ? { schema } : {}),
      question: {
        id: 'step',
        prompt: `Workflow “${name}” asks (step ${wait.nodeId}): ${prompt}`,
        options: choicesOf(schema).map((value, index) => ({ id: String(index), label: value === true ? 'Yes' : value === false ? 'No' : line(String(value)) })),
        workflow: 'ask'
      }
    }]
  })
}

/**
 * The value a step gets for what the person picked or typed: a choice's own value, the text, or the JSON it spells.
 * Throws, in words for the person, when it is not what the step needs.
 */
export function workflowStepAnswer(schema: BoundedJsonSchema | undefined, answer: string): unknown {
  const refuse = (message: string): never => { throw new DomainRpcError('invalid_input', message) }
  const choices = choicesOf(schema)
  if (choices.length) {
    const index = choices.findIndex((_, at) => String(at) === answer)
    return index < 0 ? refuse('Pick one of the choices') : choices[index]
  }
  if (!answer.trim()) refuse('Type an answer')
  if (!schema || workflowJsonSchemaValidator.validateData(schema, answer).ok) return answer
  let spelled: unknown
  try { spelled = JSON.parse(answer) } catch { /* Plain text: the reason below says what the step needs. */ }
  const read = workflowJsonSchemaValidator.validateData(schema, spelled ?? answer)
  // "Ajv2020: must be integer at $" says it to a developer.
  return read.ok ? spelled : refuse(`The answer ${read.diagnostics[0]?.message.replace(/^Ajv2020: /, '').replace(/ at \S*$/, '') ?? 'does not fit'}`)
}
