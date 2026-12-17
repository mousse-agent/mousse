import {
  isGroupMessageText as text,
  type GroupCalls,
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
const inputs: Record<GroupMethod, Rule> = {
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
  'groups.open': exact({ ...channel, head: count, messages: list(message, 'messageId', 12) }),
  'groups.send': exact({ ...channel, clientMessageId: id, messageId: id, sequence })
}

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
  input: GroupCalls[GroupMethod][0],
  value: unknown
): value is GroupCalls[M][1] {
  if (!outputs[method](value)) return false
  const result = value as GroupCalls[GroupMethod][1]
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
