import { splitQuoteNote, sentQuotesOf, withoutQuoteSourcesNote } from '../../shared/quoteSources'
import { appendedAttachedFilesMarker } from '../../shared/attachedFilesMarker'
import { MMS_PROTOCOL_MAX_TEXT_LENGTH } from '../protocol/types'
import { createHash } from 'node:crypto'
import { v4 as uuidv4 } from 'uuid'
import type {
  AgentOrigin,
  AgentOriginBot,
  ChatImageAttachment,
  ChatMode,
  QueuedMessage,
  QueuedMessageClaim,
  QueuedMessageIntent,
  QueuedMessageState,
  ThreadSetupFailure
} from '../../shared/types'
import { isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
import { readStarter, type Starter } from '../../shared/access'
import { normalizeChatMode } from '../../shared/chatMode'
import { normalizeBotLook } from '../../shared/bots/personal/look'
import { isComputerId } from '../../shared/ref'
import { WORKFLOW_UUID_PATTERN } from '../../shared/workflows'
import { readSettleNotice, type SettleNoticeItem } from '../../shared/settleNotice'

export interface EnqueueMessageInput {
  spoken?: true
  /**
   * A fixed id for an item that must exist once however often it is written (the continue message of a
   * paused run). An item with this id already on the queue is returned unchanged.
   */
  id?: string
  /** Puts the item ahead of every pending item; claimed items keep their order. */
  atFront?: boolean
  /** An agent's message that goes ahead of what people queued or steered (`QueuedMessage.agentFirst`). */
  agentFirst?: boolean
  /** The paused run this item continues (`QueuedMessage.continuationOfRunId`). */
  continuationOfRunId?: string
  threadId: string
  starter: Starter
  content: string
  workflowInvocationId?: string
  mode?: ChatMode
  images?: ChatImageAttachment[]
  intent?: QueuedMessageIntent
  source?: string
  /** The sender's id for the send that queued it (`QueuedMessage.clientRequestId`). */
  clientRequestId?: string
  /** The run a steer is bound to (`QueuedMessage.steerRunId`): only that run's turn takes it. */
  steerRunId?: string
  /** With `inboxIds` on a steer: the effect that delivered its rows (`QueuedMessage.inboxEffectId`). */
  inboxEffectId?: string
  internal?: boolean
  runId?: string
  inboxIds?: string[]
  subagentNotice?: QueuedMessage['subagentNotice']
  settleNotice?: SettleNoticeItem[]
  settleHops?: number
  settleChain?: string
  settleRuns?: string[]
  heldNotice?: boolean
  stopGeneration?: number
  origin?: QueuedMessage['origin']
  sentFrom?: QueuedMessage['sentFrom']
  localSender?: true
}

export interface ClaimOwnerInput {
  ownerPid: number
  ownerToken: string
  claimedAt?: string
  source?: string
}

export class QueueValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QueueValidationError'
  }
}

/**
 * Why a change to the queue was refused because the queue is not as the caller last saw it. The code is
 * stable (agents act on it); `details` carry the ids and values the caller needs to read again.
 */
export type QueueConflictCode =
  | 'revision_mismatch'
  | 'queue_item_not_found'
  | 'item_steering'
  | 'run_not_active'
  | 'run_paused'
  | 'questions_pending'
  | 'run_not_ready'
  | 'item_started'
  | 'request_conflict'
  | 'item_not_uncertain'
  | 'other_starter'

export class QueueConflictError extends Error {
  constructor(
    readonly code: QueueConflictCode,
    message: string,
    readonly details: Record<string, string | number | boolean | null> = {}
  ) {
    super(message)
    this.name = 'QueueConflictError'
  }
}

/**
 * What a person is told when a message they send now cannot join the reply: plain words, no run or item ids. The code
 * and details stay as they were; clients act on the code and show the words as they are.
 */
const PERSON_STEER_REFUSALS: Partial<Record<QueueConflictCode, string>> = {
  run_not_active: 'That reply has ended, so your message stays in the queue.',
  run_paused: 'The reply is paused by a usage limit, so your message stays in the queue.',
  run_not_ready: 'The reply is still starting, so your message stays in the queue.',
  queue_item_not_found: 'That message is no longer in the queue.',
  item_steering: 'That message is already on its way into the reply.',
  item_started: 'That message has already started.',
  other_starter: "Mousse can't tell which device this reply came from, so your message stays in the queue and runs as its own turn."
}

/** `error` as a person is told it, when it is a refusal of a message sent now (`PERSON_STEER_REFUSALS`); else as it is. */
export function personSteerRefusal(error: unknown): unknown {
  if (!(error instanceof QueueConflictError)) return error
  const words = PERSON_STEER_REFUSALS[error.code]
  return words ? new QueueConflictError(error.code, words, error.details) : error
}

/** A change the caller's agent access does not allow (it is not a stale queue: reading again does not help). */
export class QueueAccessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'QueueAccessError'
  }
}

/**
 * A short digest of what a caller can act on: the pending, visible items with their order, intent, state,
 * modes, origin and a hash of the text. It changes with every change to those items (an add, edit, removal,
 * reorder, promotion, claim) and with nothing else (an internal item or a claimed one's heartbeat does not
 * move it), so a command that carries it fails instead of acting on a queue that changed after it was read.
 */
export function queueRevision(items: QueuedMessage[]): string {
  const rows = listPendingQueue(items)
    .filter((item) => !item.internal)
    .map((item) => [
      item.id,
      item.order,
      item.intent,
      item.state,
      item.mode ?? null,
      item.origin?.kind === 'agent' ? `agent:${item.origin.from ? `${item.origin.from.node}:${item.origin.from.thread}` : item.origin.threadId}` : item.origin?.kind ?? null,
      createHash('sha256').update(item.content).digest('hex')
    ])
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16)
}

/** Throws a `revision_mismatch` conflict when `expected` is given and is not the queue's revision now. */
export function assertQueueRevision(items: QueuedMessage[], expected: string | undefined): void {
  if (expected === undefined) return
  const revision = queueRevision(items)
  if (revision !== expected)
    throw new QueueConflictError('revision_mismatch', 'The queue changed since you read it; read it again before changing it.', { expectedRevision: expected, revision })
}

function nextOrder(items: QueuedMessage[]): number {
  if (items.length === 0) return 0
  return Math.max(...items.map((item) => item.order)) + 1
}

