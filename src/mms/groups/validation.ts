import type { ComputerResponderMethod } from '../../shared/bridge/computerGroups'
import type { ResponderCalls, ResponderComputerCalls } from '../../shared/groupResponders'
import { ROLLUP_SOURCES, type RollupCalls, type RollupRequest } from '../../shared/groupRollups'
import type { ChannelScheduleCalls, ScheduleTime } from '../../shared/groupSchedules'
import { MAX_GROUP_TOOLS, type GroupToolsCalls } from '../../shared/groupTools'
import { isTimeZone } from '../scheduled/computeNextRun'
import type { GroupAudience, GroupPermissionCalls, GroupPermissionMethod, PrivatePage } from '../../shared/groupPermissions'
import { validDraftInput } from './private/drafts'
import type { GroupChange, GroupChangeCalls, GroupChangeMethod } from '../../shared/groupChanges'
import { GROUP_FILE_CHUNK, isGroupFileSize, type GroupFileCalls, type GroupFileMethod } from '../../shared/groupFiles'
import type { GroupMessageMethod, GroupMessagesEvent } from '../../shared/groupMessages'
import { GROUP_PICTURE_BYTES, type GroupPictureCalls, type GroupPictureMethod } from '../../shared/groupPictures'
import {
  isGroupMessageBody,
  isGroupMessageText as text,
  isReadGroupMessageText as readText,
  GROUP_CHAT_METHODS,
  type GroupBotCalls,
  type GroupLimits,
  type GroupUncapped,
  type GroupCalls,
  type GroupEditCalls,
  type GroupMethod,
  type GroupServerCalls,
  type GroupSummary,
  type GroupTransferCalls,
  type GroupWatchEvent,
  type GroupWatched,
  type GroupWatchInput,
  type GroupCachedInput,
  type GroupUnsent,
  type GroupUnsentCalls,
  type GroupUnsentMethod,
  type HostedGroupMethod
} from '../../shared/groups'
import type { KeptChannel } from './messageCache'
export { validMessageFiles } from './messageRules'
import { answersMessages, fileInfo, index, isWholeCopy, message, messageEvents, messageInputs, messageOutputs, packedCopy, sendDetails, sha256, validMessageFiles, validPlace, validPlacement, written, yes } from './messageRules'
import { ANY, count, exact, flag, id, inputList, list, millis, sequence, size, token, type Fields, type Rule } from './rules'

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
const channelSummary = { channelId: id, name, isGeneral: flag, unread: size, unreadReplies: size }
const channelSummaryOpt = { maxRead: count }
const summary = {
  ...group,
  name,
  revision: count,
  myMemberId: id,
  role,
  membersCanAddChannels: flag,
  membersCanInvite: flag,
  channels: list(exact(channelSummary, channelSummaryOpt), 'channelId', ANY)
}
const discoveredSummary = exact({
  ...group,
  spaceId: id,
  name,
  discovered: (v) => v === true,
  owned: flag,
  epoch: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0,
  channels: (v) => Array.isArray(v) && v.length === 0
})
// A Group that cannot be read right now: its last known name and a code for the reason.
const unreachableSummary = exact({
  ...group,
  name,
  unreachable: (v) => typeof v === 'string' && /^[a-z0-9_]{1,40}$/.test(v),
  channels: (v) => Array.isArray(v) && v.length === 0
})
const fingerprint: Rule = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
const member = exact({ memberId: id, name, role }, { picture: fingerprint, follows: fingerprint })
export const validAudienceInput = exact(channel)
const channelAudience = exact({
  ...channel, revision: count, open: flag,
  readers: list(exact({
    memberId: id, name, role, because: list((why) => why === 'member' || why === 'botOwner')
  }), 'memberId', ANY),
  bots: list(exact({ botId: id, name, ownerMemberId: id }), 'botId', ANY)
})

/** One client snapshot. Never combine a list of members from one revision with bots from another. */
export function readChannelAudience(
  place: GroupPermissionCalls['groups.audience'][0], value: unknown
): GroupAudience | undefined {
  if (!validAudienceInput(place) || !channelAudience(value)) return
  const reply = value as {
    groupId: string; channelId: string; revision: string; open: boolean
    readers: { memberId: string; name: string; because: string[] }[]
    bots: { botId: string; name: string; ownerMemberId: string }[]
  }
  const version = Number(reply.revision)
  if (reply.groupId !== place.groupId || reply.channelId !== place.channelId ||
      !Number.isSafeInteger(version) || !reply.readers.length) return
  const owners = new Map(reply.bots.map((bot) => [bot.ownerMemberId, bot.botId]))
  const readers: GroupAudience['readers'] = []
  for (const { memberId, name, because } of reply.readers) {
    const botId = owners.get(memberId)
    if (!because.length || because.includes('botOwner') !== !!botId) return
    owners.delete(memberId)
    if (because.includes('member')) readers.push({ memberId, name, why: 'member' })
    else readers.push({ memberId, name, why: 'bot_owner', botId })
  }
  if (owners.size) return
  return {
    version, everyone: reply.open, readers, laterReadEarlier: true,
    bots: reply.bots.map(({ botId, name }) => ({ botId, name }))
  }
}
const look: Rule = (v) =>
  typeof v === 'string' && v.length <= 64 && /^v1(?:\|[a-z0-9_]{1,16}){5}$/.test(v)
const bot = exact(
  { botId: id, name, ownerMemberId: id, online: flag },
  { look, inactive: (v) => v === true }
)
const draftFiles: Rule = (v) => Array.isArray(v) && v.length > 0 && list(exact({ ...fileInfo, fileId: id }), 'fileId', ANY)(v)
// An opaque Join locator the user pasted. Printable ASCII only; the child parses it.
const locator: Rule = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,4096}$/.test(v)
const hex: Rule = (v) => typeof v === 'string' && /^(?:[a-f0-9]{2}){1,64}$/.test(v)
const host: Rule = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,261}$/.test(v)
const op = { opId: token }
const edit = { ...group, ...op, expectedRevision: count }
const version: Rule = (v) => Number.isSafeInteger(v) && (v as number) >= 0
const privatePlace = { ...group, conversationId: id }
const people = { memberIds: inputList(id, undefined, ANY), botIds: inputList(id, undefined, ANY) }
const privateSend = { clientMessageId: id, text, mentions: inputList(id, undefined, 32), audienceVersion: version }
const revisionChange = { ...group, ...op, expectedVersion: version }
const requestChange = { ...group, ...op, requestId: token }
const approval = { ...op, approvalId: token }
const digest: Rule = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const person = exact({ kind: (v) => v === 'person', memberId: id })
const namedRole = exact({ kind: (v) => v === 'role', roleId: id })
const everyone = exact({ kind: (v) => v === 'everyone' })
const holders = inputList((v) => person(v) || namedRole(v) || everyone(v), undefined, ANY)
const abilityShape = exact({ abilityId: token, version, to: holders }, {
  scope: inputList(token), tools: inputList(exact({ id: token, digest }), 'id'), alone: flag
})
const abilityChange = (adding: boolean): Rule => value => {
  if (!abilityShape(value)) return false
  const { abilityId, to, scope, tools } = value as GroupPermissionCalls['groups.rights.save'][0]['abilities'][number]
  if (abilityId !== 'free_busy' && abilityId !== 'create_event') return tools === undefined
  if (!scope) return tools === undefined && (!adding || !to.length)
  if (adding && ((!scope.length && to.length) || (tools?.length ?? 0) !== scope.length)) return false
  return (tools ?? []).every(tool => scope.includes(tool.id))
}
const aboutText = (uncapped = false): Rule =>
  (v: unknown) => typeof v === 'string' && (uncapped || v.length <= 2000) && !/[\u0000\p{Cs}]/u.test(v)
