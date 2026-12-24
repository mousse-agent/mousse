/**
 * Daemon-owned pending user questions (not Electron-local).
 * Requests are keyed by requestId and scoped to threadId for snapshot/resubscribe.
 *
 * Two kinds live here, side by side. A plain question (`question_ask`, a plan question, a quick action)
 * is process memory only: it dies with the daemon. A provider's, the Pi agent's or a Mousse tool's
 * approval request (an `ApprovalTag`) is saved in the Run Engine database once the profile binds
 * `ThreadApprovals`: it survives a reconnect and a daemon restart, and any client can answer it
 * (SPEC §17). Without a store, an approval behaves as a plain question.
 *
 * Neither kind expires by default, whoever started the turn (docs/plans/tool-api.md §2.11, #1449): a
 * request waits for the person until it is answered or dismissed, or its run ends (the caller's
 * `signal`, or the runtime's own dismissal when it stops). Only a deadline the caller passes
 * (`timeoutMs`) ends it unanswered.
 *
 * A third kind is a question an agent asked without waiting (`question_ask` with `wait: false`, `open`): saved in the Run
 * Engine database once the profile binds `OpenQuestions`. Nothing waits on it: its answer reaches the agent through the
 * thread's inbox. It is shown and answered like any question, but it never makes the thread wait for the user, so the
 * `listPendingForThread` family leaves it out and a new message does not close it. The one kind of it a thread does wait on
 * is a step only a person can do in its browser (`UserQuestion.browser`, `browserAsk`), which no agent may answer.
 * A workflow's step that waits for a person shows the same way, and its run keeps it (`HeldAsk`).
 */

import { EventEmitter } from 'events'
import { redactSecrets } from '../../shared/errors'
import type { RunPolicy, TurnOrigin } from '../../shared/harness/types'
import { ALWAYS_OPTION_ID, ALWAYS_OPTION_LABEL } from '../../shared/permissionKeys'
import { permissionModeAllows, type PermissionAction, type PermissionMode } from '../../shared/permissionMode'
import type { PendingApprovalInfo, PendingUserQuestions, UserQuestionAnswers, UserQuestionAttachments } from '../../shared/types'
import {
  canAnswerApproval,
  type Answerer,
  type ApprovalRefusal
} from '../run/approvalRights'
import { approvalFingerprint } from '../run/approvalFingerprint'
import type { OpenQuestionCloseReason, OpenQuestionRecord, OpenQuestions } from '../run/OpenQuestions'
import { describeQuestionAnswers } from './questionAnswers'
import type { OwnerRelaySource } from '../../shared/ownerRelay'
import { MAX_RELAY_CARD_QUESTIONS } from '../../shared/bots/personal/questions'
import {
  answersFor,
  type AnsweredBy,
  type ApprovalCancelReason,
  type ApprovalQuestion,
  type ApprovalRecord,
  type ApprovalRule,
  type ContinuationDue,
  type ThreadApprovals
} from '../run/ThreadApprovals'

/** The most characters of an approval prompt that are saved. */
const SAVED_PROMPT_CHARS = 4500

/** Option ids/labels treated as the default rejection when preempted by a new chat message. */
const DEFAULT_REJECT_OPTION = /reject|decline|cancel|dismiss|skip|\bno\b/i

/** What an approval option means, whatever id the provider gave it. */
export interface ApprovalOptionMeaning {
  id: string
  decision: 'allow' | 'reject'
  scope?: 'once' | 'always'
}

/**
 * Marks a question as a provider's approval request (a tool, a command, a file change) rather than
 * a question for the user. An approval is settled only when `canAnswerApproval` allows the answerer,
 * and the chosen option id is mapped to its declared decision here, so provider-facing ids (`allow`,
 * `permission`, `write`, an ACP option id) never reach policy logic.
 */
export interface ApprovalTag {
  action: PermissionAction
  permissionKey: string
  options: ApprovalOptionMeaning[]
  /**
   * The call as the provider made it. It becomes the request's fingerprint, which is what lets an
   * approval given after a restart authorize the same action once (SPEC §17.5). Without it, or with an
   * input that has no stable shape, the request has no fingerprint and no grant.
   */
  tool?: { name: string; input: unknown; cwd?: string }
  /** Why the provider asks, when that is not obvious (Claude Code's own safety check, one of the user's own ask rules). */
  reason?: string
  /**
   * The native helper whose action this is (docs/plans/tool-api.md §2.7): the request is the hosting run's own, and is
   * shown on the helper's mirror thread as well. No standing rule answers it: individual approvals do not pass to a helper.
   */
  helper?: { agentId: string }
}

/** What the profile knows about the run that is asking, found by the thread it runs on. */
export interface ApprovalContext {
  runId: string | null
  instanceId: string
  provider: string
  origin: TurnOrigin
  /**
   * The permission mode the run asks under (its binding's effective mode): what a standing rule is granted
   * under. Absent when the binding records none: the rule then cannot say what it was granted under, so none is
   * offered or made.
   */
  permissionMode?: PermissionMode
  /**
   * The mode a rule is checked against: the run's mode, or the thread's own when that is stricter now (a change
   * applies to the next turn, but a rule pauses at once). Defaults to the run's mode, else the strictest.
   */
  currentMode?: PermissionMode
  /** The run's approvals policy: a standing rule only answers where the run asks (`ask`). */
  approvals: RunPolicy['approvals']
  /** A person started the turn (`startedByPerson`): the only kind of turn a standing rule may answer or be offered in. */
  startedByPerson: boolean
}

export type SettleResult =
  | { ok: true; decision?: 'allow' | 'reject' }
  | {
      ok: false
      reason: 'unknown' | 'answerer_required' | 'already_answered' | 'cancelled' | ApprovalRefusal
      /** `already_answered`: who answered first and what they decided. */
      answeredBy?: AnsweredBy
      decision?: 'allow' | 'reject'
      cancelReason?: string
    }

/**
 * A request something else keeps, shown and answered here beside the open questions: a workflow run's step that waits for
 * a person (`UserQuestion.workflow`). Nothing of it is saved, so it can't disagree with the run.
 */
