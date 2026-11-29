import type { LlmProviderOption } from '../../../shared/settings'
import type { PendingUserQuestions, UserQuestionAnswers } from '../../../shared/types'
import type { AgentDefinitionError, AgentDefinitionIssue } from '../../../shared/agents/errors'
import type {
  AgentDefinitionRecord,
  AgentDefinitionSummary,
  AgentExportBundle,
  AgentModelRef,
  AgentPublishedRevision,
  AgentRuntimeKind,
  CreateAgentDefinitionInput,
  SaveAgentDraftInput
} from '../../../shared/agents/types'

/** Host-enriched list row. Diagnostics are optional; the daemon remains authoritative. */
export interface AgentLibraryItem extends AgentDefinitionSummary {
  model?: AgentModelRef
  modelLabel?: string
  lastRunAt?: string
  issues?: AgentDefinitionIssue[]
  visual?: unknown
}

export interface AgentDefinitionListQuery {
  profileId: string
  archived?: boolean
}

export interface AgentTryRunRequest {
  profileId: string
  id: string
  expectedDraftHash?: string
  revision?: string
  prompt: string
  exampleId?: string
}

export interface AgentTryRunResult {
  ok: boolean
  status: 'completed' | 'failed' | 'blocked'
  summary: string
  trace: Array<{ at: string; message: string }>
  issues?: AgentDefinitionIssue[]
}

/** This window's running Try Runs of a definition, and the questions each waits on. */
export interface AgentTryRunPending {
  runs: Array<{ runId: string; threadId: string; threadTitle: string; questions: PendingUserQuestions[] }>
}

export interface AgentTryRunAnswerRequest {
  profileId: string
  id: string
  requestId: string
  answers?: UserQuestionAnswers
  dismiss?: boolean
}

export interface AgentValidateRequest {
  profileId: string
  id?: string
  expectedDraftHash?: string
  /** Only where the saved draft would run (`gateway.check()`); starts no integration. */
  runtimeOnly?: boolean
}

export interface AgentValidateResult {
  issues: AgentDefinitionIssue[]
}

/**
 * Typed MMS port. Root binds this to `agentDefinitions.*` protocol methods after
 * profile binding. Production UI never constructs a success-faking adapter.
 */
export interface AgentDefinitionsClient {
  list(query: AgentDefinitionListQuery): Promise<AgentLibraryItem[]>
  get(query: { profileId: string; id: string }): Promise<AgentDefinitionRecord>
  create(query: { profileId: string } & CreateAgentDefinitionInput): Promise<AgentDefinitionRecord>
  saveDraft(query: { profileId: string; id: string } & SaveAgentDraftInput): Promise<AgentDefinitionRecord>
  publish(query: {
    profileId: string
    id: string
    expectedDraftHash: string
  }): Promise<AgentPublishedRevision>
  archive(query: { profileId: string; id: string }): Promise<AgentDefinitionRecord>
  /** Undo of Archive: `enabled` as it was before. */
  unarchive?(query: { profileId: string; id: string; enabled?: boolean }): Promise<AgentDefinitionRecord>
  duplicate(query: { profileId: string; id: string }): Promise<AgentDefinitionRecord>
  importBundle(query: {
    profileId: string
    bundle: AgentExportBundle
    conflict?: 'fail' | 'rename'
  }): Promise<AgentDefinitionRecord>
  exportBundle(query: { profileId: string; id: string; revision?: string }): Promise<AgentExportBundle>
  validate(query: AgentValidateRequest): Promise<AgentValidateResult>
  tryRun(query: AgentTryRunRequest): Promise<AgentTryRunResult>
  /** The questions this window's running Try Runs of a definition wait on (absent: a client without it). */
  tryRunPending?(query: { profileId: string; id: string }): Promise<AgentTryRunPending>
  /** Answers or dismisses one of those questions. */
  tryRunAnswer?(query: AgentTryRunAnswerRequest): Promise<{ ok: boolean }>
}

export interface AgentEditorSkillOption {
  id: string
  name: string
  revision?: string
  available: boolean
}

export interface AgentEditorMcpToolOption {
  toolName: string
  available: boolean
}

export interface AgentEditorMcpServerOption {
  serverId: string
  name: string
  tools: AgentEditorMcpToolOption[]
}

export interface AgentEditorCatalogs {
  providers: LlmProviderOption[]
  skills: AgentEditorSkillOption[]
  mcpServers: AgentEditorMcpServerOption[]
  builtinTools: Array<{ id: string; label: string }>
  childDefinitions: Array<{ id: string; name: string }>
  browserWorkspaces: Array<{ id: string; name: string }>
}

export function isAgentDefinitionClientError(error: unknown): error is AgentDefinitionError {
  return Boolean(error && typeof error === 'object' && 'code' in error && 'message' in error)
}

export const AGENT_RUNTIME_LABELS: Record<AgentRuntimeKind, string> = {
  mousse: 'Mousse',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  'cursor-agents-cli': 'Cursor Agents CLI'
}

/**
 * The read-only chip of a definition saved for an older CLI kind ("Saved for Codex"); null for
 * Mousse's. Every kind runs on its model's provider; saving it again saves it for Mousse.
 */
export function savedForLabel(runtimeKind: AgentRuntimeKind): string | null {
  return runtimeKind === 'mousse' ? null : `Saved for ${AGENT_RUNTIME_LABELS[runtimeKind]}`
}