const reviseText = (uncapped = false): Rule =>
  (v: unknown) => text(v) && (uncapped || [...v].length <= 4000)
const rights = (adding: boolean, botTextUncapped = false) => ({
  about: aboutText(botTextUncapped),
  skills: inputList(token),
  abilities: inputList(abilityChange(adding), 'abilityId')
})
const admission = { ...channel, ...op, ...rights(true), mousseBotId: token, snapshotId: digest }
const admissionOptions = { privateAnswers: holders }

// Keep proposed phone inputs separate from local window permissions. memberId
// names the Group: it is the owner's on each of their devices, and a groupId
// holds on one device only. It is a claim to compare with the authenticated
// Group binding, never authority.
const phoneGroup = { memberId: id }
const { groupId: _ownGroup, ...phoneAdmission } = admission
const phoneInputs = {
  'groups.phone.personal.list': exact(phoneGroup),
  'groups.phone.personal.add': exact({ ...phoneAdmission, ...phoneGroup }, admissionOptions),
  'groups.phone.personal.status': exact({ ...phoneGroup, ...op })
}

export function validPhoneProposal(method: string, value: unknown): boolean {
  return Object.hasOwn(phoneInputs, method) && phoneInputs[method as keyof typeof phoneInputs](value)
}

// Same-account computer calls carry cross-device spaceId (never a per-device groupId) and no claimed memberId;
// B resolves spaceId to its own joined Group and reads its own verified Group session.
const computerSpace = { spaceId: id }
const computerAdmission = { ...computerSpace, channelId: id, ...op, ...rights(true), mousseBotId: token, snapshotId: digest }
const computerInputs = {
  'groups.computer.personal.list': exact(computerSpace),
  'groups.computer.personal.add': exact(computerAdmission, admissionOptions)
}

export function validComputerProposal(method: string, value: unknown): boolean {
  return Object.hasOwn(computerInputs, method) && computerInputs[method as keyof typeof computerInputs](value)
}

const permissionInputs: Record<GroupPermissionMethod, Rule> = {
  'groups.features': exact(group),
  'groups.audience': (v) => validAudienceInput(v) || exact({ ...channel, conversationId: id })(v),
  'groups.private.preview': exact({ ...channel, ...people }, { under: id }),
  'groups.private.list': exact(group, { channelId: id }),
  'groups.private.start': exact({ ...channel, ...people, ...privateSend }, { under: id }),
  'groups.private.open': exact(privatePlace, { after: count }),
  'groups.private.history': exact({ ...privatePlace, before: sequence }),
  'groups.private.send': exact({ ...privatePlace, ...privateSend }),
  'groups.private.people': exact({ ...privatePlace, ...people, ...op, audienceVersion: version }),
  'groups.private.drafts.list': (v) => validDraftInput('groups.private.drafts.list', v),
  'groups.private.drafts.save': (v) => validDraftInput('groups.private.drafts.save', v),
  'groups.requests.list': exact(channel, { conversationId: id }),
  'groups.requests.cancel': exact(requestChange),
  'groups.requests.confirm': exact({ ...requestChange, digest, yes: flag }),
  'groups.requests.mine': exact(requestChange),
  'groups.roles.list': exact(group),
  'groups.roles.save': exact({ ...revisionChange, name, memberIds: people.memberIds }, { roleId: id }),
  'groups.roles.remove': exact({ ...revisionChange, roleId: id }),
  'groups.rights.read': exact({ ...group, botId: id }),
  'groups.rights.save': exact({ ...revisionChange, ...rights(false), botId: id }, { privateAnswers: holders, rolesVersion: version }),
  'groups.rights.agree': exact({ ...revisionChange, botId: id, agreementId: token, yes: flag }),
  'groups.personal.list': exact(group),
  'groups.tools.list': exact(group),
  'groups.tools.signIn': exact({ ...group, toolId: token, attemptId: token }),
  'groups.tools.cancel': exact({ ...group, attemptId: token }),
  'groups.tools.remove': exact({ ...group, toolId: token, ...op }),
  'groups.personal.add': exact(admission, admissionOptions),
  'groups.phone.review.list': exact({}),
  'groups.phone.review.confirm': exact({ ...group, reviewId: id, digest }),
  'groups.phone.review.end': exact({ ...group, reviewId: id }),
  'groups.approvals.list': exact({}),
  'groups.approvals.decide': exact({ ...approval, digest, decision: (v) => v === 'once' || v === 'today' || v === 'reject' }),
  'groups.approvals.revise': exact({ ...approval, digest }, {
    text: (v) => text(v) && [...v].length <= 4000, memberIds: people.memberIds, withoutOthersSource: (v) => v === true
  }),
  'groups.approvals.end': exact(approval),
  'groups.receipts.list': exact({ ...group, botId: id }, { cursor })
}

const receiptLine = exact({
  // What is read back takes any number of bots: a newer writer may record more than three.
  id, at: version, askerId: id, botIds: list(id, undefined, ANY),
  ability: v => ['answer', 'free_busy', 'calendar_details', 'create_event', 'files', 'project_status', 'deploy', 'private_answers'].includes(v as string),
  result: v => ['read', 'done', 'refused', 'unknown', 'sent_with_ok'].includes(v as string)
})
const receiptPage = exact({ receipts: list(receiptLine, 'id', 50) }, { next: cursor })
type Receipts = GroupPermissionCalls['groups.receipts.list']
export function validReceiptPage(input: Receipts[0], value: unknown): value is Receipts[1] {
  if (!receiptPage(value)) return false
  const { next, receipts } = value as Receipts[1]
  return (!next || (receipts.length > 0 && next !== input.cursor)) &&
    receipts.every(r => r.botIds.includes(input.botId) && (r.result !== 'sent_with_ok' || r.ability === 'private_answers'))
}