/**
 * Inserts an `atFront` item in FIFO priority order while keeping non-pending items (claimed, uncertain) at their
 * original order values: continuations go behind existing continuations and ahead of everything else; other front
 * items (such as `steer-late`) go behind continuations, agents' messages that go first and existing `steer-late` front
 * items, ahead of ordinary pending items.
 */
function insertAtFront(
  items: QueuedMessage[],
  saved: QueuedMessage
): { items: QueuedMessage[]; item: QueuedMessage } {
  const goesAfter = (entry: QueuedMessage): boolean =>
    Boolean(entry.continuationOfRunId) || (!saved.continuationOfRunId && (entry.agentFirst === true || entry.source === 'steer-late'))
  const pending = listPendingQueue(items)
  const end = pending.findIndex((entry) => !goesAfter(entry))
  return insertAfter(items, saved, end === -1 ? pending.at(-1) : pending[end - 1])
}

/**
 * Inserts an agent's message that goes first (`QueuedMessage.agentFirst`): behind the last one of those that waits, so
 * agents' messages keep the order they were sent; with none, ahead of everything but a continuation and what a person
 * sent with Send now. One a Stop holds does not hold a new one back.
 */
function insertAgentFirst(items: QueuedMessage[], saved: QueuedMessage): { items: QueuedMessage[]; item: QueuedMessage } {
  const waiting = listPendingQueue(items)
  const end = waiting.findIndex((entry) => !entry.continuationOfRunId && !(entry.sentNow && !entry.steerRunId))
  const lead = end === -1 ? waiting.length : end
  const last = waiting.map((entry) => entry.agentFirst === true && !entry.heldAfterStop).lastIndexOf(true)
  return insertAfter(items, saved, waiting[Math.max(lead - 1, last)])
}

/** Puts `saved` right behind `previous` (ahead of everything without one). Only waiting items behind it change their order. */
function insertAfter(items: QueuedMessage[], saved: QueuedMessage, previous: QueuedMessage | undefined): { items: QueuedMessage[]; item: QueuedMessage } {
  if (!previous) {
    const placed = { ...saved, order: items.length ? Math.min(...items.map((entry) => entry.order)) - 1 : 0 }
    return { items: sortQueue([...items, placed]), item: placed }
  }
  const reserved = new Set(
    items
      .filter((entry) => entry.state !== 'pending' && entry.state !== 'steering')
      .map((entry) => entry.order)
  )
  const sorted = sortQueue(items)
  const tail = listPendingQueue(sorted.slice(sorted.findIndex((entry) => entry.id === previous.id) + 1))
  let cursor = previous.order
  const nextSlot = (): number => {
    cursor += 1
    while (reserved.has(cursor)) cursor += 1
    return cursor
  }
  const placed = { ...saved, order: nextSlot() }
  const shiftedTail = new Map<string, QueuedMessage>()
  for (const entry of tail) {
    if (entry.order > cursor) {
      cursor = entry.order
      shiftedTail.set(entry.id, entry)
    } else {
      shiftedTail.set(entry.id, { ...entry, order: nextSlot() })
    }
  }
  const next = items.map((entry) => shiftedTail.get(entry.id) ?? entry)
  next.push(placed)
  return { items: sortQueue(next), item: placed }
}

function normalizeClaim(raw: unknown): QueuedMessageClaim | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const claim = raw as Partial<QueuedMessageClaim>
  if (
    typeof claim.ownerPid !== 'number' ||
    !Number.isInteger(claim.ownerPid) ||
    claim.ownerPid <= 0
  ) {
    return undefined
  }
  if (typeof claim.ownerToken !== 'string' || !claim.ownerToken.trim()) return undefined
  return {
    ownerPid: claim.ownerPid,
    ownerToken: claim.ownerToken,
    claimedAt:
      typeof claim.claimedAt === 'string' && claim.claimedAt
        ? claim.claimedAt
        : new Date().toISOString(),
    source: typeof claim.source === 'string' ? claim.source : undefined
  }
}

/**
 * The bot an agent's message names (`AgentOrigin.bot`), kept so the message shows the bot's name and face once it runs:
 * its id, its name, and its look of known values only (`normalizeBotLook`). Undefined when absent or malformed.
 */
function originBot(raw: unknown): AgentOriginBot | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const bot = raw as Partial<AgentOriginBot>
  if (typeof bot.id !== 'string' || !bot.id || typeof bot.name !== 'string') return undefined
  return { id: bot.id, name: bot.name, ...(bot.look && typeof bot.look === 'object' ? { look: normalizeBotLook(bot.look) } : {}) }
}

/** The scheduled-job or agent origin of an item, or undefined when it is absent or malformed (dropped like any unknown field). */
function normalizeOrigin(raw: unknown): QueuedMessage['origin'] {
  if (!raw || typeof raw !== 'object') return undefined
  const kind = (raw as { kind?: unknown }).kind
  if (kind === 'agent') {
    const agent = raw as Partial<AgentOrigin>
    const hops = typeof agent.hops === 'number' && Number.isSafeInteger(agent.hops) && agent.hops >= 0 ? { hops: agent.hops } : {}
    const body = agent.body
    const validBody = typeof body === 'object' && body !== null && [body.head, body.tail].every((length) => Number.isSafeInteger(length) && length >= 0)
    const words = validBody ? { body: { head: body.head, tail: body.tail } } : {}
    // A sender on another computer: its computer, its ids there and its title, kept as they were written.
    const from = agent.from as Partial<NonNullable<AgentOrigin['from']>> | undefined
    const bot = originBot(agent.bot)
    const asOwner = bot && agent.asOwner === true ? { asOwner: true as const } : {}
    if (from && typeof from === 'object') {
      const fields = [from.node, from.thread, from.run] as unknown[]
      if (!fields.every((value) => typeof value === 'string' && value) || typeof from.title !== 'string') return undefined
      return { kind: 'agent', from: { node: from.node!, ...(isComputerId(from.computer) ? { computer: from.computer } : {}), thread: from.thread!, run: from.run!, title: from.title, ...(typeof from.webhookRooted === 'boolean' ? { webhookRooted: from.webhookRooted } : {}) }, ...hops, ...words, ...(bot ? { bot } : {}) }
    }
    if (typeof agent.threadId !== 'string' || !agent.threadId || typeof agent.runId !== 'string' || !agent.runId) return undefined
    return {
      kind: 'agent',
      threadId: agent.threadId,
      runId: agent.runId,
      ...hops,
      ...(typeof agent.chain === 'string' && agent.chain ? { chain: agent.chain } : {}),
      ...words,
      ...(typeof agent.title === 'string' && agent.title ? { title: agent.title } : {}),
      ...(bot ? { bot } : {}),
      ...asOwner
    }
  }
  const origin = raw as Partial<Extract<NonNullable<QueuedMessage['origin']>, { kind: 'schedule' }>>
  if (origin.kind !== 'schedule') return undefined
  if (typeof origin.jobId !== 'string' || !origin.jobId || typeof origin.occurrenceKey !== 'string' || !origin.occurrenceKey) return undefined
  const selection = origin.selection
  const validSelection = selection !== undefined && typeof selection === 'object' && selection !== null
    && typeof selection.llmProvider === 'string' && typeof selection.model === 'string'
    && (selection.instanceId === undefined || typeof selection.instanceId === 'string')
  return {
    kind: 'schedule',
    jobId: origin.jobId,
    occurrenceKey: origin.occurrenceKey,
    ...(typeof origin.jobName === 'string' && origin.jobName ? { jobName: origin.jobName } : {}),
    ...(validSelection ? { selection: structuredClone(selection) } : {})
  }
}

