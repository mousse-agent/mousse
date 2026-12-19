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
  /**
   * Set when the person chose to run it without read-only (a thread with no folder, or an agent this computer cannot
   * hold read-only): it stays chosen when another model, account or level is picked.
   */
  readOnly?: false
  /**
   * The id of a try whose answer never came, with what that try asked (`reviewRequestSignature`): a retry of the same
   * request sends the id again, so it starts at most once; a changed one gets a new id, so the service never answers it
   * with the earlier request's result.
   */
  pendingRequestId?: string
  pendingSignature?: string
}

/** What the composer offers after a refused review. Nothing else is tried by itself. */
export type ComposerReviewRemedy = 'without_read_only' | null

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

/** What a target runs on: its model, account and level, without what it reviews or how its last try went. */
export function targetPick(target: ComposerReviewTarget): ReviewPick {
  return {
    instanceId: target.instanceId,
    model: target.model,
    modelLabel: target.modelLabel,
    ...(target.accountLabel ? { accountLabel: target.accountLabel } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.isolated ? { isolated: true as const } : {})
  }
}

/** Picks a model and account for the thread, keeping the anchor and excerpt already chosen. */
export function pickComposerReviewTarget(threadId: string, pick: ReviewPick, anchor?: Pick<ComposerReviewTarget, 'anchor' | 'excerpt'>): void {
  const current = targets.get(threadId)
  const kept = anchor ?? { ...(current?.anchor ? { anchor: current.anchor } : {}), ...(current?.excerpt ? { excerpt: current.excerpt } : {}) }
  setComposerReviewTarget(threadId, { ...pick, ...kept, ...(current?.readOnly === false ? { readOnly: false as const } : {}) })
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

/** `ask neon …`, `have @opus …`, `ask neon:agy2 …`, `ask opus:xhigh …`: the verb and the model word. */
const ASK_DRAFT = /^\s*(ask|have)\s+@?([\p{L}\p{N}][\p{L}\p{N}._-]*(?::[\p{L}\p{N}._-]+){0,2})(?=\s|$)/iu
/** A reasoning level written after the model (`ask opus xhigh to …`). */
const ASK_EFFORT = /^\s+([\p{L}]+)(?=\s|$)/u
/** The "to" that opens what the model is asked. */
const ASK_TO = /^\s*(?:to\b\s*)?/i

export interface AskDraft {
  pick: ReviewPick
  /** The model word as typed, lowercase (`neon`, `neon:agy2`): what an account picked from the hint is kept for. */
  word: string
  /** A reasoning level the draft names (`ask opus xhigh …`, `ask opus:xhigh …`), one the model offers. */
  effort?: string
  /** The draft without the "ask <model> to" opening: what the review is asked. */
  rest: string
}

/**
 * A draft that opens by asking a model by name, or null. Only an exact model name counts (`findReviewModel`), and only
 * on a ready account: Tab never offers a review that would be refused on send. A level the model offers may follow its
 * name (`ask opus xhigh to …`); any other word there is what it is asked.
 */
export function parseAskDraft(text: string, models: readonly ReviewModel[]): AskDraft | null {
  if (!models.length) return null
  const match = ASK_DRAFT.exec(text)
  if (!match) return null
  const found = findReviewModel(models, match[2]!)
  const account = found ? found.account ?? found.model.defaultAccount : null
  if (!found || account!.status !== 'ready') return null
  let rest = text.slice(match[0].length)
  let effort = found.effort
  const written = effort ? null : ASK_EFFORT.exec(rest)
  if (written && account!.efforts.includes(written[1]!.toLowerCase())) {
    effort = written[1]!.toLowerCase()
    rest = rest.slice(written[0].length)
  }
  rest = rest.slice(ASK_TO.exec(rest)![0].length)
  return {
    pick: reviewPickOf({ ...found, ...(effort ? { effort } : {}) }),
    word: match[2]!.toLowerCase(),
    ...(effort ? { effort } : {}),
    rest
  }
}

/**
 * `@neon:agy2`, `@opus:xhigh` or `@neon:agy2:high` (or `@neon:`) just before the caret: a model on a named account or at
 * a named level, which a file `@` query never spans.
 */
const MODEL_ACCOUNT_MENTION = /(^|[\s(\[{"'])@([\p{L}\p{N}._-]+:[\p{L}\p{N}._-]*(?::[\p{L}\p{N}._-]*)?)$/u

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

/**
 * Whether the conversation holds a finished reply to fork after. While a turn runs its prompt and reply are not
 * finished: the newest prompt is the running turn's when it has no turn yet (on its way) or carries that turn's id, or
 * when the running turn's id is not known yet. A turn that started without a prompt row (a wake, a queued message whose
 * row has not landed) leaves the newest prompt and the replies before it counted.
 */
export function hasFinishedReply(
  messages: ReadonlyArray<{ role: string; turnId?: string | null }>,
  running: { busy: boolean; turnId?: string | null }
): boolean {
  const runningId = running.busy ? running.turnId ?? null : null
  let end = messages.length
  if (running.busy) {
    let lastUser = messages.length - 1
    while (lastUser >= 0 && messages[lastUser]!.role !== 'user') lastUser -= 1
    const prompt = messages[lastUser]
    if (prompt && (!prompt.turnId || !runningId || prompt.turnId === runningId)) end = lastUser
  }
  for (let index = end - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role === 'assistant' && !(runningId && message.turnId === runningId)) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------
// Sending

/** A refusal's remedy beyond switching account from the chip, which every refusal allows. */
function remedyFor(code: SubagentForkRefusalCode): ComposerReviewRemedy {
  return code === 'read_only_needs_folder' || code === 'shared_unsupported_for_provider' ? 'without_read_only' : null
}

/** What a request asks, without its id: two tries with the same signature are the same request. */
export function reviewRequestSignature(request: Omit<SubagentForkRequest, 'clientRequestId'>): string {
  return JSON.stringify([request.threadId, request.prompt, request.instanceId, request.model, request.effort ?? null, request.headEntryId ?? null, request.excerpt ?? null, request.readOnly ?? null])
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
  const excerpt = target.excerpt?.text.trim()
  const asked: Omit<SubagentForkRequest, 'clientRequestId'> = {
    threadId: input.threadId,
    prompt: input.prompt.trim() || DEFAULT_REVIEW_PROMPT,
    instanceId: target.instanceId,
    model: target.model,
    ...(target.effort ? { effort: target.effort } : {}),
    ...(target.anchor ? { headEntryId: target.anchor.messageId } : {}),
    ...(excerpt ? { excerpt: { text: excerpt.slice(0, SUBAGENT_FORK_EXCERPT_MAX_CHARS), ...(target.excerpt?.messageId ? { messageId: target.excerpt.messageId } : {}) } } : {}),
    // An agent that cannot be held read-only reviews in a workspace of its own (`ReviewPick.isolated`).
    readOnly: target.readOnly !== false && !target.isolated
  }
  const signature = reviewRequestSignature(asked)
  const clientRequestId = target.pendingRequestId && target.pendingSignature === signature
    ? target.pendingRequestId
    : (input.newRequestId ?? (() => crypto.randomUUID()))()
  const request: SubagentForkRequest = { ...asked, clientRequestId }
  let result: SubagentForkResult
  try {
    result = await input.fork(request)
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : 'The review did not answer.'
    return {
      started: false,
      target: { ...target, pendingRequestId: clientRequestId, pendingSignature: signature, refusal: { code: 'not_sent', message: `${message} Send again to retry.`, remedy: null } }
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
  const { pendingRequestId: _sent, pendingSignature: _signed, ...rest } = target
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
