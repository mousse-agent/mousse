import { canonicalJson, sha256Hex } from '../../../shared/agents/hashes'
import type { ApprovalCard, GroupMessageMark, PendingAgreement } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { describeFile, type Answer, type DraftFile } from './answer'

export const DAY = 86_400_000
export type DraftContext = Pick<ApprovalCard, 'groupId' | 'channelId' | 'conversationId' | 'botId' |
  'askerId' | 'askerName' | 'messageId' | 'question' | 'audience' | 'canToday'> & {
  ownerId: string
  requestId: string
  started: number
  questionVersion: string
  rightsVersion: string
  sourceVersion: string
  /** One stay per reader in display order. lastAddition includes a join followed by a departure. */
  stays: string[]
  lastAddition: number
  release: 'approval' | 'owner_only' | 'others_source'
}

export type Selection = { memberIds?: string[]; withoutOthersSource?: true }
export type OwnerRecord = {
  revision: number
  at: number
  context: DraftContext
  selection: Selection
  answer: Answer
  approvalId: string
  state: ApprovalCard['state']
  changed?: ApprovalCard['changed']
  /** Commitment recorded at the press, preserved across delivery updates and repeats. */
  consent?: string
  issued?: number
  until?: number
  sentAs?: string
  pending?: { id: string; repeat?: string }
  operations: { id: string; intent: string; repeatSentAs?: string }[]
}

export type Delivery = {
  id: string
  revision: number
  context: DraftContext
  digest: string
  issued: number
  expires: number
  repeat?: string
  text: string
  files: DraftFile[]
  mark: GroupMessageMark
}
type Receipt = { sentAs: string }

/**
 * Bound to one signed-in owner. No fallback to a Group log, local message cache or wall clock.
 * load reads current verified heads only. append signs and seals a successor on the owner's
 * device and atomically checks the predecessor, owner and operation IDs across all devices.
 */
export interface ApprovalPorts {
  ownerId: string
  stream: {
    load(): Promise<OwnerRecord[]>
    append(row: OwnerRecord): Promise<boolean>
  }
  now(): number // independently confirmed epoch milliseconds, including after a restart
  agreements(): Promise<PendingAgreement[]>
  /** Recheck the signed request and the entire read set with groups-policy. For repeats
   * check the new request's right and destination too, while returning the original binding. */
  current(requestId: string, selection: Selection, repeat?: string): Promise<DraftContext | 'hold' | 'denied'>
  /** Only a separate, tool-free session with owner memory search. Never a Group worker. */
  isolatedDraft(context: DraftContext, selection: Selection): Promise<{ text: string; files: DraftFile[] } | 'not_found'>
  lookup(id: string): Promise<Receipt | 'absent' | 'unknown'>
  /** Atomic, idempotent by id. Verify the signed owner revision, content, expiry, policy
   * and exact current context together before accepting any bytes. No upload on refusal. */
  publish(delivery: Delivery): Promise<Receipt | 'stale'>
  /** Whether every enrolled device of this owner reads approval cards past 4,000 chars and 10 files in `groupId`. */
  uncapped?(groupId: string): boolean
}

export function fail(code: 'cannot_check' | 'approval_void' | 'stale_revision' | 'expired' | 'id_conflict' = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Group approval unavailable.')
}