/** The mode a message or a turn was saved with before its thread alone had one. */
export function savedModeOf(saved: unknown): PermissionMode | undefined {
  const mode = (saved as { permissionMode?: unknown } | null | undefined)?.permissionMode
  return isPermissionMode(mode) ? mode : undefined
}

/** Normalize and clone a durable queue snapshot (drops invalid entries). */
export function normalizeQueuedMessages(raw: unknown, threadId?: string): QueuedMessage[] {
  if (!Array.isArray(raw)) return []
  const out: QueuedMessage[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Partial<QueuedMessage>
    if (typeof item.id !== 'string' || !item.id.trim()) continue
    if (typeof item.threadId !== 'string' || !item.threadId.trim()) continue
    if (threadId && item.threadId !== threadId) continue
    if (typeof item.content !== 'string') continue
    if (item.workflowInvocationId !== undefined && (typeof item.workflowInvocationId !== 'string' || !WORKFLOW_UUID_PATTERN.test(item.workflowInvocationId) || item.intent === 'steer')) throw new QueueValidationError('Invalid workflow queue receipt; refusing ordinary prompt fallback')
    const intent: QueuedMessageIntent =
      item.intent === 'steer' || item.intent === 'normal' ? item.intent : 'normal'
    const recognizedState: QueuedMessageState | null =
      item.state === 'pending' ||
      item.state === 'steering' ||
      item.state === 'claimed' ||
      item.state === 'uncertain' ||
      item.state === 'drained' ||
      item.state === 'removed'
        ? item.state
        : null
    // Never silently coerce a recognized claimed item (or any known terminal state).
    // Unknown/missing state defaults to pending for legacy rows only.
    if (recognizedState === 'drained' || recognizedState === 'removed') continue
    const state: QueuedMessageState = recognizedState ?? 'pending'
    const claim = state === 'claimed' ? normalizeClaim(item.claim) : undefined
    const origin = normalizeOrigin(item.origin)
    const inboxIds = Array.isArray(item.inboxIds) && item.inboxIds.length && item.inboxIds.every((id) => typeof id === 'string') ? item.inboxIds : undefined
    const subagentNotice = Array.isArray(item.subagentNotice) && item.subagentNotice.length ? item.subagentNotice : undefined
    const settleNotice = readSettleNotice(item.settleNotice)
    const internal = item.internal === true || Boolean(inboxIds || subagentNotice || settleNotice)
    out.push({
      id: item.id,
      threadId: item.threadId,
      starter: readStarter(item.starter),
      content: item.content,
      workflowInvocationId: item.workflowInvocationId,
      mode: item.mode !== undefined ? normalizeChatMode(item.mode) : undefined,
      images: Array.isArray(item.images) ? item.images : undefined,
      enqueuedAt:
        typeof item.enqueuedAt === 'string' && item.enqueuedAt
          ? item.enqueuedAt
          : new Date().toISOString(),
      order: typeof item.order === 'number' && Number.isFinite(item.order) ? item.order : out.length,
      intent,
      state,
      claim,
      source: typeof item.source === 'string' ? item.source : undefined,
      ...(typeof item.clientRequestId === 'string' && item.clientRequestId ? { clientRequestId: item.clientRequestId } : {}),
      internal: internal ? true : undefined,
      ...(typeof item.runId === 'string' && item.runId ? { runId: item.runId } : {}),
      ...(typeof item.taskRunId === 'string' && item.taskRunId ? { taskRunId: item.taskRunId } : {}),
      ...(typeof item.continuationOfRunId === 'string' && item.continuationOfRunId ? { continuationOfRunId: item.continuationOfRunId } : {}),
      ...(item.agentFirst === true ? { agentFirst: true as const } : {}),
      ...(inboxIds ? { inboxIds } : {}),
      ...(subagentNotice ? { subagentNotice } : {}),
      ...(settleNotice ? { settleNotice } : {}),
      ...(typeof item.settleHops === 'number' && Number.isSafeInteger(item.settleHops) && item.settleHops >= 0 ? { settleHops: item.settleHops } : {}),
      ...(typeof item.settleChain === 'string' && item.settleChain ? { settleChain: item.settleChain } : {}),
      ...(Array.isArray(item.settleRuns) && item.settleRuns.every((run) => typeof run === 'string') ? { settleRuns: item.settleRuns } : {}),
      ...(item.heldNotice === true && state === 'pending' ? { heldNotice: true as const } : {}),
      ...(typeof item.stopGeneration === 'number' && Number.isSafeInteger(item.stopGeneration) && item.stopGeneration >= 0 ? { stopGeneration: item.stopGeneration } : {}),
      ...(item.heldAfterStop === true ? { heldAfterStop: true as const } : {}),
      ...(item.heldAfterStop === true && item.heldForChangedHistory === true ? { heldForChangedHistory: true as const } : {}),
      ...(item.keepsStopHold === true ? { keepsStopHold: true as const } : {}),
      ...(item.sentNow === true ? { sentNow: true as const } : {}),
      ...(item.localSender === true ? { localSender: true as const } : {}),
      ...(item.spoken === true ? { spoken: true as const } : {}),
      ...(typeof item.sentFrom?.node === 'string' && item.sentFrom.node ? { sentFrom: { node: item.sentFrom.node } } : {}),
      // Only a steer is bound to a run, whoever owns it now (waiting, handed to the provider, or uncertain).
      ...(intent === 'steer' && typeof item.steerRunId === 'string' && item.steerRunId ? { steerRunId: item.steerRunId } : {}),
      ...(intent === 'steer' && typeof item.inboxEffectId === 'string' && item.inboxEffectId ? { inboxEffectId: item.inboxEffectId } : {}),
      ...(origin ? { origin } : {}),
      // Only on a row from before a mode was its thread's alone: read once, as the profile starts (`savedModeOf`).
      ...(savedModeOf(item) ? { permissionMode: savedModeOf(item) } : {})
    })
  }
  return sortQueue(out)
}

