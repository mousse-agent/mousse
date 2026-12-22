import type { ClaudeAskSources } from './accountSubject'

/**
 * What Claude Code says about a call it asks about. Only `matchedAskRule` and `decisionReason` are in the SDK's types;
 * the others are sent all the same and may change or go, so each is read as if it could be anything.
 */
export interface ClaudeAskFacts {
  /** The rule behind the ask, when it covers a whole tool or a content check it was found next to. */
  matchedAskRule?: unknown
  /** Why Claude Code asks, in words. */
  decisionReason?: unknown
  /** What kind of thing asks: `rule`, `hook`, `safetyCheck`, `subcommandResults`. */
  decisionReasonType?: unknown
  /** An MCP tool that declares it needs a person. */
  requiresUserInteraction?: unknown
}

/**
 * Whose wish it is that a call asks under Full access: the user's own rule or hook, or `maybe`, when Claude Code
 * does not say and the user's settings hold one that could be it.
 */
export type FullAccessAsker = 'rule' | 'hook' | 'maybe'

/**
 * Who, if anyone, is behind a call Claude Code asks about although it bypasses permissions. Undefined when it is
 * Claude Code's own check (or an MCP tool's wish): Full access runs such a call without asking.
 *
 * The shapes are those Claude Code 2.1.351 and 2.1.354 send (`tests/claudeFullAccessAsk.test.ts` lists them). Two hide
 * the user's part, and `sources` (what the user's settings hold, read only then) decides them:
 * - a long command in which its own check found something reads the same whether or not a rule matched as well;
 * - an MCP tool that needs a person reads the same whether or not a hook asked as well. A rule would be named.
 * One cannot be told at all: a hook that asks about a call Claude Code's own check asks about too is not mentioned.
 */
export function fullAccessAsker(facts: ClaudeAskFacts, sources: () => ClaudeAskSources): FullAccessAsker | undefined {
  if (facts.matchedAskRule !== undefined && facts.matchedAskRule !== null) return 'rule'
  switch (facts.decisionReasonType) {
    case 'rule': return 'rule'
    case 'hook': return 'hook'
    case 'safetyCheck': return undefined
    case 'subcommandResults':
      // Without a reason no check of its own found anything, so only rules can have asked.
      if (!facts.decisionReason) return 'rule'
      return sources().rules ? 'maybe' : undefined
    default: {
      const held = sources()
      if (held.hooks) return 'maybe'
      return held.rules && facts.requiresUserInteraction !== true ? 'maybe' : undefined
    }
  }
}

/** What the approval card says when a call asks under Full access. */
export function describeFullAccessAsker(asker: FullAccessAsker): string {
  switch (asker) {
    case 'rule': return 'One of your own Claude Code rules asks about this, so it asks in Full access too.'
    case 'hook': return 'One of your own Claude Code hooks asks about this, so it asks in Full access too.'
    case 'maybe': return 'Claude Code asks about this and does not say whether one of your own rules or hooks is why, so it asks in Full access too.'
  }
}