export function validPermissionInput<M extends GroupPermissionMethod>(
  method: M,
  value: unknown,
  uncapped?: Partial<GroupUncapped>
): value is GroupPermissionCalls[M][0] {
  if (!Object.hasOwn(permissionInputs, method)) return false
  if (method === 'groups.rights.save' && uncapped?.botText === true)
    return exact({ ...revisionChange, ...rights(false, true), botId: id }, { privateAnswers: holders, rolesVersion: version })(value)
  if (method === 'groups.personal.add' && uncapped?.botText === true)
    return exact({ ...channel, ...op, ...rights(true, true), mousseBotId: token, snapshotId: digest }, admissionOptions)(value)
  if (method === 'groups.approvals.revise' && uncapped?.approvals === true)
    return exact({ ...approval, digest }, {
      text: reviseText(true), memberIds: people.memberIds, withoutOthersSource: (v) => v === true
    })(value)
  return permissionInputs[method](value)
}
const roster = { name, memberIds: list(id, undefined, ANY), botIds: list(id, undefined, ANY) }
const revision = exact({ revision: count })
const saved = exact({ revision: count, channelId: id })
const memberInvite = exact({ ...group, inviteId: id, purpose: (v) => v === 'member', locator, expires: millis })
const joinOp = { operationId: token }
const joinResult: Rule = (v) =>
  exact({ ...joinOp, state: (s) => s === 'pending', comparison: hex, expires: millis })(v) ||
  exact({ ...joinOp, state: (s) => s === 'joined', ...group, memberId: id }, { channelId: id })(v) ||
  exact({ ...joinOp, state: (s) => s === 'failed', errorCode: (c) => c === 'closed' })(v) ||
  exact({ ...joinOp, state: (s) => s === 'cancelled' })(v)
// A private conversation has its own numbers, one after the other. What is read back is taken at any size: a newer
// writer may send more than this one does (`sendFields` keeps its limits).
const privateMessage = { messageId: id, sequence, memberId: id, text: readText }
const privateDetails = { botId: id, mentions: list(id, undefined, ANY), files: validMessageFiles, fallback: (v: unknown) => v === true }
const pageWith = (max: number) => exact(
  { ...channel, head: count, messages: list(exact(privateMessage, privateDetails), 'messageId', max) },
  { floor: count, maxRead: count }
)
const page = pageWith(12)
// `groups.private.open` with an explicit `after` cursor returns up to `CONTINUATION` (64) messages.
const continuationPage = pageWith(64)
// A floor never passes the head, and every message returned is after it.
function aboveFloor(value: unknown) {
  const p = value as { head: string; floor?: string; messages: { sequence: string }[] }
  if (p.floor === undefined) return true
  const floor = BigInt(p.floor)
  return floor <= BigInt(p.head) && p.messages.every((m) => BigInt(m.sequence) > floor)
}
const keptChannel = exact(
  {
    ...channel,
    ...packedCopy.required,
    v: (v) => v === 3,
    myMemberId: id,
    days: size,
    keptUntil: millis,
    members: list(member, 'memberId', ANY),
    bots: list(bot, 'botId', ANY)
  },
  packedCopy.optional
)
/** A file of the message cache: the exact shape, with every message between its floor and head. */
export const validKept = (value: unknown): value is KeptChannel => keptChannel(value) && isWholeCopy(value as KeptChannel)
export const validCachedInput = exact(channel) as (value: unknown) => value is GroupCachedInput
// A mute is personal: it answers with the channel and its new state, never a revision.
const muteState = exact({ ...channel, muted: flag })
const editInputs = {
  'groups.invite': (v: unknown) =>
    exact({ ...group, ...op, action: (a) => a === 'invite.issue', purpose: (p) => p === 'member', expires: millis })(v) ||
    exact({ ...group, ...op, action: (a) => a === 'invite.revoke', inviteId: id })(v),
  'groups.pending.list': exact(group, { cursor: id }),
  'groups.pending.decide': exact({ ...edit, requestId: id, approve: flag }),
  'groups.commands.status': exact({ ...group, ...op }),
  // A new channel has no bots: none can be added to one.
  'groups.channels.create': exact({ ...edit, ...roster, botIds: list(id, undefined, 0) }),
  'groups.channels.update': exact({ ...edit, ...roster, channelId: id }),
  'groups.permissions': exact({ ...edit, membersCanAddChannels: flag, membersCanInvite: flag }),
  'groups.retention': exact({ ...edit, retentionDays: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 36500 }),
  'groups.channels.posting': exact({ ...edit, channelId: id, adminsOnly: flag }),
  'groups.channels.mute': exact({ ...group, ...op, channelId: id, muted: flag }),
  'groups.leave': exact(edit),
  'groups.delete': exact(edit),
  'groups.join.preview': exact({ locator }),
  'groups.join': exact({ ...joinOp, locator, displayName: name }),
  'groups.join.status': exact(joinOp),
  'groups.join.cancel': exact(joinOp)
} satisfies Record<keyof GroupEditCalls, Rule>
const editOutputs = {
  'groups.invite': (v: unknown) => memberInvite(v) || revision(v),
  'groups.pending.list': exact(
    { ...group, requests: list(exact({ requestId: id, displayName: name, comparison: hex, expires: millis }), 'requestId', ANY) },
    { next: id }
  ),
  'groups.pending.decide': revision,
  'groups.commands.status': exact({
    ...op,
    state: (s) => s === 'committed',
    result: (r) => memberInvite(r) || saved(r) || transferReceipt(r) || revision(r) || muteState(r)
  }),
  'groups.channels.create': saved,
  'groups.channels.update': saved,
  'groups.permissions': revision,
  'groups.retention': revision,
  'groups.channels.posting': revision,
  'groups.channels.mute': muteState,
  'groups.leave': revision,
  'groups.delete': revision,
  // A Mousse Plus invitation names no server: Plus finds its node when the join asks for a pass.
  'groups.join.preview': (v) =>
    // Without `trust` (an older client) it is a server this profile knows: any other is refused before this answer.
    exact({ kind: (k) => k === 'standalone' || k === 'device', host, fingerprint: hex, expires: millis },
      { trust: t => t === 'known' || t === 'new' || t === 'changed' })(v) ||
    exact({ kind: (k) => k === 'managed', expires: millis })(v),
  'groups.join': joinResult,
  // `retry`: the server holds no request for a join whose reply was lost (newer clients).
  // `replay`: a hosted application whose reply was lost before any receipt; only applying again can send it.
  'groups.join.status': (v) => joinResult(v) || exact({ ...joinOp, state: (s) => s === 'retry' || s === 'replay' })(v),
  'groups.join.cancel': (v) => joinResult(v) || exact({ ...joinOp, state: (s) => s === 'retry' })(v)
} satisfies Record<keyof GroupEditCalls, Rule>