export interface HeldAsk {
  requestId: string
  threadId: string
  questions: PendingUserQuestions['questions']
  /** Hands the keeper a person's answer, or `null` for a dismissal. Throws, in words for the person, when the answer does not fit. */
  settle(answers: UserQuestionAnswers | null): SettleResult
}

/** A request in any status (the Bridge's ownership check, the answer's loser). */
export interface RequestView {
  requestId: string
  threadId: string
  questions: PendingUserQuestions['questions']
  status: 'pending' | 'answered' | 'cancelled'
  approval?: PendingApprovalInfo
  decision?: 'allow' | 'reject'
  answeredBy?: AnsweredBy
  cancelReason?: string
}

interface PendingRequest {
  threadId: string
  questions: PendingUserQuestions['questions']
  approval?: ApprovalTag
  /** Saved in the Run Engine database: its row, not this entry, says whether it is still pending. */
  durable: boolean
  resolve: (answers: UserQuestionAnswers) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  /** Told the images sent with the answer, before the answers resolve (`requestAnswers`' `onAttachments`). */
  onAttachments?: (attachments: UserQuestionAttachments) => void
  /**
   * Told where a relayed answer came from, before the answers resolve (`requestAnswers`' `onOwnerRelay`). Only a request
   * that has it takes an owner's relayed answer (`settleOwnerRelay`): its asker can tell the agent whose words they are.
   */
  onOwnerRelay?: (sources: Record<string, OwnerRelaySource>) => void
}

/** An owner's answer a bot relays to one question of a request (`settleOwnerRelay`): their saved words, or the option they tapped. */
export type OwnerRelayAnswer =
  | { questionId: string; kind: 'typed'; text: string }
  | { questionId: string; kind: 'option'; optionId: string }

/**
 * Why a relayed answer was not settled: the request is gone, takes no relay, or the answers don't name each of its
 * questions once, or name an option it does not offer.
 */
export type OwnerRelayRefusal = 'unknown' | 'not_relayable' | 'unknown_question' | 'unknown_option'

/** A saved request that was settled while its provider callback still waits for the answer. */
interface SettledWaiter {
  resolve: (answers: UserQuestionAnswers) => void
  reject: (error: Error) => void
}

/** The hooks the profile binds to the saved-approval store (`setApprovalStore`). */
export interface ApprovalBinding {
  store: ThreadApprovals
  /** The run that is asking on a thread, found at request time. */
  context(threadId: string): ApprovalContext | null
  /** Every request of a dead run is answered: the continue turn that carries the answers is due. */
  continuationDue(due: ContinuationDue, answeredBy: Answerer): void
  /** A standing rule answered a request without asking: the thread says so. */
  ruleApplied?(threadId: string, rule: ApprovalRule): void
}

/**
 * The requests as a linked device sees them: without "Always for this thread". A linked device cannot list or
 * revoke rules, so it does not make them (`canAnswerApproval` refuses it too).
 */
export function withoutStandingRules<T extends { questions: PendingUserQuestions['questions'] }>(pending: T): T {
  if (!pending.questions.some((question) => question.options?.some((option) => option.scope === 'always'))) return pending
  return {
    ...pending,
    questions: pending.questions.map((question) => ({ ...question, options: question.options?.filter((option) => option.scope !== 'always') ?? [] }))
  }
}

/** How long after a failed look a request that ran out of time is closed again. */
const EXPIRE_RETRY_MS = 60_000

function cancelMessage(reason: string): string {
  return reason === 'timed_out' ? 'User did not answer in time.' : `The approval request was closed (${reason}).`
}

/**
 * Pending plain questions are **process-memory only**: a daemon restart drops them and their waiters
 * die with the process. Saved approval requests stay in the database; after a restart they are
 * answered by starting a continue turn, never by claiming a callback that no longer exists.
 */
export class UserQuestionService extends EventEmitter {
  private pending = new Map<string, PendingRequest>()
  private settledWaiters = new Map<string, SettledWaiter>()
  private stopped = false
  private binding: ApprovalBinding | null = null
  private openStore: OpenQuestions | null = null
  /** The requests others keep (`showHeldAsks`), by their keeper. */
  private readonly held = new Map<string, HeldAsk[]>()

  /**
   * Saves approval requests in `binding.store` from now on. `null` returns to plain in-memory
   * approvals. The service of a profile is bound once its Run Engine exists.
   */
  setApprovalStore(binding: ApprovalBinding | null): void {
    this.binding = binding
  }

  /** The store approvals are saved in, or null. */
  get approvalStore(): ThreadApprovals | null {
    return this.binding?.store ?? null
  }

  /** Saves the questions agents ask without waiting in `store` from now on; `null` turns them off. */
  setOpenQuestionStore(store: OpenQuestions | null): void {
    this.openStore = store
  }

  /** The store open questions are saved in, or null. */
  get openQuestionStore(): OpenQuestions | null {
    return this.openStore
  }

  /**
   * A question the agent asks without waiting: saved, shown at once, and answered later by `settle`, whose answer goes
   * to the thread's inbox. Returns its id. Throws when nothing can keep it (no store bound, or the profile is stopping).
   */
  ask(questions: PendingUserQuestions['questions'], threadId: string, runId: string | null): string {
    if (this.stopped) throw Object.assign(new Error('Profile questions are stopped'), { code: 'profile_draining' })
    if (!this.openStore) throw new Error('Questions that do not wait are not available here; ask with wait true instead.')
    const record = this.openStore.create({ requestId: `q_${crypto.randomUUID()}`, threadId, runId, questions })
    this.emit('pending', openView(record))
    return record.requestId
  }

  /** The agent of `threadId` no longer needs its open question. False when it was not open there. */
  withdraw(requestId: string, threadId: string): boolean {
    const record = this.openStore?.withdraw(requestId, threadId)
    if (!record) return false
    this.emit('cleared', { requestId, threadId })
    return true
  }

