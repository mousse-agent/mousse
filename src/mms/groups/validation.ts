import {
  isGroupMessageText as text,
  GROUP_CHAT_METHODS,
  type GroupCalls,
  type GroupEditCalls,
  type GroupMethod,
  type GroupSummary,
  type HostedGroupMethod
} from '../../shared/groups'

type Rule = (value: unknown) => boolean
type Fields = Record<string, Rule>

function exact(required: Fields, optional: Fields = {}): Rule {
  return (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return false
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') return false
      const rule = Object.hasOwn(required, key)
        ? required[key]
        : Object.hasOwn(optional, key)
          ? optional[key]
          : undefined
      const field = Object.getOwnPropertyDescriptor(value, key)!
      if (!rule || !field.enumerable || !('value' in field) || !rule(field.value)) return false
    }
    return Object.keys(required).every((key) => Object.hasOwn(value, key))
  }
}

const id: Rule = (v) => typeof v === 'string' && /^[a-f0-9]{32}$/.test(v)
const count: Rule = (v) =>
  typeof v === 'string' && /^(0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 0x7fffffffffffffffn
const sequence: Rule = (v) => count(v) && v !== '0'
const flag: Rule = (v) => typeof v === 'boolean'
const size: Rule = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff
const cursor: Rule = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(v)
const name: Rule = (v) =>
  typeof v === 'string' &&
  !!v &&
  !/^\p{White_Space}|\p{White_Space}$/u.test(v) &&
  v.normalize() === v &&
  [...v].length <= 120 &&
  !/[\p{Cc}\p{Cs}]/u.test(v)
const role: Rule = (v) => v === 'owner' || v === 'admin' || v === 'member'
const group = { groupId: id }
const channel = { ...group, channelId: id }
const channelSummary = { channelId: id, name, isGeneral: flag, unread: size }
const list =
  (rule: Rule, key?: string, max = 256): Rule =>
  (v) =>
    Array.isArray(v) &&
    v.length <= max &&
    v.every((item) => rule(item)) &&
    new Set(key ? v.map((item) => item[key]) : v).size === v.length
const summary = {
  ...group,
  name,
  revision: count,
  myMemberId: id,
  role,
  membersCanAddChannels: flag,
  membersCanInvite: flag,
  channels: list(exact(channelSummary), 'channelId')
}
const member = exact({ memberId: id, name, role })
const bot = exact({ botId: id, name, ownerMemberId: id, online: flag })
const message = exact({ messageId: id, sequence, memberId: id, text })
// Client operation tokens: 1-128 ASCII letters, digits or `-_:.` (the child's journal key).
const token: Rule = (v) => typeof v === 'string' && /^[A-Za-z0-9_:.-]{1,128}$/.test(v)
// An opaque Join locator the user pasted. Printable ASCII only; the child parses it.
const locator: Rule = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,4096}$/.test(v)
const hex: Rule = (v) => typeof v === 'string' && /^(?:[a-f0-9]{2}){1,64}$/.test(v)
const millis: Rule = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const host: Rule = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,261}$/.test(v)
const op = { opId: token }
const edit = { ...group, ...op, expectedRevision: count }
const roster = { name, memberIds: list(id), botIds: list(id) }
const revision = exact({ revision: count })
const saved = exact({ revision: count, channelId: id })
const memberInvite = exact({ ...group, inviteId: id, purpose: (v) => v === 'member', locator, expires: millis })
const joinOp = { operationId: token }
const joinResult: Rule = (v) =>
  exact({ ...joinOp, state: (s) => s === 'pending', comparison: hex, expires: millis })(v) ||
  exact({ ...joinOp, state: (s) => s === 'joined', ...group, memberId: id }, { channelId: id })(v) ||
  exact({ ...joinOp, state: (s) => s === 'failed', errorCode: (c) => c === 'closed' })(v) ||
  exact({ ...joinOp, state: (s) => s === 'cancelled' })(v)