// Members' own bots: read, and taken out.
const botInputs = {
  'groups.bots.remove': exact({ ...edit, botId: id }),
  'groups.bots.pending': exact(group)
} satisfies Record<keyof GroupBotCalls, Rule>
const botOutputs = {
  'groups.bots.remove': revision,
  'groups.bots.pending': exact({ ...group, bots: list(exact({ botId: id, name, ownerMemberId: id }), 'botId', ANY) })
} satisfies Record<keyof GroupBotCalls, Rule>

// Creating on the profile's own server (D4). Handles are the client's opaque one-use tokens.
const handle = token
const errorCode: Rule = (v) => typeof v === 'string' && /^[a-z_]{1,48}$/.test(v)
// A setup link and its code, as the user pasted them: printable text and spaces, never logged or echoed.
const privateInput: Rule = (v) => typeof v === 'string' && v.length <= 8192 && /^[\x20-\x7e]+$/.test(v) && !!v.trim()
const created = exact({ state: (s) => s === 'created', ...group, channelId: id })
const creationState: Rule = (v) =>
  created(v) ||
  exact({ state: (s) => s === 'pending' })(v) ||
  exact({ state: (s) => s === 'failed', errorCode })(v)
const deviceOp = { operationId: token }
// SHA-256 of the private server key, as the pinned client prints it.
const serverInputs = {
  'groups.protect': exact({ value: privateInput }),
  'groups.connect': exact({ intent: (v) => v === 'create', locator: (v) => v === 'server_link', codeHandle: handle }),
  'groups.confirm': exact({ ...deviceOp, decision: (v) => v === 'connect', candidateId: handle }),
  // Only a private server here: a hosted create goes through MMS, which supplies its passes.
  'groups.create': exact({ ...op, target: exact({ serverHandle: handle }), name, displayName: name }),
  'groups.status': exact(deviceOp),
  'groups.devices': (v: unknown) =>
    exact({ ...group, action: a => a === 'link' })(v) ||
    exact({ ...group, action: (a) => a === 'list' }, { cursor: id, revoked: flag })(v) ||
    exact({ ...edit, action: (a) => a === 'approve', requestId: id })(v) ||
    exact({ ...edit, action: (a) => a === 'revoke', deviceId: id })(v) ||
    exact({ ...deviceOp, action: (a) => a === 'add', group: id, memberId: id }, { server: fingerprint })(v) ||
    exact({ ...deviceOp, action: (a) => a === 'add', locator })(v)
} satisfies Record<keyof GroupServerCalls, Rule>
const serverOutputs = {
  'groups.protect': exact({ codeHandle: handle }),
  'groups.connect': exact({
    candidateId: handle,
    host,
    fingerprint,
    trust: (t) => t === 'verified' || t === 'mismatch' || t === 'new' || t === 'changed',
    capabilities: (c) => Array.isArray(c) && c.length === 1 && c[0] === 'create'
  }),
  'groups.confirm': (v: unknown) =>
    exact({ state: (s) => s === 'ready', serverHandle: handle })(v) ||
    exact({ state: (s) => s === 'failed', errorCode })(v),
  'groups.create': creationState,
  'groups.status': (v: unknown) => creationState(v) || exact({ state: (s) => s === 'retry' })(v),
  'groups.devices': (v: unknown) =>
    exact({ ...group, locator, expires: millis })(v) ||
    exact(
      {
        ...group,
        group: id,
        memberId: id,
        devices: list(exact({ deviceId: id, current: flag, revoked: flag }, { addedAt: millis }), 'deviceId', ANY),
        requests: list(exact({ requestId: id, comparison: hex, expires: millis }), 'requestId', ANY)
      },
      { next: id, server: fingerprint }
    )(v) ||
    exact({ revision: count, deviceId: id })(v) ||
    revision(v) ||
    exact({ ...deviceOp, state: (s) => s === 'pending', requestId: id, comparison: hex, expires: millis })(v) ||
    exact({ ...deviceOp, state: (s) => s === 'added', ...group })(v)
} satisfies Record<keyof GroupServerCalls, Rule>

// Ownership transfer ops (version 2). Keys and signatures stay inside the child process.
const transferReceipt = exact({ revision: count, successorMemberId: id })
const transferOfferResult: Rule = (v) =>
  exact({
    ...op,
    ...group,
    transferId: id,
    successorMemberId: id,
    expectedRevision: count,
    expires: millis,
    state: (s) => s === 'offered' || s === 'expired'
  })(v) ||
  exact({
    ...op,
    ...group,
    transferId: id,
    successorMemberId: id,
    expectedRevision: count,
    state: (s) => s === 'committed',
    revision: count
  })(v)
const pendingTransferOffer: Rule = (v) =>
  exact({
    transferId: id,
    fromMemberId: id,
    expectedRevision: count,
    expires: millis,
    state: (s) => s === 'pending'
  })(v) ||
  exact({
    transferId: id,
    fromMemberId: id,
    expectedRevision: count,
    expires: millis,
    state: (s) => s === 'accepted',
    acceptanceExpires: millis
  })(v)
const transferInputs = {
  'groups.transfer.offer': exact({ ...edit, successorMemberId: id }),
  'groups.transfer.pending': exact(group),
  'groups.transfer.accept': exact({ ...edit, transferId: id }),
  'groups.transfer.status': exact({ ...group, ...op })
} satisfies Record<keyof GroupTransferCalls, Rule>
const transferOutputs = {
  'groups.transfer.offer': transferOfferResult,
  'groups.transfer.pending': exact({ ...group, offers: list(pendingTransferOffer, 'transferId', ANY) }),
  'groups.transfer.accept': exact({
    ...op,
    ...group,
    transferId: id,
    expectedRevision: count,
    expires: millis,
    state: (s) => s === 'accepted' || s === 'expired'
  }),
  'groups.transfer.status': transferOfferResult
} satisfies Record<keyof GroupTransferCalls, Rule>

// Text is checked with its files (`sendWith`); how many mentions a Group takes, as it is sent (`groupMentionsFit` in `GroupService.call`).
const sendFields = {
  ...channel,
  clientMessageId: id,
  text: (v: unknown) => typeof v === 'string',
  mentions: inputList(id, undefined, ANY)
}
/** A message to be sent, whose text can be blank when it has files. */
const sendWith = (required: Fields, files: Rule, optional: Fields = {}): Rule => (v) =>
  exact({ ...sendFields, ...required }, { ...optional, ...sendDetails, files })(v) && validPlacement(v) &&
  isGroupMessageBody((v as { text: string }).text, (v as { files?: unknown[] }).files)
