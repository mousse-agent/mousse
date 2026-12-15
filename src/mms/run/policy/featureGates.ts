import type { RunCapabilities as ProviderCapabilities } from '../../../shared/harness/types'

/**
 * Capability readers for later phases (docs/run-engine/SPEC.md §13.2). Each gate reads one flag
 * so callers never branch on a provider.
 */

/** Phase 6 Undo: the provider can roll its own session back to a turn. */
export function canUndoNatively(caps: ProviderCapabilities): boolean {
  return caps.rollback === 'native'
}

/** `native`: the provider forks its session; `portable`: a new session replays the transcript. */
export type ForkStrategy = 'native' | 'portable'

export function forkStrategy(caps: ProviderCapabilities): ForkStrategy {
  return caps.fork === 'native' ? 'native' : 'portable'
}

/**
 * How Undo and code revert restore files (SPEC §16.3). Both restore automatically, and only in a
 * worktree the thread owns. Strong containment (Mousse ran every tool) restores everything the turn
 * did; weak containment restores the worktree's files, which snapshots record whoever wrote them, but
 * not what the agent's own tools did outside it (`workspace_only`). `review_diff` is for capabilities
 * Mousse does not know: the diff is reviewed first.
 */
export type RestoreMode = 'auto' | 'workspace_only' | 'review_diff'

export function restoreMode(caps: ProviderCapabilities): RestoreMode {
  return caps.containment === 'strong' ? 'auto' : 'workspace_only'
}

/**
 * Phase 6 handoff between providers. `native_history`: prior turns go in as the provider's own
 * message history; `prompt_preamble`: they are serialised into the first prompt.
 */
export type HandoffDelivery = 'native_history' | 'prompt_preamble'

export function handoffDelivery(caps: ProviderCapabilities): HandoffDelivery {
  return caps.historyInjection === 'native' ? 'native_history' : 'prompt_preamble'
}

/** Phase 5: the Mousse MCP server can be attached to the provider's runtime. */
export function mcpAttachable(caps: ProviderCapabilities): boolean {
  return caps.mcp
}

/** A delegation the target cannot honour; `delegate_task` returns it instead of starting a child. */
export interface SubagentRefusal {
  /**
   * `shared_unsupported_for_provider`: the target cannot run a read-only child (leave `readOnly` out).
   * `read_only_caller_requires_shared`: the caller is itself read-only, so its children must be too.
   */
  code: 'shared_unsupported_for_provider' | 'read_only_caller_requires_shared' | 'incognito_agent_unsupported'
  message: string
}

/**
 * What a child starts with instead of a refusal: it runs, with part of the user's setup switched off for it, and the
 * caller is told (`delegate_task`'s result says it).
 */
export interface ChildPreflightNotice {
  notice: string
}

/** `ProviderAdapter.childPreflight`'s answer: why the child can't start, what it starts without, or nothing. */
export type ChildPreflight = SubagentRefusal | ChildPreflightNotice | null

/** Whether a preflight answer refuses the child. */
export function isSubagentRefusal(answer: ChildPreflight): answer is SubagentRefusal {
  return answer !== null && 'code' in answer
}

/** What `ProviderAdapter.childPreflight` is asked about: whether the child is read-only, and the parent's workspace path. */
export interface ChildPreflightContext {
  readOnly: boolean
  cwd: string | null
}

/**
 * A provider that cannot hold a child to read-only (its child policy is not enforced) is refused as the target of a
 * read-only child (`delegate_task` `readOnly`). `label` names the provider for the message.
 */
export function subagentTargetRefusal(caps: ProviderCapabilities, label: string, readOnly: boolean): SubagentRefusal | null {
  if (caps.childPolicy === 'enforced' || !readOnly) return null
  return {
    code: 'shared_unsupported_for_provider',
    message: `${label} cannot run a read-only subagent: Mousse cannot keep it read-only. Leave readOnly out, or choose another provider or model for this task.`
  }
}