export function digest(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

/** Both persisted heads and live projections must bind each reader to exactly one stay. */
export function checkReaders(c: DraftContext) {
  const { audience, stays } = c
  if (!Array.isArray(audience?.readers) || !Array.isArray(audience.bots) || !Array.isArray(stays) ||
      audience.unconfirmed || !Number.isSafeInteger(audience.version) || !Number.isSafeInteger(c.lastAddition) ||
      c.lastAddition < 0 || c.lastAddition > audience.version || audience.readers.length !== stays.length) fail()
  const readers = new Set(audience.readers.map(r => r?.memberId))
  const bots = new Set(audience.bots.map(b => b?.botId))
  if ([...readers, ...bots, ...stays].some(id => typeof id !== 'string' || !id.trim()) ||
      readers.size !== stays.length || new Set(stays).size !== stays.length || bots.size !== audience.bots.length ||
      !readers.has(c.askerId) || !readers.has(c.ownerId) || !bots.has(c.botId) ||
      !['approval', 'owner_only', 'others_source'].includes(c.release)) fail()
  if (c.release === 'owner_only' && (!c.conversationId || audience.everyone !== false ||
      audience.laterReadEarlier !== false || readers.size !== 1 || bots.size !== 1)) fail()
}

function cardDigest({ approvalId, context, answer, selection }: OwnerRecord): string {
  return digest({ approvalId, context, answer, selection, expires: context.started + DAY })
}

export function consentDigest(row: OwnerRecord): string {
  return digest({ card: cardDigest(row), issued: row.issued, until: row.until })
}

// The signed stream authenticates the writer and order. Separately, make sure a
// projection or outbox update didn't replace any part of the signed consent.
function checkConsent(row: OwnerRecord) {
  if (!row.pending && row.state !== 'today' && row.state !== 'sending') return
  if (row.consent !== consentDigest(row) || row.answer.nothing || row.context.release === 'others_source' ||
    row.issued === undefined || !Number.isSafeInteger(row.issued) || row.issued < row.context.started ||
    row.issued > row.at || row.issued >= row.context.started + DAY ||
    (row.until !== undefined && (!row.context.canToday || !Number.isSafeInteger(row.until) ||
      row.until <= row.issued || row.until > row.context.started + DAY)) ||
    (row.state === 'sending' && (!row.pending?.id || row.sentAs || row.pending.repeat)) ||
    ((row.state === 'today' || row.state === 'ended') && (!row.sentAs || !row.until ||
      (row.pending && (!row.pending.id || !row.pending.repeat)))) ||
    (row.pending && !['sending', 'today', 'ended'].includes(row.state))) fail()
  if (row.pending?.repeat) {
    const request = row.pending.repeat
    const operation = row.operations.find(op => op.id === digest(['repeat', request]))
    if (operation?.intent !== digest([row.approvalId, request]) || operation.repeatSentAs) fail()
  }
}

export function card(row: OwnerRecord): ApprovalCard {
  const { context, answer, approvalId, changed, state, sentAs, until } = row
  const { groupId, channelId, conversationId, botId, askerId, askerName, messageId, question, audience } = context
  // The verified audience is part of the signed card, even with the Group closed.
  const botName = audience.bots.find(bot => bot.botId === botId)?.name
  const expires = context.started + DAY
  return structuredClone({
    groupId, channelId, conversationId, botId, askerId, askerName, messageId, question, audience,
    ...(typeof botName === 'string' && botName.trim() ? { botName } : {}),
    approvalId, state, changed, expires, sentAs, until, canToday: context.canToday && state === 'open',
    text: answer.text, files: answer.files.map(describeFile), nothing: answer.nothing,
    digest: cardDigest(row)
  })
}

export class OwnerStream {
  constructor(private readonly ports: ApprovalPorts) {}

  async read(): Promise<OwnerRecord[]> {
    const rows = structuredClone(await this.ports.stream.load())
    const ids = new Set<string>()
    for (const row of rows) {
      if (row.context.ownerId !== this.ports.ownerId || ids.has(row.context.requestId)) fail()
      checkReaders(row.context)
      checkConsent(row)
      ids.add(row.context.requestId)
      this.time(row)
    }
    return rows
  }

  time(row?: OwnerRecord): number {
    const now = this.ports.now()
    if (!Number.isSafeInteger(now) || now < (row?.at ?? 0)) fail()
    return now
  }

  async write(row: OwnerRecord): Promise<OwnerRecord> {
    const next = { ...row, revision: row.revision + 1, at: this.time(row) }
    if (next.context.ownerId !== this.ports.ownerId) fail()
    checkConsent(next)
    if (!await this.ports.stream.append(structuredClone(next))) fail('stale_revision')
    return next
  }
}