const shownName: Rule = (v) => typeof v === 'string' && v.length <= 1000
const unsentFields = { input: sendWith({ createdAt: written }, draftFiles), myMemberId: id, groupName: shownName, channelName: shownName }
const unsentState: Rule = (v) => v === 'queued' || v === 'failed'
const unsentMessage = exact({ ...unsentFields, order: written, state: unsentState, maybe: flag }, { after: count })
/** A message as it is kept (`UnsentMessages`). */
export const validUnsent = (value: unknown): value is GroupUnsent => unsentMessage(value)
const ownerName: Rule = (v) => typeof v === 'string' && /^[a-z0-9]{1,64}$/.test(v)
const unsentInputs: Record<GroupUnsentMethod, Rule> = {
  'groups.unsent.save': exact({ ...unsentFields, owner: ownerName }, { after: count }),
  'groups.unsent.list': exact({ owner: ownerName }),
  'groups.unsent.send': exact({ clientMessageId: id }),
  'groups.unsent.mark': exact({ clientMessageId: id, state: unsentState, maybe: flag }),
  'groups.unsent.remove': exact({ clientMessageId: id })
}

const changeRequest = (more: Fields = {}, optional: Fields = {}): Rule => (v) =>
  (['edit', 'remove', 'answer'] as const).some((kind) => exact({ kind: (k) => k === kind, input: messageInputs[`groups.messages.${kind}`], ...more }, optional)(v))
const keptChange = changeRequest({ order: written, state: (s) => s === 'waiting' || s === 'refused' }, { why: (w) => typeof w === 'string', message })
/** A change as it is kept (`MessageChanges`). */
export const validChange = (value: unknown): value is GroupChange => keptChange(value)
const changeInputs: Record<GroupChangeMethod, Rule> = {
  'groups.changes.make': changeRequest({ owner: ownerName }, { hold: yes }),
  'groups.changes.list': exact({ owner: ownerName }),
  'groups.changes.drop': exact({ owner: ownerName, opId: id })
}
export const validChangeInput = <M extends GroupChangeMethod>(method: M, value: unknown): value is GroupChangeCalls[M][0] =>
  Object.hasOwn(changeInputs, method) && changeInputs[method](value)

export const validUnsentInput = <M extends GroupUnsentMethod>(method: M, value: unknown): value is GroupUnsentCalls[M][0] =>
  Object.hasOwn(unsentInputs, method) && unsentInputs[method](value)

const uploadId: Rule = (v) => typeof v === 'string' && /^[a-f0-9]{16,128}$/.test(v)
const base64Up = (bytes: number): Rule => (v) => typeof v === 'string' && v.length <= Math.ceil(bytes / 3) * 4 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(v)
const base64 = base64Up(GROUP_FILE_CHUNK)
const fileInputs: Record<GroupFileMethod, Rule> = {
  'groups.files.offered': exact(group),
  'groups.files.stage': exact({ ...channel, ...fileInfo, owner: ownerName }),
  'groups.files.write': exact({ fileId: id, offset: isGroupFileSize, data: base64 }),
  'groups.files.unstage': exact({ fileId: id }),
  'groups.files.upload': exact({ clientMessageId: id }),
  'groups.files.read': exact({ ...channel, messageId: id, index, offset: isGroupFileSize })
}
export const validFileInput = <M extends GroupFileMethod>(method: M, value: unknown): value is GroupFileCalls[M][0] =>
  Object.hasOwn(fileInputs, method) && fileInputs[method](value)

const pictureBytes = base64Up(GROUP_PICTURE_BYTES)
const pictureInputs: Record<GroupPictureMethod, Rule> = {
  'groups.pictures.read': exact({ ...group, memberId: id, picture: fingerprint }),
  'groups.pictures.main': exact({}),
  'groups.pictures.choose': exact({ ...group, picture: (v) => v === 'main' || v === 'none' || exact({ data: (data) => !!data && pictureBytes(data) })(v) })
}
export const validPictureInput = <M extends GroupPictureMethod>(method: M, value: unknown): value is GroupPictureCalls[M][0] =>
  Object.hasOwn(pictureInputs, method) && pictureInputs[method](value)
/** The Group's client: somebody's picture, and what became of this person's own. */
export const validPictureRead = exact({ ...group, memberId: id, picture: fingerprint, data: pictureBytes }) as (v: unknown) => v is { groupId: string; memberId: string; picture: string; data: string }
export const validPictureSet = exact({ revision: count, picture: (v) => v === null || fingerprint(v) }) as (v: unknown) => v is { revision: string; picture: string | null }

const uploadStart = exact({ uploadId, offset: isGroupFileSize }, { complete: flag })
const uploadPart = exact({ uploadId, offset: isGroupFileSize, complete: flag })
const fileBytes = exact({ offset: isGroupFileSize, size: isGroupFileSize, sha256, data: base64, more: flag })
/** Where an upload stands. The client may have more of it than was sent now, never more than there is. */
export const validUploadStart = (v: unknown, size: string): v is { uploadId: string; offset: string } =>
  uploadStart(v) && Number((v as { offset: string }).offset) <= Number(size) &&
  ((v as { complete?: boolean }).complete ?? (v as { offset: string }).offset === size) === ((v as { offset: string }).offset === size)
/** The answer to a piece that ended at `end`. */
export const validUploadPart = (v: unknown, upload: string, end: number, size: string): boolean =>
  uploadPart(v) && (v as { uploadId: string }).uploadId === upload && Number((v as { offset: string }).offset) === end &&
  (v as { complete: boolean }).complete === (end === Number(size))
/** Bytes that follow on from `offset` and end where the file does. */
export function validFileBytes(v: unknown, offset: string): v is GroupFileCalls['groups.files.read'][1] {
  if (!fileBytes(v)) return false
  const read = v as GroupFileCalls['groups.files.read'][1]
  const end = Number(offset) + Buffer.byteLength(read.data, 'base64')
  return read.offset === offset && end <= Number(read.size) && read.more === (end < Number(read.size)) && (!read.more || end > Number(offset))
}