export function sortQueue(items: QueuedMessage[]): QueuedMessage[] {
  return [...items].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order
    return a.enqueuedAt.localeCompare(b.enqueuedAt) || a.id.localeCompare(b.id)
  })
}

/** User-mutable pending work only — claimed items are excluded. */
export function listPendingQueue(items: QueuedMessage[]): QueuedMessage[] {
  return sortQueue(items.filter((item) => item.state === 'pending' || item.state === 'steering'))
}

/**
 * The single visible-queue projection shared by desktop and remote surfaces: non-internal messages that wait
 * (pending, or a steer a live turn has not taken), steers the turn's provider has and has not read yet (`claimed`),
 * and messages whose delivery is uncertain. What the provider has comes first: it is read before anything that waits.
 */
export function listVisibleQueue(items: QueuedMessage[]): QueuedMessage[] {
  const handed = (item: QueuedMessage): boolean => item.intent === 'steer' && item.state === 'claimed'
  const visible = sortQueue(items.filter((item) => !item.internal && (item.state === 'pending' || item.state === 'steering' || item.state === 'uncertain' || handed(item))))
  return [...visible.filter(handed), ...visible.filter((item) => !handed(item))]
}

/**
 * The waiting messages that start a turn, in the order they run: the next turn takes the first. A held settle notice
 * starts none by itself (`QueuedMessage.heldNotice`), nor does a message a Stop holds (`heldAfterStop`): it is passed over.
 */
export function listTurnMessages(items: QueuedMessage[]): QueuedMessage[] {
  return sortQueue(items.filter((item) => item.intent === 'normal' && item.state === 'pending' && !item.heldNotice && !item.heldAfterStop))
}

/**
 * Whether the queue goes on by itself, so a thread with no turn yet still works: a message that starts a turn
 * (`listTurnMessages`), one just taken for the turn that is being set up, or a steer that a live turn or the next one
 * reads. Not one that waits for a person: held by a Stop, of unknown delivery, or, unless sent with Send now, behind a
 * message kept for Retry (`failure`).
 */
export function queueGoesOn(items: QueuedMessage[], failure?: ThreadSetupFailure): boolean {
  if (items.some((item) => item.state === 'claimed' && !item.heldAfterStop)) return true
  const next = listTurnMessages(items)
  if (failure?.retryable && !failure.passed) return Boolean(next[0]?.sentNow)
  return next.length > 0 || items.some((item) => item.state === 'steering' && !item.heldAfterStop)
}

/** Claimed normal items still reserved by an owner. */
export function listClaimedQueue(items: QueuedMessage[]): QueuedMessage[] {
  return sortQueue(items.filter((item) => item.state === 'claimed'))
}

export function enqueueMessage(
  items: QueuedMessage[],
  input: EnqueueMessageInput
): { items: QueuedMessage[]; item: QueuedMessage } {
  const content = input.content.trim()
  if (!content && !(input.images && input.images.length > 0)) {
    throw new QueueValidationError('Queued message content is required.')
  }
  if (!input.threadId.trim()) {
    throw new QueueValidationError('threadId is required.')
  }

  if (input.workflowInvocationId) {
    if (!WORKFLOW_UUID_PATTERN.test(input.workflowInvocationId) || input.intent === 'steer') throw new QueueValidationError('Workflow commands cannot become steering input')
    const existing = items.find((item) => item.workflowInvocationId === input.workflowInvocationId)
    if (existing) {
      if (existing.threadId !== input.threadId || existing.content !== input.content) throw new QueueValidationError('Workflow queue identity conflict')
      return { items, item: existing }
    }
  }

  if (input.id) {
    const existing = items.find((item) => item.id === input.id)
    if (existing) return { items, item: existing }
  }

  const item: QueuedMessage = {
    id: input.id || uuidv4(),
    threadId: input.threadId,
    starter: input.starter,
    content: input.content,
    workflowInvocationId: input.workflowInvocationId,
    mode: input.mode !== undefined ? normalizeChatMode(input.mode) : undefined,
    images: input.images?.filter((img) => img.data && img.mimeType),
    enqueuedAt: new Date().toISOString(),
    order: input.atFront ? 0 : nextOrder(items),
    intent: input.intent ?? 'normal',
    // A steer bound to a run waits for that run's turn to take it.
    state: input.intent === 'steer' && input.steerRunId ? 'steering' : 'pending',
    source: input.source,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    ...(input.intent === 'steer' && input.steerRunId ? { steerRunId: input.steerRunId } : {}),
    ...(input.intent === 'steer' && input.inboxEffectId ? { inboxEffectId: input.inboxEffectId } : {}),
    internal: input.internal === true || Boolean(input.inboxIds?.length || input.subagentNotice?.length || input.settleNotice?.length) ? true : undefined,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.continuationOfRunId ? { continuationOfRunId: input.continuationOfRunId } : {}),
    ...(input.agentFirst ? { agentFirst: true as const } : {}),
    ...(input.inboxIds?.length ? { inboxIds: input.inboxIds } : {}),
    ...(input.subagentNotice?.length ? { subagentNotice: input.subagentNotice } : {}),
    ...(input.settleNotice?.length ? { settleNotice: input.settleNotice, settleHops: input.settleHops ?? 0, ...(input.settleChain ? { settleChain: input.settleChain } : {}), ...(input.settleRuns ? { settleRuns: input.settleRuns } : {}) } : {}),
    ...(input.settleNotice?.length && input.heldNotice ? { heldNotice: true as const } : {}),
    ...(input.stopGeneration !== undefined ? { stopGeneration: input.stopGeneration } : {}),
    ...(input.sentFrom ? { sentFrom: input.sentFrom } : {}),
    ...(input.localSender === true ? { localSender: true as const } : {}),
    ...(input.spoken === true ? { spoken: true as const } : {}),
    ...(input.origin ? { origin: input.origin } : {})
  }

  return input.atFront && !input.agentFirst ? insertAtFront(items, item) : insertQueuedMessage(items, item)
}

