import type { ApprovalCard, GroupPermissionCalls, PendingAgreement } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { visible, visibleAnswer } from '../approvals/answer'
import type { GroupPermissionHandlers } from '../registerPermissions'
import { validPermissionInput } from '../validation'

export const approvalMethods = [
  'groups.approvals.list', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end'
] as const

type Method = typeof approvalMethods[number]
type Session = {
  lifetime: AbortSignal
  methods: readonly string[]
  call(method: string, input: unknown, signal: AbortSignal): Promise<unknown>
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new DomainRpcError('cannot_check', 'Group approval unavailable.')
}

// Only plain native records are allowed. Reject the whole reply on unexpected
// fields, including raw owner-stream data nested inside a display record.
function record(value: object, required: string[], optional: string[] = []) {
  requireValid(value && !Array.isArray(value) && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)))
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    requireValid(typeof key === 'string' && (required.includes(key) || optional.includes(key)) &&
      descriptor?.enumerable && 'value' in descriptor && descriptor.value !== undefined)
  }
  requireValid(required.every(key => Object.hasOwn(value, key)))
}

function list<T>(items: T[], key?: (item: T) => string) {
  requireValid(Array.isArray(items) && Reflect.ownKeys(items).length === items.length + 1)
  for (let i = 0; i < items.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(items, i)
    requireValid(descriptor?.enumerable && 'value' in descriptor)
  }
  if (key) requireValid(new Set(items.map(key)).size === items.length)
}

const id = (v: string) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)

/** After window validation, before hosted pass negotiation. The local native
 * engine removes this offset before matching the operation and fixes midnight
 * at the original press. Neither the window nor a retry chooses the deadline. */
export function approvalDispatchInput(method: string, input: unknown): unknown {
  if (method !== 'groups.approvals.decide') return input
  requireValid(validPermissionInput(method, input) && id(input.approvalId))
  if (input.decision !== 'today') return input
  const utcOffsetMs = -new Date().getTimezoneOffset() * 60_000
  requireValid(Number.isSafeInteger(utcOffsetMs) && Math.abs(utcOffsetMs) <= 86_400_000)
  return { ...input, utcOffsetMs }
}

const token = (v: string) => typeof v === 'string' && /^[a-zA-Z0-9_:.-]{1,128}$/.test(v)
const count = (v: number) => Number.isSafeInteger(v) && v >= 0
const name = (v: string) => visibleAnswer(v) && !!v.trim() && !/[\n\t]/.test(v)

export function approvalAudience(card: Pick<ApprovalCard, 'audience' | 'conversationId' | 'botId' | 'botName' | 'askerId' | 'askerName'>) {
  const a = card.audience
  record(a, ['version', 'everyone', 'laterReadEarlier', 'readers', 'bots'])
  requireValid(count(a.version) && typeof a.everyone === 'boolean' && typeof a.laterReadEarlier === 'boolean')
  if (card.conversationId !== undefined) requireValid(id(card.conversationId) && !a.everyone && !a.laterReadEarlier)
  list(a.bots, b => b.botId)
  for (const b of a.bots) {
    record(b, ['botId', 'name'])
    requireValid(id(b.botId) && name(b.name))
  }
  const bot = a.bots.find(b => b.botId === card.botId)
  requireValid(bot && (card.botName === undefined || card.botName === bot.name))
  list(a.readers, r => r.memberId)
  const bots = new Set(a.bots.map(b => b.botId))
  for (const r of a.readers) {
    record(r, ['memberId', 'name', 'why'], ['botId'])
    requireValid(id(r.memberId) && name(r.name) &&
      ['you', 'started', 'chosen', 'member', 'bot_owner', 'runs_computer', 'group_owner'].includes(r.why))
    requireValid(r.why === 'bot_owner' || r.why === 'runs_computer'
      ? r.botId !== undefined && bots.has(r.botId) : r.botId === undefined)
  }
  requireValid(a.readers.some(r => r.memberId === card.askerId && r.name === card.askerName))
}