  /** Closes open questions nothing would act on any more: all of a thread's, or those named. Returns the ones closed. */
  closeOpen(which: string | readonly OpenQuestionRecord[], reason: OpenQuestionCloseReason): OpenQuestionRecord[] {
    const closed = this.openStore?.close(typeof which === 'string' ? this.openStore.listOpen(which) : which, reason) ?? []
    for (const { requestId, threadId } of closed) this.emit('cleared', { requestId, threadId })
    return closed
  }

  /** The requests for a step in a browser that wait for a person, oldest first; of one thread when it is named. */
  browserAsks(threadId?: string): OpenQuestionRecord[] {
    return this.openRecords(threadId).filter((record) => record.questions[0]?.browser)
  }

  /** The requests `keeper` (a workflow run) has now, in place of those it had: a new one shows, and one no longer there goes. */
  showHeldAsks(keeper: string, asks: HeldAsk[]): void {
    const before = this.held.get(keeper) ?? []
    if (asks.length) this.held.set(keeper, asks)
    else this.held.delete(keeper)
    for (const { requestId, threadId } of before) if (!asks.some((ask) => ask.requestId === requestId)) this.emit('cleared', { requestId, threadId })
    for (const ask of asks) if (!before.some(({ requestId }) => requestId === ask.requestId)) this.emit('pending', openView(ask))
  }

  private heldAsks(threadId?: string): HeldAsk[] {
    return [...this.held.values()].flat().filter((ask) => !threadId || ask.threadId === threadId)
  }

  private heldAsk(requestId: string): HeldAsk | undefined {
    return this.heldAsks().find((ask) => ask.requestId === requestId)
  }

  private settleHeld(ask: HeldAsk, answers: UserQuestionAnswers | null, answeredBy: Answerer | undefined): SettleResult {
    if (answeredBy?.kind === 'agent') return { ok: false, reason: 'person_only' }
    const settled = ask.settle(answers)
    if (settled.ok) for (const [keeper, asks] of [...this.held]) if (asks.includes(ask)) this.showHeldAsks(keeper, asks.filter((each) => each !== ask))
    return settled
  }

  /** Whether the thread can't go on until a person answers: a request it waits on, a step in its browser, or one of its workflow. */
  waitsForPerson(threadId: string): boolean {
    return this.listPendingForThread(threadId).length > 0 || this.browserAsks(threadId).length > 0 || this.heldAsks(threadId).length > 0
  }

  /**
   * Whether the thread's activity says it waits on the person though no request holds a turn: a step in its browser, or
   * one of its workflow. While a later turn runs (`turnId`), only a step that turn asked for.
   */
  asksPersonAside(threadId: string, turnId?: string): boolean {
    return this.browserAsks(threadId).some((ask) => !turnId || ask.runId === turnId) || (!turnId && this.heldAsks(threadId).length > 0)
  }

  /** The open questions (asked without waiting), and the requests others keep; of one thread when it is named. */
  listOpenForThread(threadId?: string): Array<PendingUserQuestions & { threadId: string }> {
    return [...this.openRecords(threadId), ...this.heldAsks(threadId)].map(openView)
  }

  /** What the thread shows to answer: the questions that wait, then the ones asked without waiting. */
  listShownForThread(threadId: string): Array<PendingUserQuestions & { threadId: string }> {
    return [...this.listPendingForThread(threadId), ...this.listOpenForThread(threadId)]
  }

  private openRecords(threadId?: string): OpenQuestionRecord[] {
    if (!this.openStore) return []
    try {
      return this.openStore.listOpen(threadId)
    } catch (error) {
      console.warn('open questions could not be read', { error: error instanceof Error ? error.message : String(error) })
      return []
    }
  }

  /** An open question's answer (or dismissal) goes to its thread's inbox; the agent was never waiting for it. */
  private settleOpen(record: OpenQuestionRecord, answers: UserQuestionAnswers | null, answeredBy: Answerer | undefined): SettleResult {
    // Only the person who did a step in the browser can say so.
    if (answeredBy?.kind === 'agent' && record.questions[0]?.browser) return { ok: false, reason: 'person_only' }
    const by = storedAnswerer(answeredBy)
    const outcome = answers
      ? this.openStore!.answer(record.requestId, answers, by, describeQuestionAnswers(record.questions, answers))
      : this.openStore!.dismiss(record.requestId, by)
    if (!outcome.ok) {
      const settled = outcome.record
      return {
        ok: false,
        reason: outcome.reason,
        ...(settled?.answeredBy ? { answeredBy: settled.answeredBy } : {}),
        ...(settled?.closeReason ? { cancelReason: settled.closeReason } : settled?.status === 'withdrawn' ? { cancelReason: 'withdrawn' } : {})
      }
    }
    this.emit('cleared', { requestId: record.requestId, threadId: record.threadId })
    return { ok: true }
  }

  /** An open question by id, whatever its status, or null when this id is not one. */
  private openRecord(requestId: string): OpenQuestionRecord | null {
    if (!this.openStore || this.pending.has(requestId)) return null
    try {
      return this.openStore.get(requestId)
    } catch {
      return null
    }
  }