const page = exact({ ...channel, head: count, messages: list(message, 'messageId', 12) })
const editInputs = {
  'groups.invite': (v: unknown) =>
    exact({ ...group, ...op, action: (a) => a === 'invite.issue', purpose: (p) => p === 'member', expires: millis })(v) ||
    exact({ ...group, ...op, action: (a) => a === 'invite.revoke', inviteId: id })(v),
  'groups.pending.list': exact(group, { cursor: id }),
  'groups.pending.decide': exact({ ...edit, requestId: id, approve: flag }),
  'groups.commands.status': exact({ ...group, ...op }),
  'groups.channels.create': exact({ ...edit, ...roster }),
  'groups.channels.update': exact({ ...edit, ...roster, channelId: id }),
  'groups.history': exact({ ...channel, before: sequence }),
  'groups.permissions': exact({ ...edit, membersCanAddChannels: flag, membersCanInvite: flag }),
  'groups.join.preview': exact({ locator }),
  'groups.join': exact({ ...joinOp, locator, displayName: name }),
  'groups.join.status': exact(joinOp),
  'groups.join.cancel': exact(joinOp)
} satisfies Record<keyof GroupEditCalls, Rule>
const editOutputs = {
  'groups.invite': (v: unknown) => memberInvite(v) || revision(v),
  'groups.pending.list': exact(
    { ...group, requests: list(exact({ requestId: id, displayName: name, comparison: hex, expires: millis }), 'requestId', 16) },
    { next: id }
  ),
  'groups.pending.decide': revision,
  'groups.commands.status': exact({ ...op, state: (s) => s === 'committed', result: (r) => memberInvite(r) || saved(r) || revision(r) }),
  'groups.channels.create': saved,
  'groups.channels.update': saved,
  'groups.history': page,
  'groups.permissions': revision,
  'groups.join.preview': exact({ kind: (k) => k === 'standalone', host, fingerprint: hex, expires: millis }),
  'groups.join': joinResult,
  // `retry`: the server holds no request for a join whose reply was lost (newer clients).
  'groups.join.status': (v) => joinResult(v) || exact({ ...joinOp, state: (s) => s === 'retry' })(v),
  'groups.join.cancel': (v) => joinResult(v) || exact({ ...joinOp, state: (s) => s === 'retry' })(v)
} satisfies Record<keyof GroupEditCalls, Rule>

const inputs: Record<GroupMethod, Rule> = {
  ...editInputs,
  'groups.list': exact({}, { cursor }),
  'groups.info': exact(group),
  'groups.channels.info': exact(channel),
  'groups.open': exact(channel, { after: count }),
  'groups.send': exact({
    ...channel,
    clientMessageId: id,
    text,
    mentions: (v) => Array.isArray(v) && v.length === 0 && Reflect.ownKeys(v).length === 1
  })
}
export const methods = Object.keys(inputs) as GroupMethod[]
const outputs: Record<GroupMethod, Rule> = {
  'groups.list': exact({ groups: list(exact(summary), 'groupId') }, { next: cursor }),
  'groups.info': exact({
    ...summary,
    retentionDays: size,
    members: list(member, 'memberId'),
    bots: list(bot, 'botId')
  }),
  'groups.channels.info': exact({
    ...channelSummary,
    ...group,
    revision: count,
    memberIds: list(id),
    botIds: list(id),
    canManage: flag,
    adminsOnly: flag,
    muted: flag
  }),
  'groups.open': page,
  'groups.send': exact({ ...channel, clientMessageId: id, messageId: id, sequence }),
  ...editOutputs
}
/** The five chat methods a version 1 client advertises. */
export const chatMethods: readonly GroupMethod[] = GROUP_CHAT_METHODS

export function validInput<M extends GroupMethod>(
  method: M,
  value: unknown
): value is GroupCalls[M][0] {
  return Object.hasOwn(inputs, method) && inputs[method](value)
}

function validSummary(value: GroupSummary) {
  return (
    value.channels.filter((c) => c.isGeneral).length === 1 &&
    value.channels.every((c) =>
      c.isGeneral ? c.name === 'general' : c.name.toLowerCase() !== 'general'
    )
  )
}

