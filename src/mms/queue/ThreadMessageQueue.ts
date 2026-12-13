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
  QueuedMessageState
} from '../../shared/types'
import { normalizeChatMode } from '../../shared/chatMode'
import { normalizeBotLook } from '../../shared/bots/personal/look'
import { isPermissionMode, type PermissionMode } from '../../shared/permissionMode'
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
  /** The paused run this item continues (`QueuedMessage.continuationOfRunId`). */
  continuationOfRunId?: string
  threadId: string
  content: string
  workflowInvocationId?: string
  mode?: ChatMode
  images?: ChatImageAttachment[]
  intent?: QueuedMessageIntent
  source?: string
  /** The sender's id for the send that queued it (`QueuedMessage.clientRequestId`). */
  clientRequestId?: string
  steerOnStart?: QueuedMessage['steerOnStart']
  internal?: boolean
  runId?: string
  inboxIds?: string[]
  subagentNotice?: QueuedMessage['subagentNotice']
  settleNotice?: SettleNoticeItem[]
  settleHops?: number
  settleChain?: string
  heldNotice?: boolean
  stopGeneration?: number
  permissionMode?: PermissionMode
  origin?: QueuedMessage['origin']
  sentFrom?: QueuedMessage['sentFrom']
  localSender?: true
  /** Queued because the thread's lease was held (`QueuedMessage.waitsForLease`). */
  waitsForLease?: boolean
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
  | 'ceiling_exceeded'
  | 'questions_pending'
  | 'run_not_ready'
  | 'item_started'
  | 'request_conflict'
  | 'command_failed'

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
  ceiling_exceeded: 'This reply runs with more access than this device may give it, so your message stays in the queue and runs as its own turn.',
  queue_item_not_found: 'That message is no longer in the queue.',
  item_steering: 'That message is already on its way into the reply.',
  item_started: 'That message has already started.'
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
      item.permissionMode ?? null,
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

/** One slot before every item, so a pending item written there is the next one claimed. */
function frontOrder(items: QueuedMessage[]): number {
  if (items.length === 0) return 0
  return Math.min(...items.map((item) => item.order)) - 1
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
      return { kind: 'agent', from: { node: from.node!, thread: from.thread!, run: from.run!, title: from.title }, ...hops, ...words, ...(bot ? { bot } : {}) }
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
    out.push({
      id: item.id,
      threadId: item.threadId,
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
      internal: item.internal === true ? true : undefined,
      ...(typeof item.runId === 'string' && item.runId ? { runId: item.runId } : {}),
      ...(typeof item.continuationOfRunId === 'string' && item.continuationOfRunId ? { continuationOfRunId: item.continuationOfRunId } : {}),
      ...(Array.isArray(item.inboxIds) && item.inboxIds.length && item.inboxIds.every((id) => typeof id === 'string') ? { inboxIds: item.inboxIds } : {}),
      ...(Array.isArray(item.subagentNotice) && item.subagentNotice.length ? { subagentNotice: item.subagentNotice } : {}),
      ...(readSettleNotice(item.settleNotice) ? { settleNotice: readSettleNotice(item.settleNotice) } : {}),
      ...(typeof item.settleHops === 'number' && Number.isSafeInteger(item.settleHops) && item.settleHops >= 0 ? { settleHops: item.settleHops } : {}),
      ...(typeof item.settleChain === 'string' && item.settleChain ? { settleChain: item.settleChain } : {}),
      ...(item.heldNotice === true && state === 'pending' ? { heldNotice: true as const } : {}),
      ...(typeof item.stopGeneration === 'number' && Number.isSafeInteger(item.stopGeneration) && item.stopGeneration >= 0 ? { stopGeneration: item.stopGeneration } : {}),
      ...(item.heldAfterStop === true ? { heldAfterStop: true as const } : {}),
      ...(item.waitsForLease === true && state === 'pending' && intent === 'normal' ? { waitsForLease: true as const } : {}),
      ...(isPermissionMode(item.permissionMode) ? { permissionMode: item.permissionMode } : {}),
      ...(item.localSender === true ? { localSender: true as const } : {}),
      ...(item.spoken === true ? { spoken: true as const } : {}),
      ...(typeof item.sentFrom?.node === 'string' && item.sentFrom.node ? { sentFrom: { node: item.sentFrom.node } } : {}),
      // Only a steering item is bound to a run.
      ...(state === 'steering' && typeof item.steerRunId === 'string' && item.steerRunId ? { steerRunId: item.steerRunId } : {}),
      // Absent (an older build's file) reads as promoted by an older build.
      ...(state === 'steering' && item.promotedWithCopyId === true ? { promotedWithCopyId: true as const } : {}),
      // Only a steering item can be sent now (Send now on its hold).
      ...(state === 'steering' && isSteerNow(item.steerNow) ? { steerNow: { runId: item.steerNow.runId, holdGeneration: item.steerNow.holdGeneration, requestId: item.steerNow.requestId } } : {}),
      // Keep the target until delivery is confirmed, including when a steer is returned to the queue unread.
      ...(state !== 'claimed' && typeof item.steerOnStart?.runId === 'string' && item.steerOnStart.runId ? { steerOnStart: { runId: item.steerOnStart.runId } } : {}),
      ...(origin ? { origin } : {})
    })
  }
  return sortQueue(out)
}