  /**
   * A request waits until it is answered or dismissed: there is no default deadline, for a person's turn or an
   * unattended one (a workflow, a bot, a scheduled job, a definition run). `options.timeoutMs` is the caller's own
   * deadline (the Mousse MCP `question_ask` waits up to an hour, since its client gives up). An aborted `options.signal`
   * dismisses the request (its caller's run ended).
   * `options.approval` marks a provider's approval request (see `ApprovalTag`).
   * `options.onAttachments` is told the images a plain question's answer carries, by question id, before the answers
   * resolve: for a caller that can hand images to its agent (`question_ask`). Their paths are in the answers either way.
   */
  requestAnswers(
    questions: PendingUserQuestions['questions'],
    threadId = '__unbound__',
    options: {
      timeoutMs?: number
      signal?: AbortSignal
      approval?: ApprovalTag
      onAttachments?: (attachments: UserQuestionAttachments) => void
      /** The asker takes an owner's answer relayed by their bot, and is told its source (`settleOwnerRelay`). Never an approval's. */
      onOwnerRelay?: (sources: Record<string, OwnerRelaySource>) => void
    } = {}
  ): Promise<UserQuestionAnswers> {
    if (this.stopped) return Promise.reject(Object.assign(new Error('Profile questions are stopped'), { code: 'profile_draining' }))
    if (options.signal?.aborted) return Promise.reject(new Error('User did not answer before the run ended.'))
    const requestId = crypto.randomUUID()
    const binding = options.approval && threadId !== '__unbound__' ? this.binding : null
    const context = binding ? this.contextOf(binding, threadId) : null
    let record: ApprovalRecord | null = null
    // What the card shows and what the request means; "Always for this thread" is added only to a saved request.
    let shown = { questions, approval: options.approval }
    if (binding && options.approval) {
      const approval = options.approval
      const fingerprint = approval.tool
        ? approvalFingerprint({
            instanceId: context?.instanceId ?? '',
            ...(approval.tool.cwd ? { cwd: approval.tool.cwd } : {}),
            permissionKey: approval.permissionKey,
            toolName: approval.tool.name,
            input: approval.tool.input
          })
        : null
      // An approval the user gave after a restart authorizes this same action, once, in the run that
      // was started to deliver it: answered without asking, and only then.
      if (context?.runId && fingerprint && binding.store.consumeContinuationGrant(threadId, context.runId, fingerprint)) {
        const allow = approval.options.find((option) => option.decision === 'allow' && option.scope !== 'always')
        const first = questions[0]
        if (allow && first) return Promise.resolve({ [first.id]: allow.id })
      }
      // A standing rule of this thread answers the exact request it was made for, and nothing else: the
      // fingerprint must match (so a request without one never does), the run must be one that asks, and
      // a check the provider will not let Mousse skip (`reason`) always asks. The rule only removes the
      // ask the mode would have made.
      // Only a turn a person started: a scheduled, webhook, delegated, bot, workflow or agent-sent turn asks as
      // before, since no one watches it and "the same command" does not mean "the same effect".
      const eligible = Boolean(context?.runId && fingerprint && !approval.reason && !approval.helper && context.approvals === 'ask' && context.startedByPerson && context.permissionMode)
      if (eligible && context && fingerprint) {
        try {
          const rule = binding.store.matchRule(threadId, approval.permissionKey, fingerprint, context.currentMode ?? context.permissionMode ?? 'ask')
          const allow = approval.options.find((option) => option.decision === 'allow' && option.scope !== 'always')
          const first = questions[0]
          if (rule && allow && first) {
            binding.store.noteRuleApplied(threadId, context.runId, rule)
            try { binding.ruleApplied?.(threadId, rule) } catch { /* the notice is a courtesy */ }
            return Promise.resolve({ [first.id]: allow.id })
          }
        } catch (error) {
          // A rule that cannot be read or recorded answers nothing: the user is asked.
          console.warn('an approval rule could not be checked; asking instead', { threadId, error: error instanceof Error ? error.message : String(error) })
        }
      }
      // The same exact-request condition decides whether "Always for this thread" is offered, and it needs a
      // way to answer the provider with its own once-only option.
      const once = approval.options.find((option) => option.decision === 'allow' && option.scope !== 'always')
      const first = questions[0]
      const offerAlways = eligible && once !== undefined && first !== undefined && !first.options?.some((option) => option.id === ALWAYS_OPTION_ID)
      if (offerAlways) shown = withAlwaysOption(questions, approval)
      try {
        record = binding.store.create({
          requestId,
          threadId,
          runId: context?.runId ?? null,
          instanceId: context?.instanceId ?? '',
          provider: context?.provider ?? '',
          action: approval.action,
          permissionKey: approval.permissionKey,
          fingerprint,
          reason: approval.reason ?? null,
          permissionMode: context?.permissionMode ?? null,
          questions: storedQuestions(shown.questions, shown.approval!.options)
        })
      } catch (error) {
        shown = { questions, approval: options.approval }
        // An approval that cannot be saved still has to be answerable: it falls back to memory.
        console.warn('approval request could not be saved; keeping it in memory', { threadId, error: error instanceof Error ? error.message : String(error) })
      }
    }
    const durable = record !== null
    if (options.approval?.helper) this.noteHelper(requestId, options.approval.helper)
    // The person takes as long as they need, whoever started the turn: only the caller's own deadline ends it.
    const timeoutMs = options.timeoutMs

    return new Promise<UserQuestionAnswers>((resolveAnswers, rejectAnswers) => {
      const signal = options.signal
      const onAbort = (): void => { this.dismiss(requestId) }
      const resolve = (answers: UserQuestionAnswers): void => {
        signal?.removeEventListener('abort', onAbort)
        resolveAnswers(answers)
      }
      const reject = (error: Error): void => {
        signal?.removeEventListener('abort', onAbort)
        rejectAnswers(error)
      }
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => this.expire(requestId), timeoutMs)
      signal?.addEventListener('abort', onAbort, { once: true })

      this.pending.set(requestId, {
        threadId,
        questions: shown.questions,
        ...(shown.approval ? { approval: shown.approval } : {}),
        durable,
        resolve,
        reject,
        ...(timer ? { timer } : {}),
        ...(options.onAttachments && !shown.approval ? { onAttachments: options.onAttachments } : {}),
        ...(options.onOwnerRelay && !options.approval ? { onOwnerRelay: options.onOwnerRelay } : {})
      })
      // One `pending` event per request: a client that resubscribes reads the snapshot, not a replay.
      this.emit('pending', record ? this.viewOf(record) : ({ requestId, threadId, questions: shown.questions, ...this.helperOf(requestId) } satisfies PendingUserQuestions & { threadId: string }))
    })
  }

  /**
   * Settles a request with `answers`. An approval is settled only when `canAnswerApproval` allows
   * `answeredBy`; the loser of a refusal learns why and the request stays pending. Any other
   * question is settled for whoever answers. A saved approval is settled by one database
   * transaction: of two answers one wins and the other learns who did.
   *
   * `options.continuation: false` leaves the continue turn of a restarted run to the caller (a send
   * that denies approvals starts its own run). `options.attachments`: the images sent with a plain question's
   * answer, for a caller that asked to be told (`onAttachments`); an approval takes none.
   */
  settle(requestId: string, answers: UserQuestionAnswers, answeredBy?: Answerer, options: { continuation?: boolean; attachments?: UserQuestionAttachments } = {}): SettleResult {
    const held = this.heldAsk(requestId)
    if (held) return this.settleHeld(held, answers, answeredBy)
    const open = this.openRecord(requestId)
    if (open) return this.settleOpen(open, answers, answeredBy)
    const pending = this.pending.get(requestId)
    if ((pending?.durable || (!pending && this.binding))) return this.settleSaved(requestId, answers, answeredBy, options)
    if (!pending) return { ok: false, reason: 'unknown' }
    let decision: 'allow' | 'reject' | undefined
    if (pending.approval) {
      // An approval is never settled for an unnamed answerer: nothing here may skip the rule.
      if (!answeredBy) return { ok: false, reason: 'answerer_required' }
      const meaning = this.approvalMeaning(pending, answers)
      decision = meaning.decision
      const rights = canAnswerApproval(
        { threadId: pending.threadId, action: pending.approval.action, permissionKey: pending.approval.permissionKey, reason: pending.approval.reason },
        answeredBy,
        meaning
      )
      if (!rights.ok) return { ok: false, reason: rights.code }
    }

    if (pending.timer) clearTimeout(pending.timer)
    this.pending.delete(requestId)
    if (!pending.approval && options.attachments && Object.keys(options.attachments).length) {
      try { pending.onAttachments?.(options.attachments) } catch { /* the paths in the answers still name the images */ }
    }
    pending.resolve(answers)
    this.emit('cleared', { requestId, threadId: pending.threadId })
    return { ok: true, ...(decision ? { decision } : {}) }
  }

  private settleSaved(requestId: string, answers: UserQuestionAnswers, answeredBy: Answerer | undefined, options: { continuation?: boolean }): SettleResult {
    const binding = this.binding!
    if (!answeredBy) return { ok: false, reason: 'answerer_required' }
    const outcome = binding.store.settle(requestId, answers, answeredBy)
    if (!outcome.ok) {
      // A request another answer already closed no longer waits here either.
      if (outcome.reason === 'already_answered') this.stageAnswerDelivery(requestId)
      if (outcome.reason === 'cancelled') this.approvalClosed(requestId, outcome.cancelReason ?? 'withdrawn')
      return {
        ok: false,
        reason: outcome.reason,
        ...(outcome.answeredBy ? { answeredBy: outcome.answeredBy } : {}),
        ...(outcome.decision ? { decision: outcome.decision } : {}),
        ...(outcome.cancelReason ? { cancelReason: outcome.cancelReason } : {})
      }
    }
    this.stageAnswerDelivery(requestId, outcome.record.threadId)
    for (const siblingId of outcome.siblings ?? []) this.stageAnswerDelivery(siblingId)
    if (outcome.continuationDue && options.continuation !== false) binding.continuationDue(outcome.continuationDue, answeredBy)
    return { ok: true, decision: outcome.decision }
  }

  /**
   * The questions an owner's relayed answers may settle, or null: a plain request its asker waits on in this process,
   * asked by an origin that takes a relay (`onOwnerRelay`), with one question or a card of up to
   * `MAX_RELAY_CARD_QUESTIONS`. Read from the request itself, never from the public view (`getRequest` cannot tell an
   * approval whose save failed from a question).
   */
  ownerRelayable(requestId: string): { threadId: string; questions: PendingUserQuestions['questions'] } | null {
    const pending = this.pending.get(requestId)
    if (!pending || pending.durable || pending.approval || !pending.onOwnerRelay) return null
    if (pending.questions.length < 1 || pending.questions.length > MAX_RELAY_CARD_QUESTIONS) return null
    return { threadId: pending.threadId, questions: pending.questions }
  }

  /**
   * Settles a plain request with an owner's answers their bot relays (docs/plans/owner-answer-relay.md): for each of its
   * questions, their exact words or the option they tapped, and where it came from, which the asker is told beside the
   * answers. Only a request `ownerRelayable` allows (an approval, a saved request and a question asked without waiting are
   * refused), and only with one answer for each of its questions: every answer is settled at once, or none. Synchronous:
   * of this and any other answer, the first one wins.
   */
  settleOwnerRelay(requestId: string, threadId: string, answers: readonly OwnerRelayAnswer[], source: Omit<OwnerRelaySource, 'kind'>): { ok: true } | { ok: false; reason: OwnerRelayRefusal } {
    const pending = this.pending.get(requestId)
    if (!pending || pending.threadId !== threadId) return { ok: false, reason: this.openRecord(requestId) ? 'not_relayable' : 'unknown' }
    const relayable = this.ownerRelayable(requestId)
    if (!relayable) return { ok: false, reason: 'not_relayable' }
    if (answers.length !== relayable.questions.length || new Set(answers.map((answer) => answer.questionId)).size !== answers.length) return { ok: false, reason: 'unknown_question' }
    const values: UserQuestionAnswers = {}
    const sources: Record<string, OwnerRelaySource> = {}
    for (const answer of answers) {
      const question = relayable.questions.find((entry) => entry.id === answer.questionId)
      if (!question) return { ok: false, reason: 'unknown_question' }
      if (answer.kind === 'option') {
        if (!question.options.some((option) => option.id === answer.optionId)) return { ok: false, reason: 'unknown_option' }
        values[answer.questionId] = answer.optionId
      } else {
        if (!answer.text) return { ok: false, reason: 'unknown_question' }
        values[answer.questionId] = answer.text
      }
      sources[answer.questionId] = { ...source, kind: answer.kind }
    }
    if (pending.timer) clearTimeout(pending.timer)
    this.pending.delete(requestId)
    try { pending.onOwnerRelay?.(sources) } catch { /* the answers still arrive */ }
    pending.resolve(values)
    this.emit('cleared', { requestId, threadId: pending.threadId })
    return { ok: true }
  }

  /** `settle` for callers that only need to know whether the request was settled. */
  submitAnswers(requestId: string, answers: UserQuestionAnswers, answeredBy?: Answerer): boolean {
    return this.settle(requestId, answers, answeredBy).ok
  }

  /**
   * The `request.respond` effect: hands a settled saved request's answer to the provider callback
   * that waits for it in this process. At most once (the waiter is the guard); a request whose waiter
   * is gone (the process died and came back) is the continue path's, never delivered here.
   */
  deliver(requestId: string): boolean {
    this.stageAnswerDelivery(requestId)
    const waiter = this.settledWaiters.get(requestId)
    if (!waiter) return false
    this.settledWaiters.delete(requestId)
    try {
      const store = this.binding?.store
      const row = store?.get(requestId)
      if (row?.status !== 'answered' || !store?.markDelivered(requestId)) {
        waiter.reject(new Error(cancelMessage(row?.cancelReason ?? 'withdrawn')))
        return false
      }
      waiter.resolve(row.answers ?? {})
      return true
    } catch (error) {
      waiter.reject(error instanceof Error ? error : new Error(String(error)))
      throw error
    }
  }

  /** Removes the approval card as the provider waits for its committed delivery effect. */
  private stageAnswerDelivery(requestId: string, threadId?: string): void {
    const request = this.pending.get(requestId)
    if (request?.durable) {
      if (request.timer) clearTimeout(request.timer)
      this.pending.delete(requestId)
      this.settledWaiters.set(requestId, { resolve: request.resolve, reject: request.reject })
      threadId = request.threadId
    }
    if (threadId) this.emit('cleared', { requestId, threadId })
  }

  /**
   * A saved request was closed without an answer (its run ended, the thread was deleted): drops its
   * card and its callback. Idempotent.
   */
  approvalClosed(requestId: string, reason: string): void {
    const request = this.pending.get(requestId)
    if (!request?.durable) return
    if (request.timer) clearTimeout(request.timer)
    this.pending.delete(requestId)
    // The asker first: what listens to `cleared` reads the database, and a failure there must not leave it waiting.
    request.reject(new Error(cancelMessage(reason)))
    this.emit('cleared', { requestId, threadId: request.threadId })
  }

  /** The caller's deadline passed. Nothing catches what a timer throws, so a failure is kept here; a request it left open is closed later. */
  private expire(requestId: string): void {
    const request = this.pending.get(requestId)
    if (!request) return
    try {
      if (request.durable) {
        this.closeDurable(requestId, 'timed_out')
        return
      }
      this.pending.delete(requestId)
      request.reject(new Error(cancelMessage('timed_out')))
      this.emit('cleared', { requestId, threadId: request.threadId })
    } catch (error) {
      console.warn('a question that ran out of time could not be closed cleanly', { requestId, error: error instanceof Error ? error.message : String(error) })
      if (this.pending.has(requestId)) request.timer = setTimeout(() => this.expire(requestId), EXPIRE_RETRY_MS)
    }
  }

  /** Closes a saved request without an answer and wakes its callback with a rejection. */
  private closeDurable(requestId: string, reason: ApprovalCancelReason): boolean {
    if (this.stopped && reason !== 'timed_out') return false
    const closed = this.binding?.store.cancel(requestId, reason) ?? false
    const request = this.pending.get(requestId)
    if (!closed && !request?.durable) return false
    this.approvalClosed(requestId, reason)
    return closed
  }

  /**
   * Dismisses a request. A dismissal by an answerer counts as a rejection and goes through the same
   * rule as an answer; without `answeredBy` it is the service's own (the provider withdrew the
   * request, a run ended, the profile shut down) and closes a saved request with `reason`.
   */
  dismiss(requestId: string, answeredBy?: Answerer, reason: ApprovalCancelReason = 'withdrawn'): boolean {
    // An open question is closed only by a person (or the agent's `withdraw`): the service's own dismissals are for
    // requests something waits on.
    const held = this.heldAsk(requestId)
    if (held) return answeredBy !== undefined && this.settleHeld(held, null, answeredBy).ok
    const open = this.openRecord(requestId)
    if (open) return answeredBy !== undefined && this.settleOpen(open, null, answeredBy).ok
    const pending = this.pending.get(requestId)
    const saved = pending?.durable || (!pending && this.binding?.store.get(requestId)?.status === 'pending')
    if (saved) {
      if (!answeredBy) {
        // The profile is stopping: every provider callback is being torn down, which is no withdrawal.
        // The request stays pending, so the next boot can offer it as a continue request.
        if (this.stopped) return false
        return this.closeDurable(requestId, reason)
      }
      const row = this.binding!.store.get(requestId)
      return this.settleSaved(requestId, row ? answersFor(row.questions, 'reject') : {}, answeredBy, {}).ok
    }
    if (!pending) return false
    if (pending.approval && answeredBy) {
      const rights = canAnswerApproval(
        { threadId: pending.threadId, action: pending.approval.action, permissionKey: pending.approval.permissionKey, reason: pending.approval.reason },
        answeredBy,
        { decision: 'reject' }
      )
      if (!rights.ok) return false
    }

    if (pending.timer) clearTimeout(pending.timer)
    this.pending.delete(requestId)
    pending.reject(new Error('User dismissed the questions.'))
    this.emit('cleared', { requestId, threadId: pending.threadId })
    return true
  }

  /** The decision a set of answers means for an approval: an unknown option reads as a rejection. */
  private approvalMeaning(pending: PendingRequest, answers: UserQuestionAnswers): { decision: 'allow' | 'reject'; scope?: 'once' | 'always' } {
    const approval = pending.approval!
    const questionId = pending.questions[0]?.id
    const raw = questionId === undefined ? undefined : answers[questionId]
    const chosen = Array.isArray(raw) ? raw[0] : raw
    const option = approval.options.find((candidate) => candidate.id === chosen)
    if (!option) return { decision: 'reject' }
    return { decision: option.decision, ...(option.scope ? { scope: option.scope } : {}) }
  }

  /** The view of a saved request that clients show: each option names the decision it means, so a client never guesses from labels. */
  private viewOf(record: ApprovalRecord): PendingUserQuestions & { threadId: string } {
    const progress = this.binding?.store.progress(record)
    return {
      requestId: record.requestId,
      threadId: record.threadId,
      questions: record.questions.map((question) => ({
        id: question.id,
        prompt: question.prompt,
        options: question.options.map((option) => ({ id: option.id, label: option.label, decision: option.decision, ...(option.scope ? { scope: option.scope } : {}) })),
        ...(question.allowMultiple ? { allowMultiple: question.allowMultiple } : {})
      })),
      approval: {
        ...(record.reason ? { reason: record.reason } : {}),
        answerPath: record.answerPath,
        ...(record.uncertain ? { uncertain: true, uncertainTools: record.uncertainTools ?? [] } : {}),
        ...(progress ? { answered: progress.answered, total: progress.total } : {})
      },
      ...this.helperOf(record.requestId)
    }
  }

  /** Requests a native helper's action made, by request id; bounded, oldest first out. */
  private readonly helperRequests = new Map<string, { agentId: string }>()

  private noteHelper(requestId: string, helper: { agentId: string }): void {
    this.helperRequests.set(requestId, { agentId: helper.agentId })
    if (this.helperRequests.size > 256) this.helperRequests.delete(this.helperRequests.keys().next().value as string)
  }

  private helperOf(requestId: string): { helper?: { agentId: string } } {
    const helper = this.helperRequests.get(requestId)
    return helper ? { helper } : {}
  }

  private contextOf(binding: ApprovalBinding, threadId: string): ApprovalContext | null {
    try {
      return binding.context(threadId)
    } catch {
      return null
    }
  }

  /** The requests the thread waits on: open questions (asked without waiting) are left out; see `listShownForThread`. */
  listPendingForThread(threadId: string): Array<PendingUserQuestions & { threadId: string }> {
    const out: Array<PendingUserQuestions & { threadId: string }> = []
    for (const [requestId, p] of this.pending) {
      if (p.threadId === threadId && !p.durable) {
        out.push({ requestId, threadId, questions: p.questions, ...this.helperOf(requestId) })
      }
    }
    return [...this.savedPending(threadId), ...out]
  }

  /**
   * The thread's requests as a person on another of their computers sees them. "Always for this thread"
   * stays on a request only where the device may make that rule: the action is one its permission limit
   * lets run without asking, and the provider does not keep the request for a person. This is the rule
   * `canAnswerApproval` applies when the rule is asked for, so the card never offers what would be refused.
   */
  listPendingForDevice(threadId: string, limit: PermissionMode): Array<PendingUserQuestions & { threadId: string }> {
    return this.listShownForThread(threadId).map((entry) => {
      const action = this.pending.get(entry.requestId)?.approval?.action ?? this.binding?.store.get(entry.requestId)?.action
      const reserved = (entry as { approval?: PendingApprovalInfo }).approval?.reason !== undefined
      if (!entry.questions.some((question) => question.options?.some((option) => option.scope === 'always'))) return entry
      // An approval whose action is not known fails closed.
      return !reserved && action !== undefined && permissionModeAllows(limit, action) ? entry : withoutStandingRules(entry)
    })
  }

  listAllPending(): Array<PendingUserQuestions & { threadId: string }> {
    const out: Array<PendingUserQuestions & { threadId: string }> = []
    for (const [requestId, p] of this.pending) {
      if (!p.durable) out.push({ requestId, threadId: p.threadId, questions: p.questions, ...this.helperOf(requestId) })
    }
    return [...this.savedPending(), ...out, ...this.listOpenForThread()]
  }

  private savedPending(threadId?: string): Array<PendingUserQuestions & { threadId: string }> {
    if (!this.binding) return []
    try {
      return this.binding.store.listPending(threadId).map((record) => this.viewOf(record))
    } catch (error) {
      console.warn('saved approval requests could not be read', { error: error instanceof Error ? error.message : String(error) })
      return []
    }
  }

  /**
   * Profile stop: plain questions end here; every waiting callback is released. A saved approval
   * request is left in the database exactly as it is (still pending), so the next boot can offer its
   * answer as a continue turn.
   */
  shutdown(): void {
    this.stopped = true
    for (const [requestId, pending] of [...this.pending]) {
      if (pending.timer) clearTimeout(pending.timer)
      this.pending.delete(requestId)
      pending.reject(new DOMException('Profile shutdown interrupted the question', 'AbortError'))
      this.emit('cleared', { requestId, threadId: pending.threadId, reason: 'profile-shutdown' })
    }
    for (const [requestId, waiter] of [...this.settledWaiters]) {
      this.settledWaiters.delete(requestId)
      waiter.reject(new DOMException('Profile shutdown interrupted the question', 'AbortError'))
    }
  }

  /** A request that is pending: a waiting callback, or a saved request in any state that still waits for an answer. */
  getPending(requestId: string): (PendingUserQuestions & { threadId: string }) | null {
    const held = this.heldAsk(requestId)
    if (held) return openView(held)
    const open = this.openRecord(requestId)
    if (open) return open.status === 'open' ? openView(open) : null
    const p = this.pending.get(requestId)
    if (p && !p.durable) return { requestId, threadId: p.threadId, questions: p.questions }
    const record = this.binding?.store.get(requestId)
    if (!record || record.status !== 'pending') return null
    return this.viewOf(record)
  }

  /** A request in any status, or null when nobody ever asked it. */
  getRequest(requestId: string): RequestView | null {
    const held = this.heldAsk(requestId)
    if (held) return { requestId, threadId: held.threadId, questions: held.questions, status: 'pending' }
    const open = this.openRecord(requestId)
    if (open) {
      return {
        requestId,
        threadId: open.threadId,
        questions: open.questions,
        status: open.status === 'open' ? 'pending' : open.status === 'answered' || open.status === 'dismissed' ? 'answered' : 'cancelled',
        ...(open.answeredBy ? { answeredBy: open.answeredBy } : {}),
        ...(open.closeReason ? { cancelReason: open.closeReason } : open.status === 'withdrawn' ? { cancelReason: 'withdrawn' } : {})
      }
    }
    const p = this.pending.get(requestId)
    if (p && !p.durable) return { requestId, threadId: p.threadId, questions: p.questions, status: 'pending' }
    const record = this.binding?.store.get(requestId)
    if (!record) return null
    const view = this.viewOf(record)
    return {
      requestId,
      threadId: record.threadId,
      questions: view.questions,
      status: record.status,
      ...(view.approval ? { approval: view.approval } : {}),
      ...(record.decision ? { decision: record.decision } : {}),
      ...(record.answeredBy ? { answeredBy: record.answeredBy } : {}),
      ...(record.cancelReason ? { cancelReason: record.cancelReason } : {})
    }
  }

  /**
   * Default rejection for a pending question set: prefer an explicit `reject`
   * option (quick-action approval contract), else any reject-like option
   * (reject/decline/cancel/dismiss/skip/no). Returns null when no question
   * offers a reject-like option — the caller should dismiss instead.
   */
  buildDefaultRejectionAnswers(
    questions: PendingUserQuestions['questions']
  ): UserQuestionAnswers | null {
    const resolved: UserQuestionAnswers = {}
    for (const question of questions) {
      const options = question.options ?? []
      const match =
        options.find((option) => option.id === 'reject') ??
        options.find(
          (option) =>
            DEFAULT_REJECT_OPTION.test(option.id) || DEFAULT_REJECT_OPTION.test(option.label)
        )
      if (!match) return null
      resolved[question.id] = question.allowMultiple ? [match.id] : match.id
    }
    return resolved
  }

  /**
   * Rejects every pending question for a thread with its default answer, when the turn that asks them is stopped (an
   * ACP agent's Stop or cancel). Falls back to dismiss when a question has no reject-like option. A message never calls
   * this: no send answers what the person is asked (SPEC §17.3).
   *
   * An approval is rejected on behalf of `actor`: one the actor may not answer stays pending and is counted in
   * `refused`. Without an actor it is the user.
   */
  autoRejectPendingForThread(threadId: string, actor: Answerer = { kind: 'user' }): { answered: number; dismissed: number; refused: number } {
    let answered = 0
    let dismissed = 0
    let refused = 0
    for (const pending of this.listPendingForThread(threadId)) {
      const answers = this.buildDefaultRejectionAnswers(pending.questions)
      if (answers) {
        const settled = this.settle(pending.requestId, answers, actor, { continuation: false })
        if (settled.ok) {
          answered += 1
          continue
        }
        if (settled.reason !== 'unknown') {
          refused += 1
          continue
        }
      } else if (this.dismiss(pending.requestId, actor)) {
        dismissed += 1
      } else if (this.pending.has(pending.requestId)) {
        refused += 1
      }
    }
    return { answered, dismissed, refused }
  }

  /** The provider's own end of every request on the thread (Stop, a steer restart, a turn that ended). */
  dismissAllForThread(threadId: string, reason: ApprovalCancelReason = 'withdrawn'): void {
    for (const [requestId, p] of [...this.pending]) {
      if (p.threadId === threadId) {
        this.dismiss(requestId, undefined, reason)
      }
    }
  }
}