const inputs: Record<GroupMethod, Rule> = {
  'groups.server.review': exact({ locator }),
  'groups.server.trust': exact({ operationId: token, candidateId: hex, fingerprint }),
  ...editInputs,
  ...messageInputs,
  ...botInputs,
  ...serverInputs,
  ...transferInputs,
  'groups.list': exact({}, { cursor }),
  'groups.info': exact(group, { includeLook: (v) => v === true }),
  'groups.channels.info': exact(channel, { shown: (v) => v === true }),
  'groups.send': sendWith({}, (v) => Array.isArray(v) && v.length > 0 && v.every(uploadId), { createdAt: written, expectedRevision: count })
}
export const methods = Object.keys(inputs) as GroupMethod[]
const outputs: Record<GroupMethod, Rule> = {
  'groups.server.review': exact({ candidateId: hex, host, fingerprint, network: n => n === 'public' || n === 'private', expires: millis }),
  'groups.server.trust': exact({ state: s => s === 'trusted' }),
  'groups.list': exact({ groups: list((v) => exact(summary)(v) || discoveredSummary(v) || unreachableSummary(v), 'groupId', ANY) }, { next: cursor }),
  'groups.info': exact({
    ...summary,
    retentionDays: size,
    members: list(member, 'memberId', ANY),
    bots: list(bot, 'botId', ANY)
  }),
  'groups.channels.info': exact(
    {
      ...channelSummary,
      ...group,
      revision: count,
      memberIds: list(id, undefined, ANY),
      botIds: list(id, undefined, ANY),
      canManage: flag,
      adminsOnly: flag,
      muted: flag
    },
    channelSummaryOpt
  ),
  'groups.send': exact({ ...channel, clientMessageId: id, messageId: id, sequence }, { created: millis, committed: millis, parentId: id }),
  ...editOutputs,
  ...messageOutputs,
  ...botOutputs,
  ...serverOutputs,
  ...transferOutputs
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

/** An answer about a channel is of the one asked. A result of a change names only its message. */
function samePlace(input: unknown, value: unknown, anyGroup: boolean) {
  const i = input as { groupId: string; channelId: string }
  const r = value as { groupId?: string; channelId?: string }
  return (r.groupId === undefined || anyGroup || r.groupId === i.groupId) && (r.channelId === undefined || r.channelId === i.channelId)
}

export function validReply<M extends GroupMethod>(
  method: M,
  anyInput: GroupCalls[GroupMethod][0],
  value: unknown,
  allowEnrolledHandle = false
): value is GroupCalls[M][1] {
  const input = anyInput as GroupCalls[(typeof GROUP_CHAT_METHODS)[number]][0]
  if (!outputs[method](value)) return false
  if (method === 'groups.server.review' || method === 'groups.server.trust') return true
  if (Object.hasOwn(editOutputs, method)) return validEdit(method as keyof GroupEditCalls, anyInput, value)
  if (Object.hasOwn(messageOutputs, method)) return samePlace(anyInput, value, allowEnrolledHandle) && answersMessages(method as GroupMessageMethod, anyInput, value)
  if (Object.hasOwn(botOutputs, method)) return !('groupId' in (value as object)) || (value as { groupId: string }).groupId === (anyInput as { groupId: string }).groupId
  if (Object.hasOwn(serverOutputs, method)) return validServer(method as keyof GroupServerCalls, anyInput, value)
  if (Object.hasOwn(transferOutputs, method)) return validTransfer(method as keyof GroupTransferCalls, anyInput, value)
  const result = value as GroupCalls[(typeof GROUP_CHAT_METHODS)[number]][1]
  if ('groups' in result)
    return (
      result.groups.every((g) => g.discovered || g.unreachable || validSummary(g)) &&
      (!result.next || !('cursor' in input) || result.next !== input.cursor)
    )
  if (!('groupId' in input) || (!allowEnrolledHandle && input.groupId !== result.groupId)) return false
  if ('members' in result) {
    const members = new Map(result.members.map((m) => [m.memberId, m.role]))
    return (
      validSummary(result) &&
      members.get(result.myMemberId) === result.role &&
      result.bots.every((b) => members.has(b.ownerMemberId) && (!b.inactive || !b.online))
    )
  }
  if (!('channelId' in input) || result.channelId !== input.channelId) return false
  if ('isGeneral' in result)
    return result.isGeneral
      ? result.name === 'general' && !result.canManage
      : result.name.toLowerCase() !== 'general'
  return 'clientMessageId' in input && 'clientMessageId' in result && result.clientMessageId === input.clientMessageId && result.parentId === input.parentId
}

export const validPrivateReceipt = exact({ ...channel, clientMessageId: id, messageId: id, sequence })

/** Private messages follow each other without a gap. Counters travel as strings even above 2^53. */
function follows(after: string | undefined, result: PrivatePage) {
  const cursor = after !== undefined ? BigInt(after) : undefined
  const head = BigInt(result.head)
  // Without a cursor an empty page is a channel with nothing left: no messages, or all removed by retention.
  const floor = result.floor !== undefined ? BigInt(result.floor) : 0n
  // A cursor below the floor starts at the floor.
  if (!result.messages.length) return head === (cursor === undefined || cursor < floor ? floor : cursor)
  const start = head - BigInt(result.messages.length)
  return (
    (cursor === undefined || start === (cursor < floor ? floor : cursor)) &&
    result.messages.every((item, i) => BigInt(item.sequence) === start + BigInt(i + 1))
  )
}

/** Private `open` returns up to 12 messages without a cursor, and up to 64 on an explicit `after` continuation. */
export function validPrivateOpenReply(
  input: { groupId: string; channelId: string; after?: string },
  value: unknown
): value is PrivatePage {
  const rule = input.after !== undefined ? continuationPage : page
  if (!rule(value) || !aboveFloor(value)) return false
  const result = value as PrivatePage
  return result.groupId === input.groupId && result.channelId === input.channelId && follows(input.after, result)
}

/** An older page ends right before the message it was asked for, or at the newest one. */
export function validPrivateHistoryReply(input: { groupId: string; channelId: string; before: string }, value: unknown): value is PrivatePage {
  if (!page(value) || !aboveFloor(value)) return false
  const { groupId, channelId, head: newest, messages } = value as PrivatePage
  if (groupId !== input.groupId || channelId !== input.channelId) return false
  const head = BigInt(newest)
  const requested = BigInt(input.before) - 1n
  const end = head < requested ? head : requested
  const start = end - BigInt(messages.length) + 1n
  return (!messages.length || start >= 1n) && messages.every((m, n) => BigInt(m.sequence) === start + BigInt(n))
}

// Replies echo what they answer: the same Group, channel or operation.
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
  if (method === 'groups.channels.mute') return r.channelId === i.channelId && r.muted === i.muted
  if (method === 'groups.invite')
    return i.action === 'invite.issue' ? 'inviteId' in r && r.expires === i.expires : !('inviteId' in r)
  if (method === 'groups.pending.list')
    return !('next' in r) || !('cursor' in i) || r.next !== i.cursor
  return true
}

function validTransfer(method: keyof GroupTransferCalls, input: unknown, value: unknown): boolean {
  const i = input as Record<string, unknown>
  const r = value as Record<string, unknown>
  if (r.groupId !== i.groupId) return false
  if ('opId' in i && r.opId !== i.opId) return false
  if (method === 'groups.transfer.offer') {
    return r.successorMemberId === i.successorMemberId && r.expectedRevision === i.expectedRevision
  }
  if (method === 'groups.transfer.accept') {
    return r.transferId === i.transferId && r.expectedRevision === i.expectedRevision
  }
  return true
}