function isSteerNow(value: unknown): value is NonNullable<QueuedMessage['steerNow']> {
  const field = value as Partial<NonNullable<QueuedMessage['steerNow']>> | null | undefined
  return Boolean(field) && typeof field!.runId === 'string' && Boolean(field!.runId) &&
    typeof field!.requestId === 'string' && Boolean(field!.requestId) &&
    typeof field!.holdGeneration === 'number' && Number.isSafeInteger(field!.holdGeneration)
}

/** The item without its Send now request (`QueuedMessage.steerNow`). */
export function withoutSteerNow(item: QueuedMessage): QueuedMessage {
  if (!item.steerNow) return item
  const { steerNow: _steerNow, ...rest } = item
  return rest
}

/**
 * Send now on held steers (docs/design/steer-and-interruptions.md §2.9): sets `steerNow` on each named item that is
 * still `steering` and bound to `runId` (its `steerRunId`, or none while `runId` is the thread's active run).
 * Idempotent: an item that already carries this request is left alone. `applied`: the ids that carry it now.
 */
export function markSteerNow(
  items: QueuedMessage[],
  request: { runId: string; holdGeneration: number; requestId: string; itemIds: readonly string[] },
  activeRunId: string | null
): { items: QueuedMessage[]; applied: string[] } {
  const named = new Set(request.itemIds)
  const applied: string[] = []
  const next = items.map((item) => {
    if (!named.has(item.id) || item.intent !== 'steer' || item.state !== 'steering') return item
    const bound = item.steerRunId ? item.steerRunId === request.runId : activeRunId === request.runId
    if (!bound) return item
    applied.push(item.id)
    // This request, or another click for the same hold: already asked for, nothing to change.
    if (item.steerNow?.requestId === request.requestId) return item
    if (item.steerNow?.runId === request.runId && item.steerNow.holdGeneration === request.holdGeneration) return item
    return { ...item, steerNow: { runId: request.runId, holdGeneration: request.holdGeneration, requestId: request.requestId } }
  })
  return { items: applied.length ? next : items, applied }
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
    content: input.content,
    workflowInvocationId: input.workflowInvocationId,
    mode: input.mode !== undefined ? normalizeChatMode(input.mode) : undefined,
    images: input.images?.filter((img) => img.data && img.mimeType),
    enqueuedAt: new Date().toISOString(),
    order: input.atFront ? frontOrder(items) : nextOrder(items),
    intent: input.intent ?? 'normal',
    state: 'pending',
    source: input.source,
    ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
    ...(input.steerOnStart ? { steerOnStart: input.steerOnStart } : {}),
    internal: input.internal === true ? true : undefined,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.continuationOfRunId ? { continuationOfRunId: input.continuationOfRunId } : {}),
    ...(input.inboxIds?.length ? { inboxIds: input.inboxIds } : {}),
    ...(input.subagentNotice?.length ? { subagentNotice: input.subagentNotice } : {}),
    ...(input.settleNotice?.length ? { settleNotice: input.settleNotice, settleHops: input.settleHops ?? 0, ...(input.settleChain ? { settleChain: input.settleChain } : {}) } : {}),
    ...(input.settleNotice?.length && input.heldNotice ? { heldNotice: true as const } : {}),
    ...(input.stopGeneration !== undefined ? { stopGeneration: input.stopGeneration } : {}),
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    ...(input.sentFrom ? { sentFrom: input.sentFrom } : {}),
    ...(input.localSender === true ? { localSender: true as const } : {}),
    ...(input.spoken === true ? { spoken: true as const } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.waitsForLease && (input.intent ?? 'normal') === 'normal' ? { waitsForLease: true as const } : {})
  }

  return insertQueuedMessage(items, item)
}

