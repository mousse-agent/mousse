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
  issued?: number
  until?: number
  sentAs?: string
  pending?: { id: string; repeat?: string }
  operations: { id: string; intent: string }[]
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
}

export function fail(code: 'cannot_check' | 'approval_void' | 'stale_revision' | 'expired' = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Group approval unavailable.')
}

export function digest(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

export function card(row: OwnerRecord): ApprovalCard {
  const { context, answer, approvalId, changed, state, sentAs, until } = row
  const { groupId, channelId, conversationId, botId, askerId, askerName, messageId, question, audience } = context
  const expires = context.started + DAY
  return structuredClone({
    groupId, channelId, conversationId, botId, askerId, askerName, messageId, question, audience,
    approvalId, state, changed, expires, sentAs, until, canToday: context.canToday && state === 'open',
    text: answer.text, files: answer.files.map(describeFile), nothing: answer.nothing,
    digest: digest({ approvalId, context, answer, expires })
  })
}

export class OwnerStream {
  constructor(private readonly ports: ApprovalPorts) {}

  async read(): Promise<OwnerRecord[]> {
    const rows = structuredClone(await this.ports.stream.load())
    const ids = new Set<string>()
    for (const row of rows) {
      if (row.context.ownerId !== this.ports.ownerId || ids.has(row.context.requestId)) fail()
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
    if (!await this.ports.stream.append(structuredClone(next))) fail('stale_revision')
    return next
  }
}
