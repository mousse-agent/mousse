import type { ClaudeAskSources } from './accountSubject'

/**
 * What Claude Code says about a call it asks about. Only `matchedAskRule`, `decisionReason` and `blockedPath` are in the
 * SDK's types; the others are sent all the same and may change or go, so each is read as if it could be anything.
 */
export interface ClaudeAskFacts {
  /** The rule behind the ask, when it covers a whole tool or a content check it was found next to. */
  matchedAskRule?: unknown
  /** Why Claude Code asks, in words. Left out while the user's settings block reads outside the working folder. */
  decisionReason?: unknown
  /** What kind of thing asks: `rule`, `hook`, `safetyCheck`, `subcommandResults`. */
  decisionReasonType?: unknown
  /** The exact reason, for the few Claude Code names (`wide_removal`, and those in `ASKED_FOR_CODES`). */
  decisionReasonCode?: unknown
  /** A path the call may not touch without a yes. */
  blockedPath?: unknown
  /** An MCP tool that declares it needs a person. */
  requiresUserInteraction?: unknown
  /** The organization's policy asks, and nothing the user sets can answer for it. */
  serverPolicyAskOnly?: unknown
}

/**
 * Why a call asks under Full access: the user's own `rule` or `hook`, a `setting` of theirs or of their organization's,
 * `maybe` when their settings hold something that could be it and Claude Code does not say, and `unknown` when Mousse
 * does not know the reason Claude Code gives (or it gives none).
 */
export type FullAccessAsker = 'rule' | 'hook' | 'setting' | 'maybe' | 'unknown'

/** The codes of an ask the user or their organization chose: blocked reads, paused memory, a tool limited to asking. */
const ASKED_FOR_CODES: ReadonlySet<unknown> = new Set(['outside_reads_blocked', 'memory_paused', 'org_ask_ceiling'])

/**
 * Whether the ask is Claude Code's own check on a removal it finds too wide, or cannot follow: the one check of its own
 * that still asks while it bypasses permissions. It has the code `wide_removal`, or no code when the target is a loop
 * variable, a command's output or a `*` after a `cd`; those are known by their words alone, and any other words ask.
 */
function ownRemovalCheck({ decisionReason: reason, decisionReasonCode: code, blockedPath }: ClaudeAskFacts): boolean {
  if (typeof reason !== 'string' || !reason || blockedPath) return false
  return code === 'wide_removal' || (code === undefined && /^Dangerous rm(dir)? operation\b/.test(reason))
}

/**
 * Who, if anyone, is behind a call Claude Code asks about although it bypasses permissions. Undefined when it is
 * Claude Code's own check on a removal, or an MCP tool's wish: Full access runs such a call without asking. Everything
 * else asks, also what Mousse does not know.
 *
 * The shapes are those Claude Code 2.1.351 and 2.1.354 send (`tests/claudeFullAccessAsk.test.ts` lists them). Some hide
 * the user's part, and `sources` (what the user's settings hold, read only then) decides them:
 * - its own check hides a hook that asked as well and a blocked read in the same command;
 * - a long command in which its own check found something can read the same whether or not a rule matched as well;
 * - an MCP tool that needs a person reads the same whether or not a hook asked as well. A rule would be named.
 */
export function fullAccessAsker(facts: ClaudeAskFacts, sources: () => ClaudeAskSources): FullAccessAsker | undefined {
  const { decisionReasonType: type, decisionReasonCode: code } = facts
  if (facts.matchedAskRule !== undefined && facts.matchedAskRule !== null) return 'rule'
  if (ASKED_FOR_CODES.has(code) || facts.serverPolicyAskOnly === true) return 'setting'
  switch (type) {
    case 'rule': return 'rule'
    case 'hook': return 'hook'
    case 'safetyCheck':
    case 'subcommandResults': {
      const held = sources()
      if (held.blockedReads) return 'maybe'
      if (ownRemovalCheck(facts)) return held.hooks || (type === 'subcommandResults' && held.rules) ? 'maybe' : undefined
      // Without a reason no check of its own found anything in the parts of the command, so only rules can have asked.
      return type === 'subcommandResults' && code === undefined && !facts.decisionReason ? 'rule' : 'unknown'
    }
    case undefined:
      if (code === undefined && facts.requiresUserInteraction === true) return sources().hooks ? 'maybe' : undefined
      return 'unknown'
    default: return 'unknown'
  }
}

/** What the approval card says when a call asks under Full access. */
export function describeFullAccessAsker(asker: FullAccessAsker): string {
  switch (asker) {
    case 'rule': return 'One of your own Claude Code rules asks about this, so it asks in Full access too.'
    case 'hook': return 'One of your own Claude Code hooks asks about this, so it asks in Full access too.'
    case 'setting': return 'One of your Claude Code settings, or your organization\'s, asks about this, so it asks in Full access too.'
    case 'maybe':
    case 'unknown': return 'Claude Code asks about this and does not say whether one of your own rules, hooks or settings is why, so it asks in Full access too.'
  }
}

/** What the card says when Claude Code does not bypass permissions in a turn that asked for Full access. */
export const FULL_ACCESS_REFUSED = 'Claude Code does not allow Full access here: one of its settings, or your organization, turns it off. So it asks.'

/**
 * The permission mode Claude Code says it runs in: in the first message of every turn (`system/init`), and in a
 * `system/status` when the mode changes. Undefined for any other message, and from a Claude Code that does not say.
 */
export function claudeReportedMode(message: { type: string }): string | undefined {
  const mode = message.type === 'system' ? (message as { permissionMode?: unknown }).permissionMode : undefined
  return typeof mode === 'string' && mode ? mode : undefined
}