/** Inserts a prepared item at the time it reaches the queue, preserving the order of messages sent to the same turn. */
export function insertQueuedMessage(items: QueuedMessage[], saved: QueuedMessage): { items: QueuedMessage[]; item: QueuedMessage } {
  const item = { ...saved, order: saved.steerOnStart ? nextOrder(items) : saved.order }
  const next = sortQueue([...items, item])
  if (!item.steerOnStart) return { items: next, item }
  const pending = listPendingQueue(next).filter((entry) => !entry.internal)
  const joining = pending.filter((entry) => entry.steerOnStart?.runId === item.steerOnStart?.runId)
  const first = new Set(joining.map((entry) => entry.id))
  const ordered = reorderQueuedMessages(next, [...first, ...pending.filter((entry) => !first.has(entry.id)).map((entry) => entry.id)])
  return { items: ordered, item: ordered.find((entry) => entry.id === item.id)! }
}

export function removeQueuedMessage(
  items: QueuedMessage[],
  id: string
): { items: QueuedMessage[]; removed: QueuedMessage | null } {
  const index = items.findIndex((item) => item.id === id)
  if (index === -1) return { items, removed: null }
  const removed = items[index]
  // Claimed and internal items are not user-mutable pending work.
  if (removed.state === 'claimed' || removed.internal) {
    return { items, removed: null }
  }
  return {
    items: items.filter((item) => item.id !== id),
    removed
  }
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

  // Preserve the multiset of pending order slots; only the id→slot assignment changes.
  const orderSlots = pending.map((item) => item.order)
  const byId = new Map(pending.map((item) => [item.id, item]))
  const reordered = orderedIds.map((id, index) => ({
    ...byId.get(id)!,
    order: orderSlots[index]!
  }))
  const preserved = items.filter((item) => item.state === 'claimed' || item.internal)
  return sortQueue([...preserved, ...reordered])
}

/** What changes in an edit of a queued message; a field left out stays as it is. */
export interface QueuedMessagePatch {
  content?: string
  mode?: ChatMode
  /** Who the edited text is from: set when an agent wrote it, so the item never passes for a person's; null when a person rewrote an agent's message and it is theirs now. */
  origin?: AgentOrigin | null
  /** A mode the edited item must not exceed; it can only tighten what the item already had. */
  permissionMode?: PermissionMode
  /** The edited text has no known sender. */
  clearSender?: true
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
  if (item.inboxIds?.length) return 'A queued subagent result is rebuilt when it runs; it cannot be edited.'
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
    content = patch.content.trim()
    if (!content && !(current.images && current.images.length > 0)) throw new QueueValidationError('Queued message content is required.')
  }
  const { localSender: _localSender, sentFrom: _sentFrom, ...anonymous } = current
  const original = patch.clearSender ? anonymous : current
  const { runId: _runId, ...withoutRun } = original
  const { origin: _origin, ...withoutOrigin } = patch.dropRun ? withoutRun : original
  const item: QueuedMessage = {
    ...(patch.origin === null ? withoutOrigin : patch.dropRun ? withoutRun : original),
    content,
    ...(patch.mode !== undefined ? { mode: normalizeChatMode(patch.mode) } : {}),
    ...(patch.origin ? { origin: patch.origin } : {}),
    ...(patch.permissionMode ? { permissionMode: patch.permissionMode } : {}),
    ...(patch.sentFrom ? { sentFrom: patch.sentFrom } : {})
  }
  if (content !== current.content) delete item.spoken
  const next = [...items]
  next[index] = item
  return { items: sortQueue(next), item }
}