/**
 * Inserts a prepared item at the time it reaches the queue, preserving the order of messages sent to the same turn. An
 * agent's message that goes first takes its place there (`insertAgentFirst`). A steer goes behind the ones that wait for
 * the same run and behind the agents' messages that go first, whatever place their inserts gave them.
 */
export function insertQueuedMessage(items: QueuedMessage[], saved: QueuedMessage): { items: QueuedMessage[]; item: QueuedMessage } {
  if (saved.agentFirst) return insertAgentFirst(items, saved)
  const ahead = saved.steerRunId
    ? listPendingQueue(items).filter((entry) => entry.steerRunId === saved.steerRunId || (entry.agentFirst && !entry.heldAfterStop)).at(-1)
    : undefined
  if (ahead && ahead.order >= saved.order) return insertAfter(items, saved, ahead)
  const next = sortQueue([...items, saved])
  return { items: next, item: saved }
}

export function removeQueuedMessage(
  items: QueuedMessage[],
  id: string
): { items: QueuedMessage[]; removed: QueuedMessage | null } {
  const index = items.findIndex((item) => item.id === id)
  if (index === -1) return { items, removed: null }
  const removed = items[index]
  // Claimed and internal items are not user-mutable pending work; an uncertain one is resolved only explicitly
  // (`MessageQueue.resolveUncertain`).
  if (removed.state === 'claimed' || removed.state === 'uncertain' || removed.internal) {
    return { items, removed: null }
  }
  return {
    items: items.filter((item) => item.id !== id),
    removed
  }
}

/** The order slots of `pending`, each its own: a steer offered to a turn can share one with a waiting message. */
function slotsOf(pending: QueuedMessage[]): number[] {
  let last = -Infinity
  return pending.map((item) => (last = Math.max(item.order, last + 1)))
}

/**
 * Reorder pending queue items. `orderedIds` must be a permutation of the current
 * pending item ids. Claimed items keep their original order values.
 * Pending items are reassigned across the existing pending order slots so claimed
 * orders (including 0) never collide with a renumbered pending head.
 */
export function reorderQueuedMessages(
  items: QueuedMessage[],
  orderedIds: string[]
): QueuedMessage[] {
  const pending = listPendingQueue(items).filter((item) => !item.internal)
  const pendingIds = pending.map((item) => item.id)

  if (orderedIds.length !== pendingIds.length || new Set(orderedIds).size !== orderedIds.length) {
    throw new QueueValidationError(
      'Reorder requires a permutation of all pending queue item ids (no missing, extra, or duplicates).'
    )
  }
  for (const id of orderedIds) {
    if (!pendingIds.includes(id)) {
      throw new QueueValidationError(`Unknown queue item id in reorder: ${id}`)
    }
  }

  // Only the id→slot assignment changes.
  const orderSlots = slotsOf(pending)
  const byId = new Map(pending.map((item) => [item.id, item]))
  const reordered = orderedIds.map((id, index) => ({
    ...byId.get(id)!,
    order: orderSlots[index]!
  }))
  // Everything that is not reordered pending work keeps its slot: claimed, internal and uncertain items alike.
  const preserved = items.filter((item) => !byId.has(item.id))
  return sortQueue([...preserved, ...reordered])
}

/**
 * A reorder someone chose (`reorderQueuedMessages`). An agent's message they moved back stays there as an ordinary one:
 * agents' messages that come later still go first, instead of behind it.
 */
export function reorderByHand(items: QueuedMessage[], orderedIds: string[]): QueuedMessage[] {
  const next = reorderQueuedMessages(items, orderedIds)
  const before = listPendingQueue(items).filter((item) => !item.internal).map((item) => item.id)
  const at = before.findIndex((id, index) => id !== orderedIds[index])
  if (at === -1) return next
  // One move explains the change when both orders agree without the moved message. Two neighbours swapped read as the
  // later one moved up.
  const explains = (id: string): boolean => before.filter((entry) => entry !== id).every((entry, index) => entry === orderedIds.filter((other) => other !== id)[index])
  const moved = before[at]!
  if (!explains(moved) || explains(orderedIds[at]!)) return next
  return next.map((item) => (item.id === moved ? withoutAgentFirst(item) : item))
}

function withoutAgentFirst(item: QueuedMessage): QueuedMessage {
  const { agentFirst: _agentFirst, ...rest } = item
  return rest
}

/** What changes in an edit of a queued message; a field left out stays as it is. */
export interface QueuedMessagePatch {
  content?: string
  mode?: ChatMode
  /** Who the edited text is from: set when an agent wrote it, so the item never passes for a person's; null when a person rewrote an agent's message and it is theirs now. */
  origin?: AgentOrigin | null
  /** The edited text has no known sender. */
  clearSender?: true
  /** The devices the message comes from now. */
  starter: Starter
  /** The computer the edit came from: the text is theirs now. */
  sentFrom?: QueuedMessage['sentFrom']
  /**
   * The item no longer owns the queued run it had (the caller cancels it): the run was made for the earlier
   * sender, and the item gets a fresh one, with the new sender's count, when it drains.
   */
  dropRun?: boolean
}

/**
 * Why a queued item cannot be edited, or undefined when it can. A message that is already steering a live
 * turn, one a turn has claimed, an internal one, a workflow command and one that delivers subagent results
 * (rebuilt when it runs) are not text to edit.
 */
export function editRefusal(item: QueuedMessage): string | undefined {
  if (item.internal) return `Queue item ${item.id} is internal.`
  if (item.workflowInvocationId) return 'A workflow command cannot be edited.'
  if (item.state === 'claimed') return `Queue item ${item.id} already started and can no longer be edited.`
  if (item.state !== 'pending' && item.state !== 'steering') return `Queue item ${item.id} is not pending.`
  return undefined
}

