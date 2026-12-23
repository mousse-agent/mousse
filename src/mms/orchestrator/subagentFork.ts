import type { ChatMessage } from '../../shared/types'
import type { SubagentForkExcerpt } from '../../shared/subagents'
import type { RunStatus, TransferRecord } from '../run/types'
import { FORKABLE_RUN_STATUSES } from '../run/RunEngine'
import { isModelDeliveredMessage, latestModelHeadEntryId, sliceRecentExchanges } from './sliceRecentExchanges'

/**
 * Forked subagents (issue #3456): a subagent that starts with a bounded copy of its parent's conversation up to a
 * finished turn. One path serves a person's "Review with…" (`subagents.fork`) and an agent's `thread_create` with
 * `fork`; how the run database records them is in `run/delegation/forkedSubagent.ts`. Here: where a fork ends, and
 * what its first prompt and a takeaway add to a turn.
 */

/** The block a takeaway adds to its parent's next turn: whose words they are, then the words, and where a cut reply goes on. */
export function takeawayBlock(transfer: TransferRecord, title: string | undefined): { label: string; body: string } {
  const model = typeof transfer.payload.model === 'string' && transfer.payload.model ? ` (${transfer.payload.model})` : ''
  const rest = transfer.payload.cut === true ? `\n\n[Cut short. Read the whole reply with thread_read on thread ${transfer.sourceThreadId}.]` : ''
  return { label: `takeaways from subagent ${title ?? transfer.sourceThreadId}${model}`, body: `${String(transfer.payload.text ?? '')}${rest}` }
}

export interface ForkRunView {
  runId: string
  ordinal: number
  status: RunStatus
}

export type ForkPointRefusal = { ok: false; code: 'no_forkable_run' | 'run_not_found' | 'run_not_forkable' | 'entry_not_found' | 'entry_not_forkable'; message: string }

export type ForkPoint = { ok: true; sourceRunId: string; sourceRunOrdinal: number; headEntryId: string | null } | ForkPointRefusal

/**
 * Where a forked subagent's copy of the conversation ends: after a finished run of the parent, never inside the turn
 * that is running. `headEntryId` names a message (it must be one the model was given, in a finished run); else
 * `atRunOrdinal` names the run; else the latest finished run. A run's head is the one its attempt committed
 * (`committedHead`) while that message is still in the transcript, else the latest model message up to that run.
 */
export function resolveForkPoint(input: {
  runs: readonly ForkRunView[]
  messages: readonly ChatMessage[]
  committedHead?: (runId: string) => string | null | undefined
  headEntryId?: string
  atRunOrdinal?: number
}): ForkPoint {
  const byId = new Map(input.runs.map((run) => [run.runId, run]))
  if (input.headEntryId !== undefined) {
    const message = input.messages.find((entry) => entry.id === input.headEntryId)
    if (!message) return { ok: false, code: 'entry_not_found', message: 'That message is not in this thread any more.' }
    if (!isModelDeliveredMessage(message))
      return { ok: false, code: 'entry_not_forkable', message: 'That message was never part of the conversation the model saw, so a fork cannot end at it.' }
    const run = message.turnId ? byId.get(message.turnId) : undefined
    if (!run) return { ok: false, code: 'entry_not_forkable', message: 'That message has no finished turn to fork after.' }
    if (!FORKABLE_RUN_STATUSES.has(run.status))
      return { ok: false, code: 'run_not_forkable', message: 'That message belongs to a turn that is still running. Fork after it finishes, or pick an earlier message.' }
    return { ok: true, sourceRunId: run.runId, sourceRunOrdinal: run.ordinal, headEntryId: message.id }
  }
  let run: ForkRunView | undefined
  if (input.atRunOrdinal !== undefined) {
    run = input.runs.find((entry) => entry.ordinal === input.atRunOrdinal)
    if (!run) return { ok: false, code: 'run_not_found', message: `This thread has no turn ${input.atRunOrdinal}.` }
    if (!FORKABLE_RUN_STATUSES.has(run.status))
      return { ok: false, code: 'run_not_forkable', message: `Turn ${input.atRunOrdinal} is ${run.status}; a fork starts after a finished turn.` }
  } else {
    run = [...input.runs].sort((a, b) => b.ordinal - a.ordinal).find((entry) => FORKABLE_RUN_STATUSES.has(entry.status))
    if (!run) return { ok: false, code: 'no_forkable_run', message: 'This thread has no finished turn to fork after yet.' }
  }
  const through = messagesThroughRun(input.messages, byId, run.ordinal)
  // The head the run's attempt committed, while the model still has it: still in the transcript, a message the model
  // was given, and not wiped by a `/clear` since (a clear is a row of no run, so it never moves the run's head).
  const committed = input.committedHead?.(run.runId)
  const at = committed ? through.findIndex((message) => message.id === committed) : -1
  if (at >= 0 && isModelDeliveredMessage(through[at]!) && !through.slice(at + 1).some((message) => message.kind === 'context_cleared'))
    return { ok: true, sourceRunId: run.runId, sourceRunOrdinal: run.ordinal, headEntryId: committed! }
  return { ok: true, sourceRunId: run.runId, sourceRunOrdinal: run.ordinal, headEntryId: latestModelHeadEntryId(through) }
}

/** The transcript up to the end of run `ordinal`: messages of later runs are left out (one with no run stays). */
function messagesThroughRun(messages: readonly ChatMessage[], runs: ReadonlyMap<string, ForkRunView>, ordinal: number): ChatMessage[] {
  return messages.filter((message) => {
    const run = message.turnId ? runs.get(message.turnId) : undefined
    return !run || run.ordinal <= ordinal
  })
}

/** Characters an excerpt block costs besides its text: its tags and label. */
const EXCERPT_OVERHEAD = 64

/**
 * The first prompt's copy of the parent's conversation for a forked subagent: the model-delivered messages through
 * `headEntryId` (none when it is null), from the latest `/clear` on, cut to whole exchanges within `budgetChars` less
 * what the excerpt needs, then the excerpt. The copy is the history: the child's own `priorHistory` stays empty.
 */
export function buildSubagentForkPrompt(input: {
  messages: readonly ChatMessage[]
  headEntryId: string | null
  excerpt?: SubagentForkExcerpt
  budgetChars: number
  sourceLabel: string
}): { promptBlock: string; includedEntryIds: string[]; omittedCount: number } {
  const excerpt = input.excerpt?.text.trim() ?? ''
  const head = input.headEntryId === null ? -1 : input.messages.findIndex((message) => message.id === input.headEntryId)
  const through = head >= 0 ? input.messages.slice(0, head + 1) : []
  const historyBudget = Math.max(0, input.budgetChars - (excerpt ? excerpt.length + EXCERPT_OVERHEAD : 0))
  const history = sliceRecentExchanges({ messages: through, budgetChars: historyBudget })
  const body = history.promptBlock.replace(/^<recent_conversation>\n/, '').replace(/\n<\/recent_conversation>$/, '')
  const transfers = [
    ...(body ? [{ label: `fork of ${input.sourceLabel}`, body }] : []),
    ...(excerpt ? [{ label: 'excerpt to review', body: excerpt }] : [])
  ]
  const promptBlock = transfers.length ? sliceRecentExchanges({ messages: [], budgetChars: input.budgetChars, transfers }).promptBlock : ''
  return { promptBlock, includedEntryIds: history.includedEntryIds, omittedCount: history.omittedCount }
}