/**
 * Promote a pending normal queue item to steer intent for the active turn. `steerRunId` binds the promotion
 * to the run it was checked against; `permissionMode` is the (narrowed) mode the item keeps from here on.
 * A pending item promoted here is marked `promotedWithCopyId`, whether or not a copy is ever written for it; an
 * item that is already steering keeps what it had, so one an older build promoted stays unmarked.
 */
export function promoteQueuedMessageToSteer(
  items: QueuedMessage[],
  id: string,
  bind?: { steerRunId?: string; permissionMode?: PermissionMode }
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
  const { steerOnStart, ...rest } = current
  const item: QueuedMessage = {
    ...rest,
    intent: 'steer',
    state: 'steering',
    claim: undefined,
    ...(current.state === 'pending' ? { promotedWithCopyId: true as const } : {}),
    ...(bind?.steerRunId ? { steerRunId: bind.steerRunId } : {}),
    ...(steerOnStart && steerOnStart.runId === bind?.steerRunId ? { steerOnStart } : {}),
    ...(bind?.permissionMode ? { permissionMode: bind.permissionMode } : {})
  }
  const next = [...items]
  next[index] = item
  return { items: sortQueue(next), item }
}

/**
 * Marks a pending item as steered into the run being set up (`QueuedMessage.steerOnStart`), or, without a run, clears the
 * mark. Other items are returned as they are.
 */
export function markSteerOnStart(items: QueuedMessage[], id: string, runId: string | undefined): QueuedMessage[] {
  return items.map((entry) => {
    if (entry.id !== id) return entry
    if (!runId) {
      if (!entry.steerOnStart) return entry
      const { steerOnStart: _steerOnStart, ...rest } = entry
      return rest
    }
    return entry.state === 'pending' && entry.steerOnStart?.runId !== runId ? { ...entry, steerOnStart: { runId } } : entry
  })
}

/** Convert a free-form steer text into a transient steer queue entry (not persisted after accept). */
export function createSteerItem(threadId: string, content: string, source?: string): QueuedMessage {
  const trimmed = content.trim()
  if (!trimmed) {
    throw new QueueValidationError('Steer content is required.')
  }
  return {
    id: uuidv4(),
    threadId,
    content: trimmed,
    enqueuedAt: new Date().toISOString(),
    order: 0,
    intent: 'steer',
    state: 'steering',
    source
  }
}

/**
 * Atomically claim the next normal pending item for execution.
 * Preserves original FIFO order; does not remove the item.
 */
