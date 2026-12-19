import { useCallback, useSyncExternalStore } from 'react'
import { SUBAGENT_FORK_EXCERPT_MAX_CHARS, type SubagentForkRefusalCode, type SubagentForkRequest, type SubagentForkResult } from '../../shared/subagents'
import { findReviewModel, markReviewLimited, noteReviewStarted, reviewPickOf, type ReviewModel, type ReviewPick } from './modelReviewTargets'

/**
 * A thread composer's review target (issue #3456): the model and account the next message goes to as a read-only
 * forked review, instead of to the thread's own agent. Set by an `@model` pick, by Tab on an "ask <model> …" draft, or
 * by Review with… on a reply or selected text (which also anchors the review at that message, with the text as its
 * excerpt). Kept per thread until the review starts or the person removes it; never carried to another thread.
 */
export interface ComposerReviewTarget extends ReviewPick {
  /** The message the review's copy of the conversation ends after. */
  anchor?: { messageId: string; text: string }
  /** Text picked in a reply to review. */
  excerpt?: { text: string; messageId?: string }
  /** Why the last try did not start, with what can be done about it. */
  refusal?: ComposerReviewRefusal
  /** Set when the person chose to run it without read-only (a thread with no folder cannot hold it read-only). */
  readOnly?: false
  /** The id of a try whose answer never came: a retry sends it again, so it starts at most once. */
  pendingRequestId?: string
}

/** What the composer offers after a refused review. Nothing else is tried by itself. */
export type ComposerReviewRemedy = 'without_read_only' | 'switch_account' | null

export interface ComposerReviewRefusal {
  code: SubagentForkRefusalCode | 'not_sent'
  message: string
  remedy: ComposerReviewRemedy
}

/** The task a review gets when the person typed none. */
export const DEFAULT_REVIEW_PROMPT = 'Review this. Point out anything wrong, risky or missing.'

const targets = new Map<string, ComposerReviewTarget>()
const listeners = new Set<() => void>()

function changed(): void {
  for (const listener of listeners) listener()
}

export function composerReviewTargetFor(threadId: string | null | undefined): ComposerReviewTarget | undefined {
  return threadId ? targets.get(threadId) : undefined
}

/** Makes `target` the thread's review target; null removes it. */
export function setComposerReviewTarget(threadId: string, target: ComposerReviewTarget | null): void {
  if (!target) {
    if (!targets.delete(threadId)) return
  } else targets.set(threadId, target)
  changed()
}

/** Changes the thread's target, if it still has one. */
export function updateComposerReviewTarget(threadId: string, patch: (target: ComposerReviewTarget) => ComposerReviewTarget | null): void {
  const current = targets.get(threadId)
  if (current) setComposerReviewTarget(threadId, patch(current))
}

