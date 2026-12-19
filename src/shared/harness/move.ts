import type { HarnessDriverKind } from './types'

/**
 * Model APIs that now run as an agent (agent CLIs plan §5): a connected `pi:<provider>` entry offers
 * "Move…" to the agent kind named here. The table is data: each agent PR adds its own row
 * (`cursor: 'cursor'`) with its copy, and nothing else branches on it.
 */
export const FOLDED_INTO_AGENT: Readonly<Record<string, HarnessDriverKind>> = Object.freeze({
  // Claude runs through Claude Code only: an Anthropic API key moves to Claude Code on that key.
  anthropic: 'claude'
})

/** The agent a model API's provider id moves to, when it has one. */
export function foldedInto(providerId: string | undefined): HarnessDriverKind | undefined {
  return providerId && Object.prototype.hasOwnProperty.call(FOLDED_INTO_AGENT, providerId) ? FOLDED_INTO_AGENT[providerId] : undefined
}

/**
 * The kind of agent entry a model API moves to, when not every entry of the agent may take it. A
 * move goes only to an entry whose config has `loginMethod`, and creates one with this slug, name
 * and config when there is none (PR 2 §6: `pi:anthropic` → `claude:api`, Claude Code on an API key
 * in a home of its own, never the user's own Claude Code). `copyKey` is the dialog's starting choice.
 */
export interface FoldedTarget {
  slug: string
  displayName: string
  loginMethod: string
  copyKey: boolean
}

export const FOLDED_TARGETS: Readonly<Record<string, FoldedTarget>> = Object.freeze({
  anthropic: Object.freeze({ slug: 'api', displayName: 'Claude Code (API key)', loginMethod: 'api_key', copyKey: true })
})

/** The kind of entry a model API's provider id moves to, when it is narrower than the agent. */
export function foldedTarget(providerId: string | undefined): FoldedTarget | undefined {
  return providerId && Object.prototype.hasOwnProperty.call(FOLDED_TARGETS, providerId) ? FOLDED_TARGETS[providerId] : undefined
}

/** Whether an entry of the agent, with its stored config, may take a move of `providerId`. */
export function acceptsMove(providerId: string | undefined, config: { loginMethod?: unknown } | undefined): boolean {
  const target = foldedTarget(providerId)
  return !target || config?.loginMethod === target.loginMethod
}

/** What a move changed, for the dialog to list. */
export interface MoveResult {
  from: string
  to: string
  /** Defaults that named the old entry and now name the new one ("Default model", "Project Foo"). */
  rewritten: string[]
}