export function claimNextNormal(
  items: QueuedMessage[],
  owner: ClaimOwnerInput
): { items: QueuedMessage[]; claimed: QueuedMessage | null } {
  const pending = listPendingQueue(items)
  // A held settle notice never starts a turn by itself (`QueuedMessage.heldNotice`).
  const next =
    pending.find((item) => item.intent === 'normal' && item.state === 'pending' && !item.heldNotice) ?? null
  if (!next) return { items: sortQueue(items), claimed: null }

  const claim: QueuedMessageClaim = {
    ownerPid: owner.ownerPid,
    ownerToken: owner.ownerToken,
    claimedAt: owner.claimedAt ?? new Date().toISOString(),
    source: owner.source
  }
  // Claimed, it waits for the lease no longer.
  const { waitsForLease: _waits, ...rest } = next
  const claimed: QueuedMessage = {
    ...rest,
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
 * Reclaim claims that are safe to settle.
 * Accepted provenance (durable transcript) is checked before owner liveness so a
 * failed queue-file completion can be removed while the process is still alive.
 * Unaccepted claims are released only when ownership is demonstrably stale/dead.
 */
export function reclaimAbandonedClaims(
  items: QueuedMessage[],
  options: {
    isOwnerLive: (claim: QueuedMessageClaim) => boolean
    isAccepted: (item: QueuedMessage) => boolean
  }
): {
  items: QueuedMessage[]
  released: QueuedMessage[]
  completed: QueuedMessage[]
} {
  const released: QueuedMessage[] = []
  const completed: QueuedMessage[] = []
  const next: QueuedMessage[] = []

  for (const item of items) {
    if (item.state !== 'claimed') {
      next.push(item)
      continue
    }

    // Provenance first: accepted claims complete regardless of owner liveness.
    if (options.isAccepted(item)) {
      completed.push(item)
      continue
    }

    const claim = item.claim
    if (claim && options.isOwnerLive(claim)) {
      next.push(item)
      continue
    }

    const restored: QueuedMessage = {
      ...item,
      state: 'pending',
      claim: undefined
    }
    released.push(restored)
    next.push(restored)
  }

  return { items: sortQueue(next), released, completed }
}

/**
 * FIFO drain of the next normal pending item (removes it).
 * Prefer `claimNextNormal` for durable execution paths.
 * Always preserves claimed entries in the returned items list.
 */
export function drainNextNormal(
  items: QueuedMessage[]
): { items: QueuedMessage[]; next: QueuedMessage | null } {
  const pending = listPendingQueue(items)
  const next = pending.find((item) => item.intent === 'normal' && item.state === 'pending') ?? null
  if (!next) return { items: sortQueue(items), next: null }
  return {
    items: sortQueue(items.filter((item) => item.id !== next.id)),
    next
  }
}

/**
 * Drop the named steer items once the model has them (their text and ids are saved). Only the named ones go: an empty
 * list drops nothing, so a steer no turn has read yet is never dropped by a caller that had none to name.
 */
export function dropSteerItems(items: QueuedMessage[], ids: readonly string[]): QueuedMessage[] {
  if (ids.length === 0) return items
  const drop = new Set(ids)
  return items.filter((item) => !(item.intent === 'steer' && drop.has(item.id)))
}

/**
 * Recover steer intents that arrived after the active turn's final steer boundary: they become pending
 * messages again and run as turns of their own. `ids` limits it to those items; a demoted item keeps its
 * origin and mode but is no longer bound to a run.
 *
 * `toFront`: the steers were sent now (Send now, a typed steer) and the turn ended before it read them, so they
 * go next: ahead of every other pending item, in their own order, behind only a paused run's continue message.
 * Without it a demoted item keeps its place.
 */
export function demoteSteerItems(items: QueuedMessage[], ids?: readonly string[], opts?: { toFront?: boolean }): QueuedMessage[] {
  const only = ids ? new Set(ids) : undefined
  const demotedIds = new Set<string>()
  const demoted = sortQueue(
    items.map((item) => {
      if (item.intent !== 'steer' || item.state === 'claimed' || (only && !only.has(item.id))) return item
      // A Send now request belongs to the run the steer was held in: it never follows the item out of `steering`.
      const { steerRunId: _steerRunId, promotedWithCopyId: _promotedWithCopyId, steerNow: _steerNow, ...rest } = item
      demotedIds.add(item.id)
      return { ...rest, intent: 'normal' as const, state: 'pending' as const, claim: undefined }
    })
  )
  if (!opts?.toFront || demotedIds.size === 0) return demoted
  // The pending items take the same order slots in a new sequence; claimed items keep theirs. A queued subagent
  // result was never sent now: it keeps its place.
  const pending = listPendingQueue(demoted)
  const front = pending.filter((item) => demotedIds.has(item.id) && !item.inboxIds?.length)
  if (front.length === 0) return demoted
  const continuations = pending.filter((item) => item.continuationOfRunId && !front.includes(item))
  const sequence = [
    ...continuations,
    ...front,
    ...pending.filter((item) => !front.includes(item) && !continuations.includes(item))
  ]
  const slots = pending.map((item) => item.order)
  const placed = new Map(sequence.map((item, index) => [item.id, { ...item, order: slots[index]! }]))
  return sortQueue(demoted.map((item) => placed.get(item.id) ?? item))
}

/**
 * A Stop holds the queue: every item still waiting (pending, or steering into the stopped turn and about to be
 * handed back) is marked `heldAfterStop`, so a restart leaves them for the person too.
 */
export function holdQueueAfterStop(items: QueuedMessage[]): QueuedMessage[] {
  if (!items.some((item) => (item.state === 'pending' || item.state === 'steering') && (!item.heldAfterStop || item.waitsForLease))) return items
  return items.map((item) => {
    if (item.state !== 'pending' && item.state !== 'steering') return item
    if (item.heldAfterStop && !item.waitsForLease) return item
    // Held, it waits for the person, not for the lease.
    const { waitsForLease: _waits, ...rest } = item
    return { ...rest, heldAfterStop: true as const }
  })
}

/** Marks the pending items `ids` as queued behind the thread's lease (`QueuedMessage.waitsForLease`). */
export function markWaitingForLease(items: QueuedMessage[], ids: ReadonlySet<string>): QueuedMessage[] {
  if (!items.some((item) => ids.has(item.id) && item.state === 'pending' && item.intent === 'normal' && !item.heldAfterStop && !item.waitsForLease)) return items
  return items.map((item) =>
    ids.has(item.id) && item.state === 'pending' && item.intent === 'normal' && !item.heldAfterStop && !item.waitsForLease ? { ...item, waitsForLease: true as const } : item
  )
}

/** The queue goes on (a turn of the thread starts): no item is held by a Stop any more. */
export function releaseStopHold(items: QueuedMessage[]): QueuedMessage[] {
  if (!items.some((item) => item.heldAfterStop)) return items
  return items.map((item) => {
    if (!item.heldAfterStop) return item
    const { heldAfterStop: _held, ...rest } = item
    return rest
  })
}

/** A settle notice to deliver through a thread's queue (`mergeSettleNotice`). */
export interface SettleNoticeInput {
  threadId: string
  item: SettleNoticeItem
  /** What the model reads for this notice. */
  text: string
  /** The watched run's count of agent messages in a row. */
  hops: number
  /** The chain of the message sent with notify. */
  chain?: string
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
 * Puts a settle notice in a thread's queue. Notices that arrive while one waits are delivered as one: a notice joins the
 * waiting notice item (pending, not yet claimed), whose turn then carries the larger count of agent messages in a row,
 * and which is held only while every notice in it is. Otherwise the notice is an item of its own at the back of the
 * queue. A notice the queue already carries changes nothing. `merged` is the item that carries it.
 */
export function mergeSettleNotice(items: QueuedMessage[], input: SettleNoticeInput): { items: QueuedMessage[]; item: QueuedMessage; changed: boolean } {
  const key = settleKey(input.item)
  const carrying = items.find((entry) => entry.settleNotice?.some((notice) => settleKey(notice) === key))
  if (carrying) return { items, item: carrying, changed: false }
  const waiting = items.find((entry) => entry.settleNotice?.length && entry.state === 'pending' && entry.intent === 'normal')
  if (!waiting) {
    const made = enqueueMessage(items, {
      threadId: input.threadId,
      content: input.text,
      mode: input.mode,
      source: SETTLE_NOTICE_SOURCE,
      settleNotice: [input.item],
      settleHops: input.hops,
      ...(input.chain ? { settleChain: input.chain } : {}),
      heldNotice: input.held
    })
    return { ...made, changed: true }
  }
  const { heldNotice: _held, ...rest } = waiting
  const joined: QueuedMessage = {
    ...rest,
    content: `${waiting.content}\n\n${input.text}`,
    settleNotice: [...(waiting.settleNotice ?? []), input.item],
    settleHops: Math.max(waiting.settleHops ?? 0, input.hops),
    // Notices that meet run as one turn, in the chain of the first.
    ...(waiting.settleChain ?? input.chain ? { settleChain: waiting.settleChain ?? input.chain } : {}),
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

/** Whether a Stop holds the queue: some waiting item is still marked `heldAfterStop`. */
export function isQueueHeldByStop(items: QueuedMessage[]): boolean {
  return listPendingQueue(items).some((item) => item.heldAfterStop === true)
}

/**
 * Clear user-mutable pending work only.
 * Claimed entries are always retained so in-flight ownership is not clobbered.
 */
export function clearPendingQueue(items: QueuedMessage[]): QueuedMessage[] {
  return sortQueue(items.filter((item) => item.state === 'claimed' || item.internal))
}
