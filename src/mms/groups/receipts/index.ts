import { createHmac, randomBytes } from 'node:crypto'
import type { GroupPermissionCalls, GroupReceiptLine } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'
import type { PolicyState } from '../permissions/policyTypes'
import { audience, botById, hasAuthority, member, unique } from '../permissions/provenance'

type List = GroupPermissionCalls['groups.receipts.list']
type Query = { profileId: string; groupId: string; botId: string }

/** A local projection of the signed owner stream, never a window-supplied assertion.
 * The verifier binds the AbilityReceipt to the original request, its audience and
 * the owners at that log position. No message, draft, file or tool arguments.
 */
export type VerifiedOwnerReceipt = {
  id: string
  at: number
  position: number
  botId: string
  botOwner: string | null
  groupOwner: string
  place: string
  readers: readonly string[]
  visibility: 'conversation' | 'owner_only'
  askerId: string
  receipt: {
    group: string
    requestId: string
    step: string
    asker: string
    botIds: readonly string[]
    audienceVersion: number
    rightsVersion: string
    sourceVersion: string
    ability: string
    result: GroupReceiptLine['result']
  }
}

export type ReceiptAccess = {
  profileId: string
  viewer: string // authenticated stay
  /** Changes on profile, device, reader, authority or ownership changes, including remove/re-add. */
  epoch: string
  state: PolicyState
  /** First readable log positions for the current tenures. */
  groupOwnerSince: number
  botOwnerSince: number | null
}

export interface ReceiptStore {
  /** Independently verified, current state with trusted time. Missing evidence holds the page. */
  current(query: Query, signal?: AbortSignal): Promise<ReceiptAccess | undefined>
  /** Immutable newest-first projection of verified, unique entries. The owner stream
   * batches writes and erases expired rows. Never supply a raw approval record. */
  records(query: Query, epoch: string, signal?: AbortSignal): Promise<Iterable<VerifiedOwnerReceipt>>
}

const lifetime = 90 * 86_400_000
const pageSize = 50
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const position = (value: number) => Number.isSafeInteger(value) && value >= 0
const abilities = new Set(['answer', 'free_busy', 'calendar_details', 'create_event', 'files', 'project_status', 'deploy', 'private_answers'])
const results = new Set(['read', 'done', 'refused', 'unknown', 'sent_with_ok'])

// No offsets, log positions or cursor table. Re-resolving the handler keeps cursors
// usable in this process. Restart or a change of authority requires a fresh page.
const secret = randomBytes(32)
function token(...fields: unknown[]) {
  return createHmac('sha256', secret).update(JSON.stringify(fields)).digest('hex')
}

function pageCursor(binding: string, anchor: string) {
  return anchor + token('cursor', binding, anchor).slice(0, 32)
}

function unavailable(): never {
  throw new DomainRpcError('not_available', 'Receipts are unavailable.')
}

function hold(): never {
  throw new DomainRpcError('cannot_check', 'Cannot check who may read this.')
}

function authority(query: Query, access: ReceiptAccess | undefined, signal?: AbortSignal) {
  if (signal?.aborted || !access || !access.epoch || access.profileId !== query.profileId ||
      !hasAuthority(access.state) || access.state.group !== query.groupId || !position(access.state.now)) hold()
  const { viewer, state, groupOwnerSince, botOwnerSince } = access
  const bot = botById(state, query.botId)
  if (!bot || !member(state, viewer) || (bot.owner !== viewer && state.groupOwner !== viewer)) unavailable()
  if (!position(groupOwnerSince) || (bot.owner !== undefined &&
      (botOwnerSince === null || !position(botOwnerSince) || !member(state, bot.owner)))) hold()
  const binding = token(query, access.epoch, viewer, state.groupOwner, groupOwnerSince,
    bot.owner, botOwnerSince, state.rightsVersion, state.sourceVersion)
  return { binding, now: state.now, access, owner: bot.owner }
}

function visible(row: VerifiedOwnerReceipt, query: Query, view: ReturnType<typeof authority>) {
  const { access, now, owner } = view
  const { state, viewer } = access
  const r = row.receipt
  // What is read back takes any number of bots: a newer writer may record more than three.
  if (row.botId !== query.botId || row.botOwner !== (owner ?? null) || r.group !== query.groupId ||
      !position(row.at) || row.at > now || row.at <= now - lifetime || !position(row.position) ||
      !row.id || !r.requestId || !r.step || !r.asker || !r.rightsVersion || !r.sourceVersion ||
      !position(r.audienceVersion) || !id(row.askerId) || !abilities.has(r.ability) || !results.has(r.result) ||
      !Array.isArray(r.botIds) || !r.botIds.includes(query.botId) ||
      new Set(r.botIds).size !== r.botIds.length || !Array.from(r.botIds).every(id)) return false

  const personal = viewer === owner && viewer === row.botOwner && access.botOwnerSince !== null &&
    row.position >= access.botOwnerSince
  const office = viewer === state.groupOwner && viewer === row.groupOwner && row.position >= access.groupOwnerSince
  if (!personal && !(office && row.visibility === 'conversation')) return false
  if (row.visibility !== 'owner_only' && row.visibility !== 'conversation') return false
  if (r.ability === 'private_answers' && r.result !== 'sent_with_ok' && !personal) return false
  if (r.result === 'sent_with_ok' && r.ability !== 'private_answers') return false
  // Departed askers use the verified historical mapping, never a later stay.
  const asker = member(state, r.asker)
  if (asker && asker.memberId !== row.askerId) return false
  const place = unique(state.places, p => p.id === row.place)
  if (!place || !position(place.version) || r.audienceVersion > place.version ||
      !Array.isArray(row.readers) || !row.readers.includes(viewer) ||
      (row.visibility === 'conversation' && !row.readers.includes(r.asker))) return false
  return audience(state, place)?.includes(viewer) === true
}

export function receiptHandlers(profileId: string, store: ReceiptStore) {
  return {
    async 'groups.receipts.list'(input: List[0], signal?: AbortSignal): Promise<List[1]> {
      if (!validPermissionInput('groups.receipts.list', input) || !profileId) unavailable()
      if (signal?.aborted) hold()
      const { groupId, botId, cursor } = input
      const query = { profileId, groupId, botId }
      try {
        const start = authority(query, await store.current(query, signal), signal)
        const after = cursor?.slice(0, 32)
        if (after !== undefined && cursor !== pageCursor(start.binding, after)) unavailable()
        const rows = await store.records(query, start.access.epoch, signal)
        const end = authority(query, await store.current(query, signal), signal)
        if (start.binding !== end.binding || end.now < start.now) hold()

        const receipts: GroupReceiptLine[] = []
        let found = after === undefined
        let previous = Infinity
        let last = ''
        for (const row of rows) {
          if (!visible(row, query, end)) continue
          if (row.position >= previous) hold()
          previous = row.position
          if (receipts.length === pageSize) return { receipts, next: pageCursor(end.binding, last) }
          const anchor = token('page', end.binding, row.position, row.id).slice(0, 32)
          if (!found) {
            found = after === anchor
            continue
          }
          const { ability, result, botIds } = row.receipt
          receipts.push({
            id: token('line', query, end.access.viewer, row.id).slice(0, 32),
            at: row.at, askerId: row.askerId, botIds: [...botIds], ability, result
          })
          last = anchor
        }
        if (!found) unavailable()
        return { receipts }
      } catch (error) {
        if (error instanceof DomainRpcError && error.code === 'not_available') unavailable()
        hold()
      }
    }
  } satisfies GroupPermissionHandlers
}