function file(f: ApprovalCard['files'][number]) {
  record(f, ['name', 'bytes'], ['preview', 'hiddenDetails'])
  requireValid(name(f.name) && !/[\\/]/.test(f.name) && count(f.bytes) && f.bytes > 0)
  if (f.preview === undefined) return requireValid(f.hiddenDetails === true)
  const prefix = 'data:image/png;base64,'
  requireValid(f.hiddenDetails === undefined && typeof f.preview === 'string' && f.preview.startsWith(prefix))
  const encoded = f.preview.slice(prefix.length)
  const bytes = Buffer.from(encoded, 'base64')
  requireValid(bytes.length === f.bytes && bytes.toString('base64') === encoded &&
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
}

function card(value: unknown): ApprovalCard {
  const c = value as ApprovalCard
  record(c, ['groupId', 'channelId', 'approvalId', 'botId', 'messageId', 'askerId', 'askerName', 'question',
    'state', 'text', 'files', 'audience', 'digest', 'expires', 'canToday'],
  ['conversationId', 'botName', 'nothing', 'changed', 'sentAs', 'until'])
  requireValid(['open', 'nothing', 'void', 'sending', 'sent', 'today', 'ended', 'rejected'].includes(c.state) &&
    id(c.groupId) && id(c.channelId) && id(c.approvalId) && id(c.botId) && id(c.messageId) &&
    id(c.askerId) && name(c.askerName) && visible(c.question) && c.question.trim() &&
    typeof c.digest === 'string' && /^[a-f0-9]{64}$/.test(c.digest) && count(c.expires) && c.expires > 0 &&
    typeof c.canToday === 'boolean' && (!c.canToday || c.state === 'open'))
  approvalAudience(c)
  // What is read back is taken at any size: a newer writer may send more than this one does (`prepareAnswer`, `revise` and `validation.ts` keep their limits).
  list(c.files)
  requireValid(visibleAnswer(c.text))
  for (const f of c.files) file(f)
  if (c.nothing !== undefined) {
    requireValid(['nothing', 'rejected'].includes(c.state) && ['not_found', 'failed', 'too_long', 'others_source'].includes(c.nothing) &&
      !c.text && !c.files.length)
  } else requireValid(c.state !== 'nothing' && (c.text.trim() || c.files.length))
  if (c.changed !== undefined) {
    list(c.changed, reason => reason)
    requireValid(c.changed.every(reason => ['readers', 'question', 'text', 'rights', 'source'].includes(reason)))
  }
  requireValid(['sent', 'today', 'ended'].includes(c.state) ? c.sentAs !== undefined && id(c.sentAs) : c.sentAs === undefined)
  if (c.until !== undefined) requireValid(['today', 'ended', 'sending'].includes(c.state) &&
    count(c.until) && c.until > 0 && c.until <= c.expires)
  if (c.state === 'today' || c.state === 'ended') requireValid(c.until !== undefined)
  // Only native authority can grant time. Locally discard obviously stale live
  // results, but allow a completed operation's receipt to arrive after expiry.
  if (['open', 'nothing', 'sending', 'today'].includes(c.state)) requireValid((c.until ?? c.expires) > Date.now())
  return c
}

function agreement(a: PendingAgreement) {
  record(a, ['groupId', 'botId', 'expectedVersion', 'agreementId', 'memberId', 'kind', 'abilityIds'], ['roleId'])
  requireValid(id(a.groupId) && id(a.botId) && count(a.expectedVersion) && id(a.agreementId) && id(a.memberId))
  requireValid(a.kind === 'joined_role' ? a.roleId !== undefined && id(a.roleId) :
    a.kind === 'new_group_owner' && a.roleId === undefined)
  list(a.abilityIds, ability => ability)
  requireValid(a.abilityIds.length && a.abilityIds.every(token))
}

function pending(value: unknown) {
  const result = value as GroupPermissionCalls['groups.approvals.list'][1]
  record(result, ['cards', 'agreements'])
  list(result.cards, c => c.approvalId)
  for (const c of result.cards) requireValid(['open', 'nothing', 'sending', 'today'].includes(card(c).state))
  list(result.agreements, a => JSON.stringify([a.groupId, a.botId, a.agreementId]))
  for (const a of result.agreements) agreement(a)
  return result
}

/** Profile-scoped, already verified by GroupService. No read-before-write:
 * an exact opId retry must still work after the card disappears from the list. */
export function approvalHandlers(session: Session, uncapped?: () => boolean): GroupPermissionHandlers {
  const handlers: GroupPermissionHandlers = {}
  const { lifetime } = session
  if (lifetime.aborted || !Array.isArray(session.methods)) return handlers
  function bind<M extends Method>(method: M,
    read: (value: unknown, input: GroupPermissionCalls[M][0]) => GroupPermissionCalls[M][1]) {
    return async (input: GroupPermissionCalls[M][0], signal?: AbortSignal) => {
      const active = signal ? AbortSignal.any([lifetime, signal]) : lifetime
      const current = () => !active.aborted && session.lifetime === lifetime &&
        Array.isArray(session.methods) && session.methods.includes(method)
      try {
        const flags = method === 'groups.approvals.revise' ? { approvals: uncapped?.() === true } : undefined
        requireValid(current() && validPermissionInput(method, input, flags))
        if ('approvalId' in input) requireValid(id(input.approvalId))
        if (method === 'groups.approvals.revise') {
          const edit = input as GroupPermissionCalls['groups.approvals.revise'][0]
          requireValid(edit.text !== undefined || edit.memberIds || edit.withoutOthersSource)
          if (edit.text !== undefined) requireValid(visibleAnswer(edit.text))
          if (edit.memberIds) requireValid(edit.memberIds.length)
        }
        const intent = structuredClone(input)
        const value = await session.call(method, structuredClone(intent), active)
        requireValid(current())
        const reply = structuredClone(read(value, intent))
        requireValid(current())
        return reply
      } catch (error) {
        const code = current() && error instanceof DomainRpcError &&
          ['approval_void', 'expired', 'id_conflict', 'stale_revision', 'not_available', 'readers_changed', 'limit'].includes(error.code)
          ? error.code : 'cannot_check'
        throw new DomainRpcError(code, 'Group approval unavailable.')
      }
    }
  }
  for (const method of approvalMethods) {
    if (!session.methods.includes(method)) continue
    switch (method) {
      case 'groups.approvals.list':
        handlers[method] = bind(method, pending)
        break
      case 'groups.approvals.decide':
        handlers[method] = bind(method, (value, input) => {
          const c = card(value)
          requireValid(c.approvalId === input.approvalId && c.digest === input.digest)
          requireValid(input.decision === 'reject' ? c.state === 'rejected' :
            c.state === 'void' || (input.decision === 'once' ? c.state === 'sent' : c.state === 'today' || c.state === 'ended'))
          return c
        })
        break
      case 'groups.approvals.end':
        handlers[method] = bind(method, (value, input) => {
          const c = card(value)
          requireValid(c.approvalId === input.approvalId && c.state === 'ended')
          return c
        })
        break
      case 'groups.approvals.revise':
        handlers[method] = bind(method, (value, input) => {
          const c = card(value)
          requireValid((c.state === 'open' || c.state === 'nothing') &&
            c.approvalId !== input.approvalId && c.digest !== input.digest)
          if (input.text !== undefined) requireValid(c.text === input.text)
          if (input.memberIds) {
            const selected = new Set(input.memberIds)
            requireValid(c.conversationId && selected.size === c.audience.readers.length &&
              c.audience.readers.every(r => selected.has(r.memberId)))
          }
          return c
        })
    }
  }
  return handlers
}