/**
 * Edit a pending queue item in place: its place in the order, id, images and state stay. Idempotent: an edit
 * that is already in effect changes nothing, which a recovered journal entry relies on.
 */
export function editQueuedMessage(
  items: QueuedMessage[],
  id: string,
  patch: QueuedMessagePatch
): { items: QueuedMessage[]; item: QueuedMessage } {
  const index = items.findIndex((entry) => entry.id === id)
  if (index === -1) throw new QueueConflictError('queue_item_not_found', `Queue item ${id} is not in the queue.`, { itemId: id })
  const current = items[index]
  if (current.state === 'steering') throw new QueueConflictError('item_steering', `Queue item ${id} is already steering the running turn; its text can no longer be edited.`, { itemId: id })
  const refusal = editRefusal(current)
  if (refusal) throw new QueueValidationError(refusal)
  let content = current.content
  if (patch.content !== undefined) {
    // Even older editors see only the words. Restore the owner's note only for the same quote paragraphs.
    const original = splitQuoteNote(current.content)
    content = withoutQuoteSourcesNote(patch.content).trim()
    if (original.note && content.length + original.note.length + 2 <= MMS_PROTOCOL_MAX_TEXT_LENGTH &&
        JSON.stringify(sentQuotesOf(original.text)) === JSON.stringify(sentQuotesOf(content))) {
      const body = appendedAttachedFilesMarker(content)?.text ?? content
      content = body + '\n\n' + original.note + content.slice(body.length)
    }
    if (!content && !(current.images && current.images.length > 0)) throw new QueueValidationError('Queued message content is required.')
  }
  const { localSender: _localSender, sentFrom: _sentFrom, ...anonymous } = current
  const original = patch.clearSender ? anonymous : current
  const { runId: _runId, ...withoutRun } = original
  const { origin: _origin, ...withoutOrigin } = patch.dropRun ? withoutRun : original
  const item: QueuedMessage = {
    ...(patch.origin === null ? withoutOrigin : patch.dropRun ? withoutRun : original),
    content,
    starter: patch.starter,
    ...(patch.mode !== undefined ? { mode: normalizeChatMode(patch.mode) } : {}),
    ...(patch.origin ? { origin: patch.origin } : {}),
    ...(patch.sentFrom ? { sentFrom: patch.sentFrom } : {})
  }
  // The new words were not said.
  if (content !== current.content) delete item.spoken
  // A person rewrote it: it is theirs, in the same place.
  if (patch.origin === null) delete item.agentFirst
  // An agent's words were not sent with Send now.
  if (patch.origin) delete item.sentNow
  const next = [...items]
  next[index] = item
  return { items: sortQueue(next), item }
}

/**
 * Promote a pending normal queue item to steer intent for a run. `steerRunId` binds the promotion to the run it was
 * checked against (its turn takes it once it runs).
 * A Stop holds it no more, also when that run hands it back.
 */
export function promoteQueuedMessageToSteer(
  items: QueuedMessage[],
  id: string,
  bind?: { steerRunId?: string }
): { items: QueuedMessage[]; item: QueuedMessage } {
  const index = items.findIndex((entry) => entry.id === id)
  if (index === -1) {
    throw new QueueValidationError(`Queue item not found: ${id}`)
  }
  const current = items[index]
  if (current.workflowInvocationId) throw new QueueValidationError('A workflow command cannot be promoted to steering input')
  if (current.internal) {
    throw new QueueValidationError(`Queue item ${id} is internal.`)
  }
  if (current.state !== 'pending' && current.state !== 'steering') {
    throw new QueueValidationError(`Queue item ${id} is not pending.`)
  }
  const { heldAfterStop: _held, heldForChangedHistory: _person, ...sent } = current
  const item: QueuedMessage = {
    ...sent,
    intent: 'steer',
    state: 'steering',
    claim: undefined,
    ...(bind?.steerRunId ? { steerRunId: bind.steerRunId } : {})
  }
  const next = [...items]
  next[index] = item
  return { items: sortQueue(next), item }
}

/**
 * Atomically claim the next normal pending item for execution.
 * Preserves original FIFO order; does not remove the item.
 */
export function claimNextNormal(
  items: QueuedMessage[],
  owner: ClaimOwnerInput
): { items: QueuedMessage[]; claimed: QueuedMessage | null } {
  const [next] = listTurnMessages(items)
  if (!next) return { items: sortQueue(items), claimed: null }

  const claim: QueuedMessageClaim = {
    ownerPid: owner.ownerPid,
    ownerToken: owner.ownerToken,
    claimedAt: owner.claimedAt ?? new Date().toISOString(),
    source: owner.source
  }
  const claimed: QueuedMessage = {
    ...next,
    state: 'claimed',
    claim
  }
  return {
    items: sortQueue(items.map((item) => (item.id === next.id ? claimed : item))),
    claimed
  }
}

/**
 * Release a claim back to pending at its original order.
 * When `ownerToken` is provided it must exactly match claim metadata; a claimed
 * item missing claim metadata cannot pass an ownership-checked release.
 */
export function releaseClaim(
  items: QueuedMessage[],
  id: string,
  opts?: { ownerToken?: string }
): { items: QueuedMessage[]; released: QueuedMessage | null } {
  const index = items.findIndex((item) => item.id === id)
  if (index === -1) return { items, released: null }
  const current = items[index]
  if (current.state !== 'claimed') return { items, released: null }
  if (opts?.ownerToken !== undefined) {
    if (!current.claim || current.claim.ownerToken !== opts.ownerToken) {
      return { items, released: null }
    }
  }
  const released: QueuedMessage = {
    ...current,
    state: 'pending',
    claim: undefined
  }
  const next = [...items]
  next[index] = released
  return { items: sortQueue(next), released }
}

/**
 * Acknowledge/complete a claim after durable transcript acceptance — removes the item.
 * When `ownerToken` is provided it must exactly match claim metadata; a claimed
 * item missing claim metadata cannot pass an ownership-checked complete.
 */