/**
 * The request with "Always for this thread" added after the option that allows once. The option is
 * Mousse's: when it is chosen the provider is answered with its own once-only option (`ThreadApprovals`),
 * and the rule is recorded in the same transaction.
 */
function withAlwaysOption(questions: PendingUserQuestions['questions'], approval: ApprovalTag): { questions: PendingUserQuestions['questions']; approval: ApprovalTag } {
  const [first, ...rest] = questions
  if (!first) return { questions, approval }
  const options = first.options ?? []
  const at = options.findIndex((option) => approval.options.some((meaning) => meaning.id === option.id && meaning.decision === 'allow' && meaning.scope !== 'always')) + 1
  return {
    questions: [{ ...first, options: [...options.slice(0, at), { id: ALWAYS_OPTION_ID, label: ALWAYS_OPTION_LABEL }, ...options.slice(at)] }, ...rest],
    approval: { ...approval, options: [...approval.options, { id: ALWAYS_OPTION_ID, decision: 'allow', scope: 'always' }] }
  }
}

/** The questions as saved: each option of the first carries the decision it means (fail closed: unlisted ones reject). */
function storedQuestions(questions: PendingUserQuestions['questions'], meanings: readonly ApprovalOptionMeaning[]): ApprovalQuestion[] {
  return questions.map((question, index) => ({
    id: question.id,
    // The profile database keeps a bounded preview without credentials, not the raw command text.
    prompt: redactSecrets(question.prompt).slice(0, SAVED_PROMPT_CHARS),
    ...(question.allowMultiple ? { allowMultiple: question.allowMultiple } : {}),
    options: (question.options ?? []).map((option) => {
      const meaning = index === 0 ? meanings.find((candidate) => candidate.id === option.id) : undefined
      return {
        id: option.id,
        label: option.label,
        decision: meaning?.decision ?? 'reject',
        ...(meaning?.scope ? { scope: meaning.scope } : {})
      }
    })
  }))
}

/** An open question as clients show it: marked as one the agent does not wait for. */
function openView(record: Pick<OpenQuestionRecord, 'requestId' | 'threadId' | 'questions'>): PendingUserQuestions & { threadId: string } {
  return { requestId: record.requestId, threadId: record.threadId, questions: record.questions, wait: false }
}

/** Who answered, as an open question keeps it; an unnamed answerer is the user. */
function storedAnswerer(answerer: Answerer | undefined): AnsweredBy {
  if (!answerer || answerer.kind === 'user') return { kind: 'user', ...(answerer?.via ? { via: answerer.via } : {}), ...(answerer?.node ? { node: answerer.node } : {}) }
  return { kind: 'agent', threadId: answerer.threadId, runId: answerer.runId, ...(answerer.toolCallId ? { toolCallId: answerer.toolCallId } : {}) }
}