/** A watch covers every channel of its Group that the member may read. */
export const validWatchInput = exact({ ...group, channelIds: (v) => list(id, undefined, ANY)(v) && (v as unknown[]).length > 0 }) as (
  value: unknown
) => value is GroupWatchInput
// Newer clients (mousse-spaces #58) tag each watch: a decimal string unique within the process.
const watchTag = { watchId: (v: unknown) => typeof v === 'string' && /^[1-9]\d{0,19}$/.test(v) }
/**
 * What a Group's server takes past the old limits, as a client that offers `groups.limits` reports it on a watch and
 * when it changes (mousse-spaces#152). Exactly these two flags: anything else is a fault, like any other field.
 */
const groupLimits = exact({ unbounded: flag, longBody: flag })
/**
 * Whether every enrolled device of this owner reads approval cards or personal-bot text past the old caps,
 * as reported on an opted-in watch and on `groups.changed` with reason `uncapped` (mousse-spaces#251).
 */
const groupUncapped = exact({ approvals: flag, botText: flag })
const watchAck = exact(
  { ...group, channels: list(exact({ channelId: id, place: validPlace, head: count }, { maxRead: count, floor: count, reset: (v) => v === true }), 'channelId', ANY) },
  // `private`: this Group has private conversations on this watch. Whether one may be read is asked of each call anyway.
  { ...watchTag, revision: count, private: (v) => v === true, limits: groupLimits, uncapped: groupUncapped }
)
/** `reset`: the server is not where this computer left it, so what is kept of the channel says nothing any more. */
export type AckedChannel = GroupWatched & { floor?: string; reset?: true }
/** The client's `groups.watch` reply: the same Group, and every channel asked for. */
export function validWatchAck(input: GroupWatchInput, value: unknown): value is { groupId: string; channels: AckedChannel[]; watchId?: string; revision?: string; limits?: GroupLimits; uncapped?: GroupUncapped } {
  if (!watchAck(value)) return false
  const ack = value as { groupId: string; channels: { channelId: string }[] }
  const named = ack.channels.map((c) => c.channelId)
  return (
    ack.groupId === input.groupId &&
    named.length === input.channelIds.length &&
    new Set(named).size === named.length &&
    named.every((id) => input.channelIds.includes(id))
  )
}
// The client's failure codes (`Failure` in mousse-spaces-client), and `unwatched` after `groups.unwatch`.
const endCodes = new Set([
  'access_denied',
  'trust_failed',
  'limit',
  'stale_revision',
  'busy',
  'id_conflict',
  'storage_unavailable',
  'unavailable',
  'invalid_request',
  'unwatched',
  'pass_required',
  'pass_expired',
  'pass_invalid',
  // The server holds less than was already seen, as after a restored backup.
  'reset_required'
])
const unwatchReply = exact({ ...group, unwatched: flag })
/** The client's `groups.unwatch` reply for the same Group. */
export const validUnwatchReply = (groupId: string, value: unknown): value is { groupId: string; unwatched: boolean } =>
  unwatchReply(value) && (value as { groupId: string }).groupId === groupId
const changes: Rule[] = [
  ...messageEvents(watchTag),
  exact({ ev: (v) => v === 'groups.changed', ...group, reason: (v) => v === 'revision', revision: count }, { ...watchTag, channelsAdded: list(id, undefined, ANY), channelsRemoved: list(id, undefined, ANY) }),
  exact({ ev: (v) => v === 'groups.changed', ...group, reason: (v) => v === 'ended', error: (v) => typeof v === 'string' && endCodes.has(v) }, watchTag),
  // mousse-spaces#152 (docs/groups-wire-caps.md): what the Group's server takes changed on this watch's connection.
  exact({ ev: (v) => v === 'groups.changed', ...group, reason: (v) => v === 'capabilities', limits: groupLimits }, watchTag),
  // mousse-spaces#251: whether every enrolled device of this owner reads past the old caps changed.
  exact({ ev: (v) => v === 'groups.changed', ...group, reason: (v) => v === 'uncapped', uncapped: groupUncapped }, watchTag)
]

type ClientEvent = Exclude<GroupWatchEvent, { reason: 'messages' }> | GroupMessagesEvent | GroupCapabilitiesEvent | GroupUncappedEvent
/** mousse-spaces#152 (docs/groups-wire-caps.md): the client's word that what a Group's server takes changed. Not for a window as it is. */
export type GroupCapabilitiesEvent = { groupId: string; reason: 'capabilities'; limits: GroupLimits }
/** mousse-spaces#251: the client's word that owner-device uncapped gates changed. */
export type GroupUncappedEvent = { groupId: string; reason: 'uncapped'; uncapped: GroupUncapped }
/**
 * A frame the client pushed between replies. `groups.changed` must match one exact shape (`null` otherwise: a protocol
 * fault); other events (a hosted pass step) are not for any window and are ignored.
 */
export function watchEvent(value: Record<string, unknown>): { event: ClientEvent; watchId?: string } | 'ignore' | null {
  if (value.ev !== 'groups.changed') return typeof value.ev === 'string' && !('re' in value) ? 'ignore' : null
  if (!changes.some((rule) => rule(value))) return null
  const { ev: _ev, watchId, ...event } = value
  return { event: event as ClientEvent, ...(typeof watchId === 'string' ? { watchId } : {}) }
}

// Each reply answers its request: the same action, Group and operation.
function validServer(method: keyof GroupServerCalls, input: unknown, value: unknown): boolean {
  const i = input as Record<string, unknown>
  const r = value as Record<string, unknown>
  if (method !== 'groups.devices') return true
  if ('operationId' in r && r.operationId !== i.operationId) return false
  switch (i.action) {
    case 'link':
      return 'locator' in r && r.groupId === i.groupId
    case 'list':
      return 'devices' in r && r.groupId === i.groupId && (!('next' in r) || r.next !== i.cursor)
    case 'approve':
      return 'deviceId' in r && 'revision' in r
    case 'revoke':
      return Object.keys(r).length === 1 && 'revision' in r
    case 'add':
      return r.state === 'pending' || r.state === 'added'
    default:
      return false
  }
}

const hostedOp = { operationId: id }
const hostedInputs: Record<HostedGroupMethod, Rule> = {
  'groups.hosted.state': exact({}, { usage: (x) => x === true }),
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
      projectId: (v) => typeof v === 'string' && v.length <= 256
    }
  ),
  'groups.hosted.status': exact(hostedOp),
  'groups.hosted.cancel': exact(hostedOp),
  'groups.hosted.sync': exact({})
}
export const hostedMethods = Object.keys(hostedInputs) as HostedGroupMethod[]