export function completeClaim(
  items: QueuedMessage[],
  id: string,
  opts?: { ownerToken?: string }
): { items: QueuedMessage[]; completed: QueuedMessage | null } {
  const index = items.findIndex((item) => item.id === id)
  if (index === -1) return { items, completed: null }
  const current = items[index]
  if (current.state !== 'claimed') return { items, completed: null }
  if (opts?.ownerToken !== undefined) {
    if (!current.claim || current.claim.ownerToken !== opts.ownerToken) {
      return { items, completed: null }
    }
  }
  return {
    items: items.filter((item) => item.id !== id),
    completed: current
  }
}

/**
 * Drop the named steer items once the model has them (their text and ids are saved). Only the named ones go: an empty
 * list drops nothing, so a steer no turn has read yet is never dropped by a caller that had none to name.
 */
export function dropSteerItems(items: QueuedMessage[], ids: readonly string[]): QueuedMessage[] {
  if (ids.length === 0) return items
  const drop = new Set(ids)
  return items.filter((item) => !(item.intent === 'steer' && item.state !== 'uncertain' && drop.has(item.id)))
}

/**
 * Recover steer intents that arrived after the active turn's final steer boundary: they become pending
 * messages again and run as turns of their own. `ids` limits it to those items; a demoted item keeps its
 * origin and mode but is no longer bound to a run.
 *
 * `toFront`: the steers were sent now (Send now, a typed steer) and the turn ended before it read them, so they
 * go next: ahead of every other pending item, in their own order, behind only a paused run's continue message and the
 * agents' messages at the front of the queue. An agent's message among them goes behind the agents' messages that came
 * before it, or first. One marked `sentNow` goes ahead of the agents' messages too, since only there it passes a message
 * kept for Retry. Without `toFront` a demoted item keeps its place.
 */
export function demoteSteerItems(items: QueuedMessage[], ids?: readonly string[], opts?: { toFront?: boolean }): QueuedMessage[] {
  const only = ids ? new Set(ids) : undefined
  const demotedIds = new Set<string>()
  const demoted = sortQueue(
    items.map((item) => {
      // Only waiting steers: a claimed one is in flight, and an uncertain one waits for a person's resend or dismiss.
      if (item.intent !== 'steer' || (item.state !== 'pending' && item.state !== 'steering') || (only && !only.has(item.id))) return item
      const { steerRunId: _steerRunId, inboxEffectId: _inboxEffectId, ...rest } = item
      demotedIds.add(item.id)
      return { ...rest, intent: 'normal' as const, state: 'pending' as const, claim: undefined }
    })
  )
  if (!opts?.toFront || demotedIds.size === 0) return demoted
  // The pending items take the same order slots in a new sequence; claimed items keep theirs.
  const pending = listPendingQueue(demoted)
  const front = pending.filter((item) => demotedIds.has(item.id))
  if (front.length === 0) return demoted
  const continuations = pending.filter((item) => item.continuationOfRunId && !front.includes(item))
  const sequence = pending.filter((item) => !front.includes(item) && !continuations.includes(item))
  const sentNow = front.filter((item) => item.sentNow)
  const others = sequence.findIndex((item) => !item.sentNow)
  sentNow.push(...sequence.splice(0, others === -1 ? sequence.length : others))
  const lead = sequence.findIndex((item) => !item.agentFirst)
  sequence.splice(lead === -1 ? sequence.length : lead, 0, ...front.filter((item) => !item.sentNow && !item.agentFirst))
  for (const item of front.filter((entry) => !entry.sentNow && entry.agentFirst))
    sequence.splice(sequence.map((entry) => entry.agentFirst === true && pending.indexOf(entry) < pending.indexOf(item)).lastIndexOf(true) + 1, 0, item)
  sequence.unshift(...continuations, ...sentNow)
  const slots = slotsOf(pending)
  const placed = new Map(sequence.map((item, index) => [item.id, { ...item, order: slots[index]! }]))
  return sortQueue(demoted.map((item) => placed.get(item.id) ?? item))
}

/**
 * A Stop holds the queue: every item still waiting (pending, or steering into the stopped turn and about to be
 * handed back) is marked `heldAfterStop`, so a restart leaves them for the person too. So is the message the stopped
 * turn has claimed and not read yet: given back, it waits with the rest. `only` limits it to the items it accepts.
 */
export function holdQueueAfterStop(items: QueuedMessage[], only?: (item: QueuedMessage) => boolean): QueuedMessage[] {
  const holds = (item: QueuedMessage): boolean => !item.heldAfterStop && (!only || only(item)) &&
    (item.state === 'pending' || item.state === 'steering' || (item.state === 'claimed' && item.intent === 'normal'))
  return items.some(holds) ? items.map((item) => (holds(item) ? heldByStop(item) : item)) : items
}

/** `item` held by a Stop, which also ends a Send now it had. */
export function heldByStop(item: QueuedMessage): QueuedMessage {
  const { sentNow: _sent, keepsStopHold: _keeps, ...rest } = item
  return { ...rest, heldAfterStop: true }
}

/** The item `id` was sent with Send now. */
export function markSentNow(items: QueuedMessage[], id: string): QueuedMessage[] {
  return items.map((item) => (item.id === id ? { ...item, sentNow: true as const } : item))
}

/** What a Stop holds goes behind what it does not, each in its own order. */
export function orderAfterStop(items: QueuedMessage[]): QueuedMessage[] {
  const pending = listPendingQueue(items).filter((item) => !item.internal)
  return reorderQueuedMessages(items, [...pending.filter((item) => !item.heldAfterStop), ...pending.filter((item) => item.heldAfterStop)].map((item) => item.id))
}

/**
 * The queue goes on (a turn of the thread starts): no item is held by a Stop any more, and what was held runs last. Not
 * what was written for a conversation that has changed since (`heldForChangedHistory`): only the person sends that.
 */
export function releaseStopHold(items: QueuedMessage[]): QueuedMessage[] {
  const lifted = new Set(items.filter((item) => item.heldAfterStop && !item.heldForChangedHistory).map((item) => item.id))
  return lifted.size ? liftStopHold(orderAfterStop(items), lifted) : items
}

/** How the run of a message `holdForChangedHistory` held ends: read by whoever waits for it (an agent, a scheduled job). */
export const HELD_BACK_ERROR = 'Held back: the conversation changed while the message waited (an edited prompt, another version, Undo, Redo or /clear). It stays in the queue and runs only when a person sends it.'