// A page may start at the retained tail, but an explicit cursor must never
// advance across a gap. Counters travel as strings even above 2^53.
export function validReply<M extends GroupMethod>(
  method: M,
  anyInput: GroupCalls[GroupMethod][0],
  value: unknown
): value is GroupCalls[M][1] {
  const input = anyInput as GroupCalls[(typeof GROUP_CHAT_METHODS)[number]][0]
  if (!outputs[method](value)) return false
  if (Object.hasOwn(editOutputs, method)) return validEdit(method as keyof GroupEditCalls, anyInput, value)
  const result = value as GroupCalls[(typeof GROUP_CHAT_METHODS)[number]][1]
  if ('groups' in result)
    return (
      result.groups.every(validSummary) &&
      (!result.next || !('cursor' in input) || result.next !== input.cursor)
    )
  if (!('groupId' in input) || input.groupId !== result.groupId) return false
  if ('members' in result) {
    const members = new Map(result.members.map((m) => [m.memberId, m.role]))
    return (
      validSummary(result) &&
      members.get(result.myMemberId) === result.role &&
      result.bots.every((b) => members.has(b.ownerMemberId))
    )
  }
  if (!('channelId' in input) || result.channelId !== input.channelId) return false
  if ('isGeneral' in result)
    return result.isGeneral
      ? result.name === 'general' && !result.canManage
      : result.name.toLowerCase() !== 'general'
  if ('clientMessageId' in result)
    return 'clientMessageId' in input && result.clientMessageId === input.clientMessageId
  const after = 'after' in input && input.after !== undefined ? BigInt(input.after) : undefined
  const head = BigInt(result.head)
  if (!result.messages.length) return head === (after ?? 0n)
  const start = head - BigInt(result.messages.length)
  return (
    (after === undefined || start === after) &&
    result.messages.every((item, i) => BigInt(item.sequence) === start + BigInt(i + 1))
  )
}

// Replies echo what they answer: the same Group, channel, operation or a contiguous older page.
function validEdit(method: keyof GroupEditCalls, input: unknown, value: unknown): boolean {
  const i = input as Record<string, unknown>
  const r = value as Record<string, unknown>
  if ('groupId' in i && 'groupId' in r && r.groupId !== i.groupId) return false
  if ('operationId' in r && r.operationId !== i.operationId) return false
  if (method === 'groups.commands.status') {
    const result = r.result as Record<string, unknown>
    return r.opId === i.opId && (!('groupId' in result) || result.groupId === i.groupId)
  }
  if (method === 'groups.channels.update') return r.channelId === i.channelId
  if (method === 'groups.invite')
    return i.action === 'invite.issue' ? 'inviteId' in r && r.expires === i.expires : !('inviteId' in r)
  if (method === 'groups.history') {
    const page = value as GroupCalls['groups.history'][1]
    if (page.channelId !== i.channelId) return false
    // The page ends at min(head, before - 1): a cursor past the head reads the newest messages.
    const head = BigInt(page.head)
    const requested = BigInt(i.before as string) - 1n
    const end = head < requested ? head : requested
    const start = end - BigInt(page.messages.length) + 1n
    return (
      (!page.messages.length || start >= 1n) &&
      page.messages.every((m, n) => BigInt(m.sequence) === start + BigInt(n))
    )
  }
  if (method === 'groups.pending.list')
    return !('next' in r) || !('cursor' in i) || r.next !== i.cursor
  return true
}

const hostedOp = { operationId: id }
const hostedInputs: Record<HostedGroupMethod, Rule> = {
  'groups.hosted.state': exact({}),
  'groups.hosted.prepare': exact({ draftId: id, target: (v) => v === 'hosted' }),
  'groups.hosted.create': exact(
    {
      opId: id,
      target: (v) =>
        v === 'hosted' ||
        exact({ serverHandle: (h) => typeof h === 'string' && h.length > 0 && h.length <= 256 })(v),
      name,
      displayName: name
    },
    {
      projectId: (v) => typeof v === 'string' && v.length <= 256,
      agentIds: (v) => Array.isArray(v) && v.length <= 64 && v.every((a) => typeof a === 'string' && a.length <= 256)
    }
  ),
  'groups.hosted.status': exact(hostedOp),
  'groups.hosted.cancel': exact(hostedOp)
}
export const hostedMethods = Object.keys(hostedInputs) as HostedGroupMethod[]

export function validHostedInput(method: HostedGroupMethod, value: unknown): boolean {
  return Object.hasOwn(hostedInputs, method) && hostedInputs[method](value)
}