export function validHostedInput(method: HostedGroupMethod, value: unknown): boolean {
  return Object.hasOwn(hostedInputs, method) && hostedInputs[method](value)
}

const responderPlace = { ...channel, memberId: id }
const node: Rule = (v) => typeof v === 'string' && v.length > 0 && v.length <= 128
type ResponderInputs = Omit<ResponderCalls, 'groups.responders.save' | 'groups.responders.pause'> & ResponderComputerCalls
const account: Rule = (v) => v === 'local' || id(v)
const modelPart: Rule = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\p{Cc}\p{Cs}]/u.test(v)
const rollupRequest = exact({ ...responderPlace, account, instanceId: modelPart, model: modelPart })
export const validRollupRequest = (value: unknown): value is RollupRequest => rollupRequest(value)
const responderInputs = {
  'groups.responders.list': exact(responderPlace),
  'groups.responders.computers': exact(responderPlace),
  'groups.responders.choices': exact(responderPlace, { node }),
  'groups.responders.find': exact({ ...responderPlace, botId: id }),
  'groups.responders.pause': exact({ ...responderPlace, account, botId: id }, { node }),
  'groups.responders.save': exact({
    ...responderPlace, account, name, opId: id, expectedRevision: count,
    instanceId: modelPart, model: modelPart,
    instructions: (v) => typeof v === 'string' && v.length <= 2000 && !/[\u0000\p{Cs}]/u.test(v),
    allowed: list(id, undefined, 100)
  }, { botId: id, everyone: (v) => v === true, followUp: id, look, node, resume: (v) => v === true })
} satisfies Record<keyof ResponderInputs, Rule>

// A Group bot another of the person's computers asks this one to run, or changes here. Its account, its list of people and
// this computer's own groupId are never taken from the request, nor is the name of one that is here.
const wirePlace = { spaceId: id, channelId: id, memberId: id }
const computerResponderInputs = {
  'groups.computer.responders.choices': exact(wirePlace),
  'groups.computer.responders.save': exact({
    ...wirePlace, name, opId: id, expectedRevision: count, instanceId: modelPart, model: modelPart,
    instructions: (v) => typeof v === 'string' && v.length <= 2000 && !/[\u0000\p{Cs}]/u.test(v)
  }, { look }),
  'groups.computer.responders.read': exact({ ...wirePlace, botId: id }),
  'groups.computer.responders.change': exact({
    ...wirePlace, botId: id, opId: id, expectedRevision: count, instanceId: modelPart, model: modelPart,
    instructions: (v) => typeof v === 'string' && v.length <= 2000 && !/[\u0000\p{Cs}]/u.test(v)
  }, { look, resume: (v) => v === true }),
  'groups.computer.responders.pause': exact({ ...wirePlace, botId: id })
} satisfies Record<ComputerResponderMethod, Rule>

export function validComputerResponder(method: string, value: unknown): boolean {
  return Object.hasOwn(computerResponderInputs, method) && computerResponderInputs[method as ComputerResponderMethod](value)
}

export function validResponderInput<M extends keyof ResponderInputs>(
  method: M, value: unknown
): value is ResponderInputs[M][0] {
  if (!responderInputs[method](value)) return false
  if (method !== 'groups.responders.save') return true
  const { allowed, everyone, memberId, botId, followUp } = value as ResponderCalls['groups.responders.save'][0]
  return Array.from(allowed).every(id) && allowed.includes(memberId) && (!everyone || allowed.length === 1) && (!followUp || followUp !== botId)
}

const scheduleId: Rule = (v) => typeof v === 'string' && /^channel-[a-f0-9]{32}$/.test(v)
const scheduleTime = exact({
  days: (v) => list((day) => Number.isInteger(day) && (day as number) >= 0 && (day as number) <= 6, undefined, 7)(v) &&
    (v as number[]).length > 0 && (v as number[]).every((day, i, all) => !i || day > all[i - 1]),
  time: (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v),
  timeZone: isTimeZone
})
export const validScheduleTime = (value: unknown): value is ScheduleTime => scheduleTime(value)
const toolPart: Rule = (v) => typeof v === 'string' && !!v && v.length <= 200 && !/[\p{Cc}\p{Cs}]/u.test(v)
const groupTool = exact({ serverId: toolPart, tool: toolPart, digest })
const toolsInputs = {
  'groups.channelTools.list': exact({ ...responderPlace, botId: id }),
  'groups.channelTools.save': exact({
    ...responderPlace, account, botId: id, opId: id, expectedVersion: (v) => v === null || id(v), readers: digest,
    tools: (v) => Array.isArray(v) && v.length <= MAX_GROUP_TOOLS && v.every(groupTool)
  }, { removing: (v) => v === true })
} satisfies Record<keyof GroupToolsCalls, Rule>
export const validToolsInput = <M extends keyof GroupToolsCalls>(method: M, value: unknown): value is GroupToolsCalls[M][0] =>
  toolsInputs[method](value)
const scheduleInputs = {
  'groups.schedules.list': exact(responderPlace),
  'groups.schedules.save': exact(
    { ...responderPlace, account, opId: id, botId: id, text, when: scheduleTime },
    { change: exact({ id: scheduleId, revision: id }) }
  ),
  'groups.schedules.pause': exact({ ...responderPlace, account, id: scheduleId, paused: flag }),
  'groups.schedules.remove': exact({ ...responderPlace, account, id: scheduleId })
} satisfies Record<keyof ChannelScheduleCalls, Rule>
const rollupScheduleInputs = {
  'groups.rollups.schedules': exact(responderPlace),
  'groups.rollups.schedule': exact(
    { ...responderPlace, account, opId: id, instanceId: modelPart, model: modelPart, when: scheduleTime },
    { change: exact({ id: scheduleId, revision: id }), from: (v) => list(id, undefined, ROLLUP_SOURCES)(v) && (v as string[]).length > 0 }
  )
} satisfies Record<Exclude<keyof RollupCalls, 'groups.rollups.create'>, Rule>
export const validRollupScheduleInput = <M extends keyof typeof rollupScheduleInputs>(method: M, value: unknown): value is RollupCalls[M][0] =>
  rollupScheduleInputs[method](value) &&
  (method !== 'groups.rollups.schedule' || !(value as RollupCalls['groups.rollups.schedule'][0]).from?.includes((value as RollupCalls['groups.rollups.schedule'][0]).channelId))
export const validScheduleInput = <M extends keyof ChannelScheduleCalls>(method: M, value: unknown): value is ChannelScheduleCalls[M][0] =>
  scheduleInputs[method](value)