/**
 * The thread's conversation changes under what waits in the queue (an edited prompt, another version, Undo, Redo,
 * `/clear`): a message that waits for the person (held by a Stop, or behind a message kept for Retry, `failure`) keeps
 * waiting for them, also once a turn starts. It gives up its queued run, which would otherwise wait with it for good; Send
 * now makes a new one. Internal items have no Send now, so they go on with the next turn as before.
 */
export function holdForChangedHistory(items: QueuedMessage[], failure?: ThreadSetupFailure): QueuedMessage[] {
  const behindRetry = failure?.retryable === true && !failure.passed
  const holds = (item: QueuedMessage): boolean => !item.internal && !item.heldForChangedHistory && item.state === 'pending' &&
    (item.heldAfterStop === true || (behindRetry && !item.sentNow))
  if (!items.some(holds)) return items
  return items.map((item) => {
    if (!holds(item)) return item
    const { runId: _runId, ...waiting } = heldByStop(item)
    return { ...waiting, heldForChangedHistory: true as const }
  })
}

/** A Stop holds the items `ids` no longer; the rest it still does. */
export function liftStopHold(items: QueuedMessage[], ids: ReadonlySet<string>): QueuedMessage[] {
  return items.map((item) => {
    if (!item.heldAfterStop || !ids.has(item.id)) return item
    const { heldAfterStop: _held, heldForChangedHistory: _person, ...rest } = item
    return rest
  })
}

/** A settle notice to deliver through a thread's queue (`mergeSettleNotice`). */
export interface SettleNoticeInput {
  threadId: string
  /** Who started the work the notice is about. */
  starter: Starter
  item: SettleNoticeItem
  /** What the model reads for this notice. */
  text: string
  /** The watched run's count of agent messages in a row. */
  hops: number
  /** The chain of the message sent with notify. */
  chain?: string
  /** The run that sent it. */
  runId?: string
  mode?: ChatMode
  /** It must not start a turn by itself (`QueuedMessage.heldNotice`). */
  held: boolean
}

/** The key of a notice: one watch writes each event once. */
function settleKey(item: Pick<SettleNoticeItem, 'watchId' | 'event'>): string {
  return `${item.watchId}:${item.event}`
}

/** Whether the queue already carries the notice (a delivery repeated after a restart). */
export function queueHasSettleNotice(items: readonly QueuedMessage[], item: Pick<SettleNoticeItem, 'watchId' | 'event'>): boolean {
  const key = settleKey(item)
  return items.some((entry) => entry.settleNotice?.some((notice) => settleKey(notice) === key))
}

/**
 * Puts a settle notice in a thread's queue. Notices of work from the same devices (`same`) that arrive while one waits are
 * delivered as one: a notice joins the waiting notice item (pending, not yet claimed), whose turn then carries the larger count of agent messages in a row,
 * and which is held only while every notice in it is. Otherwise the notice is an item of its own at the back of the
 * queue. A notice the queue already carries changes nothing. `merged` is the item that carries it.
 */
export function mergeSettleNotice(items: QueuedMessage[], input: SettleNoticeInput, same: (a: Starter, b: Starter) => boolean): { items: QueuedMessage[]; item: QueuedMessage; changed: boolean } {
  const key = settleKey(input.item)
  const carrying = items.find((entry) => entry.settleNotice?.some((notice) => settleKey(notice) === key))
  if (carrying) return { items, item: carrying, changed: false }
  const waiting = items.find((entry) => entry.settleNotice?.length && entry.state === 'pending' && entry.intent === 'normal' && same(entry.starter, input.starter))
  if (!waiting) {
    const made = enqueueMessage(items, {
      threadId: input.threadId,
      starter: input.starter,
      content: input.text,
      mode: input.mode,
      source: SETTLE_NOTICE_SOURCE,
      internal: true,
      settleNotice: [input.item],
      settleHops: input.hops,
      ...(input.chain ? { settleChain: input.chain } : {}),
      ...(input.runId ? { settleRuns: [input.runId] } : {}),
      heldNotice: input.held
    })
    return { ...made, changed: true }
  }
  const { heldNotice: _held, ...rest } = waiting
  const joined: QueuedMessage = {
    ...rest,
    content: `${waiting.content}\n\n${input.text}`,
    internal: true,
    settleNotice: [...(waiting.settleNotice ?? []), input.item],
    settleHops: Math.max(waiting.settleHops ?? 0, input.hops),
    // Notices that meet run as one turn, in the chain of the first, which carries on every run they come from.
    ...(waiting.settleChain ?? input.chain ? { settleChain: waiting.settleChain ?? input.chain } : {}),
    ...(input.runId ? { settleRuns: [...new Set([...(waiting.settleRuns ?? []), input.runId])] } : {}),
    ...(waiting.heldNotice && input.held ? { heldNotice: true as const } : {})
  }
  return { items: items.map((entry) => (entry.id === waiting.id ? joined : entry)), item: joined, changed: true }
}

/** The source of a queue item, and of the turn it starts, that delivers settle notices. */
export const SETTLE_NOTICE_SOURCE = 'thread-notice'

/** Held settle notices go on: each runs after the turn that is starting, as a turn of its own. */
export function releaseHeldNotices(items: QueuedMessage[]): QueuedMessage[] {
  if (!items.some((item) => item.heldNotice)) return items
  return items.map((item) => {
    if (!item.heldNotice) return item
    const { heldNotice: _held, ...rest } = item
    return rest
  })
}

/** Takes the held settle notices out of the queue: their texts and what is left (`continue_subagent` carries them). */
export function takeHeldNotices(items: QueuedMessage[]): { items: QueuedMessage[]; taken: QueuedMessage[] } {
  const taken = items.filter((item) => item.heldNotice && item.state === 'pending')
  if (taken.length === 0) return { items, taken }
  return { items: items.filter((item) => !taken.includes(item)), taken }
}

/**
 * Clear user-mutable pending work only.
 * Claimed entries are always retained so in-flight ownership is not clobbered, and uncertain ones wait for a person's
 * explicit resend or dismiss.
 */
export function clearPendingQueue(items: QueuedMessage[]): QueuedMessage[] {
  return sortQueue(items.filter((item) => item.state === 'claimed' || item.state === 'uncertain' || item.internal))
}