/** Picks a model and account for the thread, keeping the anchor and excerpt already chosen. */
export function pickComposerReviewTarget(threadId: string, pick: ReviewPick, anchor?: Pick<ComposerReviewTarget, 'anchor' | 'excerpt'>): void {
  const current = targets.get(threadId)
  const kept = anchor ?? { ...(current?.anchor ? { anchor: current.anchor } : {}), ...(current?.excerpt ? { excerpt: current.excerpt } : {}) }
  setComposerReviewTarget(threadId, { ...pick, ...kept })
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useComposerReviewTarget(threadId: string | null | undefined): ComposerReviewTarget | undefined {
  const read = useCallback(() => composerReviewTargetFor(threadId), [threadId])
  return useSyncExternalStore(subscribe, read, read)
}

/** For tests. */
export function resetComposerReviewTargetsForTest(): void {
  targets.clear()
  changed()
}

// ---------------------------------------------------------------------------------------------
// "ask <model> …"

/** `ask neon to …`, `have @opus …`, `ask neon:agy2 …`: the verb, the model word, and an optional "to". */
const ASK_DRAFT = /^\s*(ask|have)\s+@?([\p{L}\p{N}][\p{L}\p{N}._-]*(?::[\p{L}\p{N}._-]+)?)(?=\s|$)\s*(?:to\b\s*)?/iu

export interface AskDraft {
  pick: ReviewPick
  /** The draft without the "ask <model> to" opening: what the review is asked. */
  rest: string
}

/** A draft that opens by asking a model by name, or null. Only an exact model name counts (`findReviewModel`). */
export function parseAskDraft(text: string, models: readonly ReviewModel[]): AskDraft | null {
  if (!models.length) return null
  const match = ASK_DRAFT.exec(text)
  if (!match) return null
  const found = findReviewModel(models, match[2]!)
  if (!found) return null
  return { pick: reviewPickOf(found), rest: text.slice(match[0].length) }
}

/** `@neon:agy2` (or `@neon:`) just before the caret: a model on a named account, which a file `@` query never spans. */
const MODEL_ACCOUNT_MENTION = /(^|[\s(\[{"'])@([\p{L}\p{N}._-]+:[\p{L}\p{N}._-]*)$/u

/** The `@model:account` query ending at `caret`, as `findMentionQueryAtCaret` gives a file query, or null. */
export function findModelMentionAtCaret(text: string, caret: number): { index: number; query: string } | null {
  if (!Number.isInteger(caret) || caret < 0) return null
  const match = MODEL_ACCOUNT_MENTION.exec(text.slice(0, Math.min(caret, text.length)))
  if (!match) return null
  return { index: match.index + match[1]!.length, query: match[2]! }
}

// ---------------------------------------------------------------------------------------------
// Who may start one

/**
 * Whether a thread offers direct reviews: a local agent thread this person can send to, with a finished turn to fork
 * after. Not a new chat, an incognito chat (no persisted fork), a thread on another computer (forks run here only), a
 * bot's thread, or a thread only watched.
 */
export function reviewEligible(input: {
  threadId: string | null | undefined
  newChat: boolean
  remote: boolean
  watchOnly: boolean
  incognito?: boolean
  botOwned?: boolean
  hasFinishedTurn: boolean
}): boolean {
  return Boolean(input.threadId) && !input.newChat && !input.remote && !input.watchOnly && !input.incognito && !input.botOwned && input.hasFinishedTurn
}

// ---------------------------------------------------------------------------------------------
// Sending

function remedyFor(code: SubagentForkRefusalCode): ComposerReviewRemedy {
  if (code === 'read_only_needs_folder') return 'without_read_only'
  if (code === 'usage_limited' || code === 'instance_unavailable' || code === 'unknown_instance' || code === 'model_not_offered' || code === 'effort_not_offered') return 'switch_account'
  return null
}

const LIMIT_UNTIL = /until (\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/

export type ReviewSendOutcome =
  | { started: true; childThreadId: string }
  | { started: false; target: ComposerReviewTarget }

/**
 * Starts the review `target` names on `threadId`, exactly on its model and account. A refusal comes back on the target
 * with what can be done, and nothing else is tried: no other account, no other model, no turn of the thread. A try
 * whose answer never came keeps its request id, so sending again cannot start a second review.
 */
export async function sendComposerReview(input: {
  threadId: string
  prompt: string
  target: ComposerReviewTarget
  fork: (request: SubagentForkRequest) => Promise<SubagentForkResult>
  now?: () => number
  newRequestId?: () => string
}): Promise<ReviewSendOutcome> {
  const { target } = input
  const clientRequestId = target.pendingRequestId ?? (input.newRequestId ?? (() => crypto.randomUUID()))()
  const excerpt = target.excerpt?.text.trim()
  const request: SubagentForkRequest = {
    threadId: input.threadId,
    prompt: input.prompt.trim() || DEFAULT_REVIEW_PROMPT,
    instanceId: target.instanceId,
    model: target.model,
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.anchor ? { headEntryId: target.anchor.messageId } : {}),
    ...(excerpt ? { excerpt: { text: excerpt.slice(0, SUBAGENT_FORK_EXCERPT_MAX_CHARS), ...(target.excerpt?.messageId ? { messageId: target.excerpt.messageId } : {}) } } : {}),
    readOnly: target.readOnly ?? true,
    clientRequestId
  }
  let result: SubagentForkResult
  try {
    result = await input.fork(request)
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'The review did not answer.'
    return {
      started: false,
      target: { ...target, pendingRequestId: clientRequestId, refusal: { code: 'not_sent', message: `${message} Send again to retry.`, remedy: null } }
    }
  }
  if (result.started) {
    noteReviewStarted(target.instanceId, target.model, (input.now ?? Date.now)())
    return { started: true, childThreadId: result.childThreadId }
  }
  if (result.code === 'usage_limited') {
    const until = LIMIT_UNTIL.exec(result.message)?.[1]
    const at = until ? Date.parse(until) : NaN
    markReviewLimited(target.instanceId, target.model, Number.isFinite(at) ? at : (input.now ?? Date.now)() + 60 * 60_000, 'At its usage limit')
  }
  const { pendingRequestId: _sent, ...rest } = target
  return {
    started: false,
    target: {
      ...rest,
      refusal: {
        code: result.code,
        message: result.message,
        remedy: remedyFor(result.code)
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Review with… on selected text

/** Sent by the selected-text bar to the conversation's composer: review this text with this model. */
export const COMPOSER_REVIEW_EVENT = 'mousse:composer-review'

/** Marks a composer textarea that takes direct reviews, so the selected-text bar offers Review with…. */
export const REVIEW_COMPOSER_ATTRIBUTE = 'data-review'

export interface ComposerReviewDetail {
  target: HTMLTextAreaElement
  pick: ReviewPick
  excerpt: { text: string; messageId?: string }
}
