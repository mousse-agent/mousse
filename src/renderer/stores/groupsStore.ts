import { create } from 'zustand'
import type { ChatPort, ProfileChat, TransferPort } from './profileGroups'
import { passes, readRetry, retryAfterMsOf, type ReadRetry } from './groupReads'
import type {
  ChannelInfo,
  GroupInfo,
  GroupsAdapter,
  GroupSummary,
  GroupCreationAdapter,
  GroupJoinAdapter,
  GroupJoinRequest,
  GroupLimits,
  GroupUncapped,
  InviteRequest,
  InviteResult,
  PendingDecision,
  PendingRequest,
  DevicesInput,
  PendingTransferOffer,
  TransferAcceptInput,
  TransferAcceptResult,
  TransferOfferInput,
  TransferOfferResult
} from '../../shared/groups'

export type GroupView = { group: GroupInfo; channel: ChannelInfo }
export type Panel = 'group' | 'channel' | 'create' | 'access' | 'invite' | null
type Target = { groupId: string; channelId: string }
export type Removal =
  { kind: 'member.remove'; memberId: string } | { kind: 'bot.remove'; botId: string }
type Change =
  | Removal
  | ({ kind: 'create' | 'access' } & Pick<ChannelInfo, 'name' | 'memberIds' | 'botIds'>)
  | ({ kind: 'permissions' } & Pick<GroupSummary, 'membersCanAddChannels' | 'membersCanInvite'>)
  | { kind: 'rename'; name: string }
  | { kind: 'retention'; retentionDays: number }
  | { kind: 'posting'; adminsOnly: boolean }
  | { kind: 'mute'; muted: boolean }
  | { kind: 'leave' }
  // Owner only. `name` is what the person typed to confirm; it must match the Group's name exactly.
  | { kind: 'delete'; name: string }

// The adapter method each change calls. A chat Group client offers only the ones it advertised.
export type EditMethod =
  | 'groups.channels.create'
  | 'groups.channels.update'
  | 'groups.permissions'
  | 'groups.moderate'
  | 'groups.bots'
  | 'groups.rename'
  | 'groups.policy.set'
  | 'groups.channels.posting'
  | 'groups.channels.mute'
  | 'groups.leave'
  | 'groups.delete'
const changeMethods: Record<Change['kind'], EditMethod> = {
  create: 'groups.channels.create',
  access: 'groups.channels.update',
  permissions: 'groups.permissions',
  'member.remove': 'groups.moderate',
  'bot.remove': 'groups.bots',
  rename: 'groups.rename',
  retention: 'groups.policy.set',
  posting: 'groups.channels.posting',
  mute: 'groups.channels.mute',
  leave: 'groups.leave',
  delete: 'groups.delete'
}
/** Whether this connection offers an edit. `null`: a full adapter that offers every edit. */
export const allows = (edits: ReadonlySet<string> | null, method: EditMethod) =>
  !edits || edits.has(method)
export function offers(
  state: { edits: ReadonlySet<string> | null; groups: readonly GroupSummary[] },
  method: EditMethod | 'groups.invite',
  groupId: string
) {
  const hosted = state.groups.find((g) => g.groupId === groupId)?.hosted
  // Leaving and deleting exist only where a client advertises them, never by default.
  if (method === 'groups.leave' || method === 'groups.delete') return !!state.edits?.has(method)
  // A bot can be taken out of a Group on Mousse Plus too, where the client says it can. No other edit there.
  if (hosted && method === 'groups.bots') return !!state.edits?.has(method)
  return method === 'groups.invite' || (!hosted && allows(state.edits, method))
}
const panelMethods: Partial<Record<NonNullable<Panel>, EditMethod>> = {
  create: 'groups.channels.create',
  access: 'groups.channels.update'
}

export const canCreate = (group: GroupSummary) =>
  group.role !== 'member' || group.membersCanAddChannels
export function canRemoveBot(group: GroupInfo, bot: GroupInfo['bots'][number]) {
  return group.role === 'owner' || group.role === 'admin' || bot.ownerMemberId === group.myMemberId
}
/** The bots this person may remove. An inactive one has no access left, and the server refuses to remove it. */
export const removableBots = (group: GroupInfo) =>
  group.bots.filter((bot) => !bot.inactive && canRemoveBot(group, bot))
export function canRemove(group: GroupInfo, member: GroupInfo['members'][number]) {
  return (
    member.memberId !== group.myMemberId &&
    member.role !== 'owner' &&
    (group.role === 'owner' || (group.role === 'admin' && member.role === 'member'))
  )
}
export const normalizeName = (name: string) => name.trim().normalize('NFC')
export function validName(value: string, channel: boolean) {
  const name = normalizeName(value)
  return (
    !!name &&
    [...name].length <= 120 &&
    !/[\p{Cc}\p{Cs}]/u.test(value) &&
    !(channel && name.replace(/[A-Z]/g, (c) => c.toLowerCase()) === 'general')
  )
}

export function orderedChannels(group: GroupSummary) {
  return [...group.channels].sort(
    (a, b) => Number(b.isGeneral) - Number(a.isGeneral) || a.name.localeCompare(b.name)
  )
}

/** Panels that work from the Group's details as they were when opened. */
const editor = (panel: Panel) => panel === 'create' || panel === 'access' || panel === 'invite'
const denied = () => Object.assign(new Error(), { code: 'access_denied' })
const departing = (change: Change) => change.kind === 'leave' || change.kind === 'delete'
export const refusal = (code?: string) =>
  code === 'update_required'
    ? 'This server needs an update before it can do this.'
    : code === 'stale_revision' || code === 'revision_conflict'
      ? 'Group changed. Close this and try again.'
      : 'Could not do this. Close this and try again.'
// Answers that say what happened to an edit. Anything else (a timeout, a lost connection) leaves it unknown.
export const settled = (code?: string) =>
  !!code &&
  [
    'access_denied',
    'forbidden',
    'stale_revision',
    'revision_conflict',
    'invalid_params',
    'invalid_request',
    'name_unavailable',
    'limit',
    'id_conflict',
    'unsupported'
  ].includes(code)
const stale = () => Object.assign(new Error(), { code: 'stale_revision' })
export const GROUPS_BUSY = 'Groups are busy right now.'
const PARTIAL_GROUPS = 'Some Groups could not be loaded. Try again.'
const UNCONFIRMED = 'Could not confirm access to this Group right now.'
const NO_ACCESS =
  'This device does not have access to this Group. If it was removed or reinstalled, unlink and sign in again to Mousse ID, or ask the Group owner for access.'
const REFRESH_FAILED = 'Could not refresh Groups. Try again.'
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

const pageHidden = () => typeof document !== 'undefined' && document.hidden

/** One side is too old for the other: what a channel says of it. */
export const BEHIND = {
  update_required: 'This Group needs a newer version of Mousse.',
  server_update_required: "This Group's server needs an update."
}
export type Behind = keyof typeof BEHIND
export const isBehind = (code: unknown): code is Behind => typeof code === 'string' && Object.hasOwn(BEHIND, code)

/** Plain-word explanation for why a channel could not open, and whether automatic retry makes sense. */
function channelFailure(code: string | undefined, readingDetails: boolean) {
  if (!readingDetails)
    return { message: 'This Group returned unexpected details. Try again.', retryable: false, denied: false, malformed: true }
  if (code === 'access_denied' || code === 'forbidden')
    return {
      message: NO_ACCESS,
      retryable: false,
      denied: true,
      malformed: false
    }
  if (code === 'offline' || code === 'disconnected')
    return { message: 'You are offline. Reconnect to open this channel.', retryable: true, denied: false, malformed: false }
  if (code === 'unavailable' || code === 'timeout')
    return { message: "Could not reach this Group's server right now.", retryable: true, denied: false, malformed: false }
  if (code === 'no_capacity' || code === 'issuer_not_ready' || code === 'conflict' || code === 'internal')
    return { message: "This Group's server is not ready right now.", retryable: true, denied: false, malformed: false }
  if (code === 'not_plus')
    return { message: 'This Group needs a Mousse Plus plan, and its owner has none right now.', retryable: true, denied: false, malformed: false }
  // `busy` is also this computer's own Group client with too much to do; only `rate_limited` is the server's word.
  if (code === 'busy') return { message: GROUPS_BUSY, retryable: true, denied: false, malformed: false }
  if (code === 'rate_limited')
    return { message: 'The Group server is busy right now.', retryable: true, denied: false, malformed: false }
  if (code === 'trust_failed')
    return {
      message: "Could not verify this Group's server. Check that your computer's clock is accurate.",
      retryable: true,
      denied: false,
      malformed: false
    }
  if (code === 'pass_required' || code === 'pass_expired' || code === 'pass_invalid')
    return { message: UNCONFIRMED, retryable: true, denied: false, malformed: false }
  if (code === 'stale_revision' || code === 'revision_conflict')
    return { message: 'This Group changed while opening.', retryable: true, denied: false, malformed: false }
  if (code === 'storage_unavailable')
    return { message: 'Local Group storage is unavailable right now.', retryable: true, denied: false, malformed: false }
  if (isBehind(code)) return { message: BEHIND[code], retryable: code === 'server_update_required', denied: false, malformed: false }
  return { message: 'Could not open this channel.', retryable: false, denied: false, malformed: false }
}

const SHORT: Record<string, string> = {
  not_plus: 'No Plus plan',
  trust_failed: 'Not trusted',
  pass_expired: 'Check the clock',
  access_denied: 'No access',
  update_required: 'Update Mousse',
  server_update_required: 'Needs an update',
  unavailable: 'No answer',
  timeout: 'No answer',
  no_capacity: 'Not ready',
  conflict: 'Not ready',
  issuer_not_ready: 'Not ready',
  internal: 'Not ready',
  rate_limited: 'Not ready'
}

/** Why a Group cannot be read, in two or three words for its row. Opening it says the rest. */
export function unreachableWords(code: string): string {
  return SHORT[code] ?? 'Not reachable'
}

function uniqueIds(ids: string[]) {
  const set = new Set(ids)
  if (set.size !== ids.length || ids.some((id) => typeof id !== 'string' || !id)) throw new Error()
  return set
}

/** The list row of a Group whose details were read. */
export const summaryOf = (info: GroupInfo, hosted?: true): GroupSummary => ({
  groupId: info.groupId,
  name: info.name,
  revision: info.revision,
  myMemberId: info.myMemberId,
  role: info.role,
  membersCanAddChannels: info.membersCanAddChannels,
  membersCanInvite: info.membersCanInvite,
  channels: info.channels,
  ...(hosted ?? info.hosted ? { hosted: true as const } : {}),
  // The Space of a hosted Group: the same on every computer of the account, so it must survive a refresh.
  ...(info.spaceId ? { spaceId: info.spaceId } : {})
})

/** Finds the own row of a Group that is listed as discovered: the client does that while its server refuses this device. */
function ownRows(groups: GroupSummary[]) {
  const own = new Map<string | undefined, GroupSummary>()
  for (const g of groups) if (!g.discovered) own.set(g.groupId, g).set(g.spaceId ?? g.groupId, g)
  return (row: GroupSummary) => (row.discovered ? (own.get(row.joinedId) ?? own.get(row.spaceId)) : undefined)
}

/** Each Group once: one whose own row is in the list is not shown again as discovered. */
function once(groups: GroupSummary[]) {
  const ownRow = ownRows(groups)
  return groups.filter((g) => !ownRow(g))
}

function checkSummary(group: GroupSummary) {
  if (group.discovered || group.unreachable) {
    if (group.channels.length !== 0) throw new Error()
    return
  }
  uniqueIds(group.channels.map((c) => c.channelId))
  if (
    !['owner', 'admin', 'member'].includes(group.role) ||
    group.channels.filter((c) => c.isGeneral).length !== 1 ||
    group.channels.some((c) => (c.isGeneral ? c.name !== 'general' : !validName(c.name, true)))
  )
    throw new Error()
}

function checkDetails(
  summary: GroupSummary,
  channelId: string,
  group: GroupInfo,
  channel: ChannelInfo
): GroupView {
  const { groupId, revision, myMemberId } = summary
  if (
    group.groupId !== groupId ||
    channel.groupId !== groupId ||
    channel.channelId !== channelId ||
    group.myMemberId !== myMemberId
  )
    throw new Error()
  if (revision !== group.revision || revision !== channel.revision) throw stale()
  // A malformed snapshot is never a reason to fall back to another channel.
  checkSummary(group)
  const listed = new Map(summary.channels.map((c) => [c.channelId, c]))
  const current = listed.get(channelId)
  if (
    !current ||
    current.name !== channel.name ||
    current.isGeneral !== channel.isGeneral ||
    typeof channel.canManage !== 'boolean' ||
    listed.size !== group.channels.length ||
    group.channels.some((c) => listed.get(c.channelId)?.name !== c.name) ||
    group.name !== summary.name ||
    group.role !== summary.role ||
    group.members.find((m) => m.memberId === myMemberId)?.role !== group.role ||
    group.membersCanAddChannels !== summary.membersCanAddChannels ||
    group.membersCanInvite !== summary.membersCanInvite
  )
    throw new Error()

  const members = uniqueIds(group.members.map((m) => m.memberId))
  const bots = uniqueIds(group.bots.map((b) => b.botId))
  const people = uniqueIds(channel.memberIds)
  const agents = uniqueIds(channel.botIds)
  if (
    !people.has(myMemberId) ||
    group.bots.some((b) => !members.has(b.ownerMemberId)) ||
    channel.memberIds.some((id) => !members.has(id)) ||
    channel.botIds.some((id) => !bots.has(id))
  )
    throw new Error()
  // `groups.info` does not carry what only the list knows: that the Group is hosted, and its Space.
  const shown: GroupInfo = {
    ...group,
    ...(summary.hosted ? { hosted: true as const } : {}),
    ...(summary.spaceId ? { spaceId: summary.spaceId } : {})
  }
  if (channel.isGeneral) {
    if (channel.canManage || people.size !== members.size || agents.size !== bots.size)
      throw new Error()
    return { group: shown, channel: { ...channel, memberIds: [...members], botIds: [...bots] } }
  }
  return { group: shown, channel }
}

async function applyChange(
  api: GroupsAdapter,
  { group, channel }: GroupView,
  change: Change,
  opId: string,
  expectedRevision: string
) {
  const { groupId, role, myMemberId } = group
  const { channelId } = channel
  const edit = { groupId, opId, expectedRevision }
  if (change.kind === 'mute') {
    await api['groups.channels.mute']({ groupId, channelId, opId, muted: change.muted })
    return
  }
  if (change.kind === 'leave') {
    const leave = api['groups.leave']
    if (!leave) throw denied()
    await leave.call(api, edit)
    return
  }
  if (change.kind === 'delete') {
    const remove = api['groups.delete']
    if (!remove || role !== 'owner' || change.name !== group.name) throw denied()
    await remove.call(api, edit)
    return
  }
  if (change.kind === 'create' || change.kind === 'access') {
    if (change.kind === 'create' ? !canCreate(group) : channel.isGeneral || !channel.canManage)
      throw denied()
    const { memberIds, botIds } = change
    if (
      !validName(change.name, true) ||
      !memberIds.includes(myMemberId) ||
      new Set(memberIds).size !== memberIds.length ||
      new Set(botIds).size !== botIds.length ||
      memberIds.some((id) => !group.members.some((m) => m.memberId === id)) ||
      botIds.some((id) => !group.bots.some((b) => b.botId === id))
    )
      throw denied()
    const input = { ...edit, name: normalizeName(change.name), memberIds, botIds }
    if (change.kind === 'create') return (await api['groups.channels.create'](input)).channelId
    await api['groups.channels.update']({ ...input, channelId })
    return
  }
  if (change.kind === 'bot.remove') {
    const bot = group.bots.find((b) => b.botId === change.botId)
    if (!bot || !canRemoveBot(group, bot)) throw denied()
    await api['groups.bots']({ ...edit, action: change.kind, botId: change.botId })
    return
  }
  if (role === 'member') throw denied()
  switch (change.kind) {
    case 'member.remove':
      if (!group.members.some((m) => m.memberId === change.memberId && canRemove(group, m)))
        throw denied()
      await api['groups.moderate']({ ...edit, action: change.kind, memberId: change.memberId })
      break
    case 'permissions':
      await api['groups.permissions']({
        ...edit,
        membersCanAddChannels: change.membersCanAddChannels,
        membersCanInvite: change.membersCanInvite
      })
      break
    case 'posting':
      await api['groups.channels.posting']({ ...edit, channelId, adminsOnly: change.adminsOnly })
      break
    case 'rename':
      if (!validName(change.name, false)) throw denied()
      await api['groups.rename']({ ...edit, name: normalizeName(change.name) })
      break
    case 'retention':
      if (!Number.isSafeInteger(change.retentionDays) || change.retentionDays < 0 || change.retentionDays > 36500)
        throw denied()
      await api['groups.policy.set']({ ...edit, retentionDays: change.retentionDays })
  }
}

// A new connection always has a distinct identity, even when the port is reused.
export type CreationSession = {
  port: GroupCreationAdapter
  scope: string
  /** The helper is away, so `scope` does not say who is signed in: only a private server can be used. */
  away?: true
}

// One immutable request per Group in this connection. Never retain the
// locator, the response or a roster in recovery state.
export type InviteOperation = Readonly<{
  memberId: string
  request: Readonly<InviteRequest>
  expires: number
  status: 'pending' | 'ready' | 'retry' | 'unavailable'
  retryAt?: number
  errorCode?: string
}>

/** An active invite link issued in this session. Kept in memory only, never persisted to disk. */
export type IssuedInvite = Readonly<{
  inviteId: string
  memberId: string
  locator: string
  expires: number
}>

export const canInvite = (group: GroupSummary) =>
  group.role === 'owner' ||
  group.role === 'admin' ||
  (group.role === 'member' && group.membersCanInvite === true)

export type JoinSession = {
  port: GroupJoinAdapter
  /** Only the open invitation that asked to sign in may cross the signed-out → signed-in reconnect. */
  signingIn?: () => boolean
  current(): boolean
  online(): boolean
}
export type PendingJoin = Readonly<{
  request: GroupJoinRequest
  /** It adds this computer to a member, who approves it on their other device. */
  device?: true
  expires: number
  comparison?: string
  withdrawalUnconfirmed?: boolean
  // The client could not tell whether the request reached the server: check again or withdraw, never resend.
  uncertain?: boolean
  retry?: boolean
  retryAt?: number
  cancelRetryAt?: number
}>

/** Join requests of one Group, as last read. `deciding`: the request whose decision is in flight. */
export type JoinRequests = Readonly<{
  items: readonly PendingRequest[]
  deciding?: string
  error?: string
  // Where focus goes once a decided row is gone: the row now at this index, or the panel heading.
  refocus?: number
}>
export const canApprove = (group: GroupSummary) => group.role === 'owner' || group.role === 'admin'

/**
 * A leave or delete, from its confirm until it settles. It keeps the view it was confirmed in: once it commits the
 * Group leaves the list, so an unconfirmed outcome must stay checkable without it (Rule 4).
 */
export type Departure = Readonly<{
  view: GroupView
  kind: 'leave' | 'delete'
  stage: 'confirm' | 'busy' | 'uncertain'
  error?: string
}>

/** Pending bot waiting for its owner's approval. */
export type PendingMemberBot = { botId: string; name: string; ownerMemberId: string }

/** Bots waiting for their owner's approval in a private-server Group, and withdrawing one (Rule 7). */
export type PendingBotsPort = {
  canRemove: boolean
  list(groupId: string): Promise<PendingMemberBot[]>
  remove(view: GroupView, botId: string): Promise<void>
}

export interface GroupsState {
  departure: Departure | null
  startDeparture(view: GroupView, kind: 'leave' | 'delete'): void
  closeDeparture(): void
  pendingBots: PendingBotsPort | null
  requests: ReadonlyMap<string, JoinRequests>
  approvals: boolean
  loadRequests(groupId: string): Promise<void>
  // The panel moved focus after a decided row was removed.
  focused(groupId: string): void
  decide(view: GroupView, requestId: string, approve: boolean): Promise<void>
  join: JoinSession | null
  pendingJoin: PendingJoin | null
  invitationOps: ReadonlyMap<string, InviteOperation>
  issuedInvites: ReadonlyMap<string, readonly IssuedInvite[]>
  recordInvite(groupId: string, invite: IssuedInvite): void
  forgetInvite(groupId: string, inviteId: string): void
  invitations: {
    allowed(view: GroupView): boolean
    send(view: GroupView, request: InviteRequest): Promise<InviteResult>
  } | null
  creation: CreationSession | null
  /** This member's devices in the open Group, when its client offers them (D4). */
  devices: ChatPort['groups.devices'] | null
  /** Ownership transfer ops when advertised by the client (Rule 7). */
  transfer: TransferPort | null
  transferSignal: number
  bumpTransferSignal(): void
  /** Counts how often MMS said that this profile's Groups changed. */
  words: number
  /** Counts what of that can lift a refusal: the list of Groups changed, or the live connection is back. */
  openings: number
  /**
   * mousse-spaces#152 (docs/groups-wire-caps.md): what a message may go past, by Group, as its live watch says
   * (`groupMentionsFit`). Any other Group, or one whose watch ended, keeps the old limits.
   */
  limits: ReadonlyMap<string, GroupLimits>
  /** Whether every enrolled device of this owner reads approval cards or personal-bot text past old caps, by Group. */
  uncapped: ReadonlyMap<string, GroupUncapped>
  /** The Groups whose live updates wait for an update, of their server or of this app, until those start again. */
  behind: ReadonlyMap<string, Behind>
  transferOffer(view: GroupView, successorMemberId: string): Promise<TransferOfferResult>
  transferStatus(view: GroupView, opId: string): Promise<TransferOfferResult>
  transferPending(groupId: string): Promise<PendingTransferOffer[]>
  transferAccept(view: GroupView, transferId: string): Promise<TransferAcceptResult>
  forgetTransfer(groupId: string): void
  /** The unsettled offer frozen for a Group, so a lost reply is read back by status, never resent (Rule 4). */
  frozenTransfer(groupId: string): { opId: string; successorMemberId: string } | undefined
  /** Sets the devices call and the receipt lookup its writes are read back with. */
  connectDevices(devices: ChatPort['groups.devices'] | null, status?: GroupsAdapter['groups.commands.status']): void
  /**
   * Approves or removes one of this member's devices. The request is frozen with its opId (every field, including
   * the revision it was made against) until the client answers it; a retry reads the receipt first and otherwise
   * sends the very same request (Rule 4). Kept here, not in the panel, so closing Group info keeps it.
   */
  deviceWrite(
    view: GroupView,
    input: { action: 'approve'; requestId: string } | { action: 'revoke'; deviceId: string }
  ): Promise<void>
  /** Verifies a Group just made or joined and lists it. Opens it too, unless `shown` says the person is elsewhere. */
  openReceipt(
    groupId: string,
    channelId: string | undefined,
    current: () => boolean,
    joinedMemberId?: string,
    shown?: () => boolean
  ): Promise<boolean>
  profile: string | null
  chat: ProfileChat | null
  // The edits a chat Group client advertised; `null` for a full adapter (Rule 7).
  edits: ReadonlySet<string> | null
  connected: boolean
  online: boolean
  groups: GroupSummary[]
  expanded: ReadonlySet<string>
  target: Target | null
  panel: Panel
  view: GroupView | null
  busy: boolean
  refreshing: boolean
  listError: string | null
  channelError: { message: string; retryable: boolean; retryAfterMs?: number } | null
  channelRetrying: boolean
  error: string | null
  activate(profile: string | null): void
  connect(profile: string, session: GroupsAdapter | ChatPort | null): Promise<void>
  /** Reads everything again. Nothing of the open Group is shown meanwhile: it is not known whether it may be. */
  refresh(): Promise<void>
  /**
   * Reads the open Group again after something in it changed. The channel, its panel and what is being written stay until
   * the answer, also when none comes. A refusal closes them at once. `told`: a word asks, not the person, so it waits
   * for as long as the server said.
   */
  reread(told?: 'told'): Promise<void>
  /**
   * Adds and removes Groups another device made or deleted. Everything else, an open Group above all, stays as it is.
   * False when it could not be read now: whoever asked asks again.
   */
  relist(): Promise<boolean>
  /**
   * Does a read that failed once more, if one did, or the one on its way if it fails. `answer`: a request of this
   * profile worked; `list`: the list of Groups changed; `back`: the connection or the person is back.
   */
  resumeOwed(word: 'answer' | 'list' | 'back'): boolean
  toggle(groupId: string): void
  open(groupId: string, channelId?: string, panel?: Panel): Promise<void>
  show(panel: Panel): void
  leave(): void
  save(view: GroupView, change: Change): Promise<void>
}

const initial = {
  pendingBots: null,
  join: null,
  pendingJoin: null,
  invitationOps: new Map<string, InviteOperation>(),
  issuedInvites: new Map<string, readonly IssuedInvite[]>(),
  departure: null,
  requests: new Map<string, JoinRequests>(),
  approvals: false,
  invitations: null,
  devices: null,
  transfer: null,
  transferSignal: 0,
  words: 0,
  openings: 0,
  limits: new Map(),
  uncapped: new Map(),
  behind: new Map(),
  creation: null,
  chat: null,
  edits: null,
  connected: false,
  online: false,
  groups: [],
  expanded: new Set<string>(),
  target: null,
  panel: null,
  view: null,
  busy: false,
  refreshing: false,
  listError: null,
  channelError: null,
  channelRetrying: false,
  error: null
}

type Withdrawal = Parameters<NonNullable<GroupsAdapter['groups.bots.remove']>>[0]
/** Withdrawals whose outcome is not known yet, by profile and bot; kept whole across reconnects (Rule 4). */
const unresolvedWithdrawals = new Map<string, Withdrawal>()

export const useGroupsStore = create<GroupsState>((set, get) => {
  let api: GroupsAdapter | ChatPort | null = null
  // Join request decisions whose outcome is unknown, by Group and request.
  const undecided = new Map<string, PendingDecision>()
  // Groups with a decision being written now: their list stays busy until it settles.
  // Group → the request whose decision is being written. Only the write settling clears it.
  const writing = new Map<string, string>()
  // An edit whose outcome is unknown (a lost reply): its retry reuses this opId and reads status first.
  // Every edit whose outcome is unknown, each under its own opId: saving another edit never drops one.
  const unsettled = new Map<string, { key: string; opId: string; expectedRevision: string }>()
  // Device writes whose outcome is unknown, frozen whole, by Group and target.
  const deviceWrites = new Map<string, Readonly<DevicesInput & { opId: string }>>()
  // Ownership transfer requests frozen with their opId until settled (Rule 4).
  const transferOffers = new Map<string, Readonly<TransferOfferInput>>()
  const transferAccepts = new Map<string, Readonly<TransferAcceptInput>>()
  // Unsettled offers are followed here, not in Group info, so a successor's 60-second acceptance is submitted even while
  // the panel is closed. The acceptance is a message in the Group, so each one there has the offer looked at, and so
  // does its own end.
  const offerWatches = new Map<string, { opId: string; look: () => void; end?: ReturnType<typeof setTimeout> }>()
  function unwatchOffer(groupId: string) {
    clearTimeout(offerWatches.get(groupId)?.end)
    offerWatches.delete(groupId)
  }
  // A look on its way answers everyone who asks meanwhile; asked during it, it is taken once more.
  const offerLooks = new Map<string, { answer: Promise<TransferOfferResult>; again: boolean }>()
  function lookAtOffer(transfer: NonNullable<GroupsState['transfer']>, groupId: string, opId: string): Promise<TransferOfferResult> {
    const key = groupId + '/' + opId
    const running = offerLooks.get(key)
    if (running) {
      running.again = true
      return running.answer
    }
    const ask = async (): Promise<TransferOfferResult> => {
      for (;;) {
        look.again = false
        const result = await transfer.status({ groupId, opId })
        if (!look.again || result.state !== 'offered') return result
      }
    }
    const look = { again: false } as { answer: Promise<TransferOfferResult>; again: boolean }
    offerLooks.set(key, look)
    look.answer = ask().finally(() => offerLooks.delete(key))
    return look.answer
  }
  function watchOffer(view: GroupView, opId: string, expires?: number) {
    const groupId = view.group.groupId
    unwatchOffer(groupId)
    const look = () => {
      void get()
        .transferStatus(view, opId)
        .then(
          (result) => {
            if (result.state === 'offered') return
            set((s) => ({ transferSignal: s.transferSignal + 1 }))
            if (result.state === 'committed') void get().reread()
          },
          (error) => {
            if (settled(codeOf(error))) unwatchOffer(groupId)
          }
        )
    }
    // Nobody says that time ran out. Once, a moment after it did.
    const end = expires === undefined ? undefined : setTimeout(look, Math.min(Math.max(expires - Date.now(), 0) + 1000, 2 ** 31 - 1))
    offerWatches.set(groupId, { opId, look, end })
  }
  let deviceStatus: GroupsAdapter['groups.commands.status'] | undefined
  let stop: (() => void) | undefined
  // The open Group's row while no list shows it: the same attachment connected again, or the list was refused.
  let carried: GroupSummary | undefined
  let listing: number | undefined
  // A read that failed is owed: it is done again when something says that it may work now, and by itself after growing
  // pauses when its failure passes with time. `worded`: a word asked for the next try. `beside`: only the list, as the
  // open Group was read.
  let owedRead: { target: Target | null; list: boolean; refused: boolean; beside: boolean; owner: number; nav: number; worded?: true } | null = null
  // Paces the tries of the read that is owed, until one works or something else is read.
  let retrying: ReadRetry | undefined
  type Word = 'answer' | 'list' | 'back'
  // What was said while a read was on its way: too late for it, so it counts if that one fails.
  let heard: Word | undefined
  // The read before this one failed too, also after such a word.
  let failedBefore = false
  let visibilityListener: (() => void) | undefined
  let inFlightOpen: { key: string; owner: number; nav: number; promise: Promise<void> } | null = null
  let relists = 0
  let readsOver = 0
  const waitingForRead: (() => void)[] = []
  let session = 0,
    navigation = 0,
    read = 0
  function removeVisibilityListener() {
    if (visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visibilityListener)
    }
    visibilityListener = undefined
  }
  function clearRetry() {
    owedRead = null
    retrying?.stop()
    removeVisibilityListener()
  }
  function resetRetry() {
    clearRetry()
    retrying = undefined
    failedBefore = false
  }
  function owe(target: Target | null, list: boolean, error: unknown, refused = false, beside = false) {
    clearRetry()
    // Another request that worked says nothing about access.
    const word = refused && heard === 'answer' ? undefined : heard
    owedRead = { target, list, refused, beside, owner: session, nav: navigation, ...(word ? { worded: true } : {}) }
    if (typeof document !== 'undefined') {
      visibilityListener = () => void get().resumeOwed('back')
      document.addEventListener('visibilitychange', visibilityListener)
    }
    retrying ??= readRetry(again)
    retrying.failed(error, !!word)
  }
  /** Does the owed read now. While the window is hidden or not connected it stays owed: coming back is a word. */
  function again() {
    const owed = owedRead
    if (!owed || pageHidden() || !api?.online()) return
    clearRetry()
    if (owed.owner !== session || owed.nav !== navigation) return
    if (owed.beside) return void listBeside()
    if (owed.worded) failedBefore = true
    void load(owed.target, owed.list, true, true, !!get().view)
  }
  /** A list that could not be read in full stays owed, whichever Group is opened or left meanwhile. */
  function oweList() {
    const { listError, target, view } = get()
    if (listError) owe(target, true, { code: 'unavailable' }, false, !!view)
  }
  /** Reads the list alone: a failure says nothing about the open Group. */
  async function listBeside() {
    const owner = session
    await get().relist()
    if (owner === session && !owedRead) oweList()
  }
  // Remember only opaque navigation IDs, never rosters or messages.
  const preferences = new Map<string, { expanded: Set<string>; last: Map<string, string> }>()
  function panelAllowed(panel: Panel, groupId = get().target?.groupId) {
    const method = panel && panelMethods[panel]
    if (panel === 'invite')
      return !!get().invitations && !!groupId && offers(get(), 'groups.invite', groupId)
    return !method || (!!groupId && offers(get(), method, groupId))
  }
  function mark(stage: Departure['stage'], error?: string) {
    const d = get().departure
    if (d) set({ departure: { ...d, stage, error } })
  }
  function prefs() {
    const key = get().profile!
    if (!preferences.has(key)) preferences.set(key, { expanded: new Set(), last: new Map() })
    return preferences.get(key)!
  }
  function expand(id: string, open: boolean) {
    const remembered = prefs()
    if (open) remembered.expanded.add(id)
    else remembered.expanded.delete(id)
    set({ expanded: new Set(remembered.expanded) })
  }
  function clear() {
    session++
    carried = undefined
    navigation++
    read++
    resetRetry()
    stop?.()
    stop = undefined
    api = null
    transferOffers.clear()
    transferAccepts.clear()
    for (const { end } of offerWatches.values()) clearTimeout(end)
    offerWatches.clear()
  }
  // Automatic navigation retires the old channel's writes just like a click.
  // A refresh of the same target keeps its token: a change notification may
  // arrive before the create reply that selects the new channel.
  function redirect(target: Target | null, groups: GroupSummary[], error: string | null = null) {
    navigation++
    resetRetry()
    set({
      target,
      groups,
      busy: false,
      refreshing: false,
      channelError: null,
      channelRetrying: false,
      panel: null,
      view: null,
      error
    })
    if (!target) oweList()
  }

  // Plus can make invitations available after connection. Keep the same adapter through later lists.
  function invitationsFor(port: GroupsAdapter | ChatPort | null): GroupsState['invitations'] {
    const invite = port?.['groups.invite']
    if (!invite || !port) return null
    const profile = get().profile
    const owner = session
    const allowed = (view: GroupView) => {
      const { group } = view
      const state = get()
      return (
        owner === session &&
        state.view === view &&
        state.profile === profile &&
        state.target?.groupId === group.groupId &&
        !state.busy &&
        state.online &&
        port['groups.invite'] === invite &&
        port.online() &&
        offers(state, 'groups.invite', group.groupId) &&
        canInvite(group)
      )
    }
    return {
      allowed,
      async send(view, request) {
        if (!allowed(view) || get().panel !== 'invite' || request.groupId !== view.group.groupId)
          throw denied()
        return invite.call(port, request)
      }
    }
  }

  // Only reconcile against a complete, accepted snapshot. Refresh temporarily
  // clears the visible list even for an unchanged membership.
  function retainedInvitations(groups: GroupSummary[]) {
    const previous = get().invitationOps
    if (!previous.size) return previous
    const kept = new Map<string, InviteOperation>()
    for (const group of groups) {
      const op = previous.get(group.groupId)
      if (op && op.memberId === group.myMemberId && canInvite(group) && op.expires > Date.now())
        kept.set(group.groupId, op)
    }
    return kept
  }
  function retainedIssuedInvites(groups: GroupSummary[]) {
    const previous = get().issuedInvites
    if (!previous.size) return previous
    const now = Date.now()
    const kept = new Map<string, readonly IssuedInvite[]>()
    for (const group of groups) {
      const items = previous.get(group.groupId)
      if (!items?.length || !canInvite(group)) continue
      const live = items.filter((item) => item.memberId === group.myMemberId && item.expires > now)
      if (live.length) kept.set(group.groupId, live)
    }
    return kept
  }
  /** The list was read in full: what was said about it goes. */
  const listRead = () => ({
    listError: null,
    ...([PARTIAL_GROUPS, REFRESH_FAILED].includes(get().error ?? '') ? { error: null } : {})
  })
  // Receipt verification collects a private snapshot. Only regular refreshes
  // own the listing marker used to coordinate pending settings writes.
  let partialList = false
  async function collectGroups(
    port: GroupsAdapter | ChatPort,
    current: () => boolean,
    listToken?: number
  ) {
    const rows: GroupSummary[] = []
    let cursor: string | undefined
    const seen = new Set<string>()
    partialList = false
    do {
      if (listToken !== undefined) listing = listToken
      const page = await port['groups.list'](cursor ? { cursor } : {})
      if (!current()) return
      if (listToken !== undefined) listing = undefined
      rows.push(...page.groups)
      // Only hosted Groups came back: the local chat client did not answer.
      if (page.chatUnavailable) partialList = true
      cursor = page.next
      if (cursor && seen.has(cursor)) throw stale()
      if (cursor) seen.add(cursor)
    } while (cursor)
    uniqueIds(rows.map((g) => g.groupId))
    rows.forEach(checkSummary)
    return rows
  }

  /**
   * The open Group is missing from a list. The client also leaves one out while its access changes as it reads, so the
   * Group is asked itself: its row when it answers.
   */
  async function askGroup(port: GroupsAdapter | ChatPort, before: GroupSummary) {
    const info = await port['groups.info']({ groupId: before.groupId })
    if (info.groupId !== before.groupId) throw denied()
    return summaryOf(info, before.hosted)
  }

  /** Reads the open Group again over what is shown. Done when the newest such read is, however long an older one takes. */
  function readOver(target: Target | null): Promise<void> {
    const turn = ++readsOver
    return new Promise((done) => {
      waitingForRead.push(done)
      void load(target, true, true, false, true).finally(() => {
        if (turn === readsOver) for (const answer of waitingForRead.splice(0)) answer()
      })
    })
  }

  /** The discovered row the open Group was opened under, also when the Groups are read anew for another account scope. */
  const openedAs = (target: Target | null, groups: GroupSummary[]) =>
    [...groups, carried].find((g) => g?.discovered && g.groupId === target?.groupId)

  /** `over`: what is shown stays through a list that was behind. Otherwise an editor just asked for waits for the new details. */
  async function load(target: Target | null, list: boolean, retry = true, fromRetry = false, over = false): Promise<void> {
    if (!api) return
    if (!fromRetry) resetRetry()
    heard = undefined
    const port = api,
      token = ++read
    const current = () => token === read && target === get().target
    const lostAccess = (code?: string) =>
      code === 'access_denied' || code === 'forbidden'
    /**
     * A read that failed, or was refused, leaves the open Group selected without its details, and it is read again.
     * A refusal is no proof of a removal: the client also answers one while a sign-in is read, or when the server
     * refused two new passes in a row, and admits this device a moment later. So nothing of the Group is shown until it
     * answers, but only the person opens another screen. Except when another account signed in: one still refused after
     * the last try is not in the Group.
     */
    function failedRead(error: unknown, listFailed = true, close = false) {
      const code = codeOf(error)
      const refused = lostAccess(code)
      const last = failedBefore
      const kept = close || !current() ? null : target
      if (kept && refused) get().chat?.forgetGroupHistory(kept.groupId)
      if (kept && last && refused && get().chat?.switched()) return redirect(null, get().groups)
      const failure = refused
        ? { message: last ? NO_ACCESS : UNCONFIRMED, retryable: true }
        : channelFailure(code ?? (port.online() ? undefined : 'offline'), true)
      const retryAfterMs = retryAfterMsOf(error)
      // What a read over the open Group could not reach stays shown: nobody said that it may not be.
      // Left out of the list, or refused, it closes.
      const shown = kept && !refused && !unanswered && port.online() && failure.retryable ? shownFor(kept) : null
      if (!shown) navigation++
      clearRetry()
      set({
        online: port.online(),
        target: kept,
        ...(shown ? {} : { view: null, panel: null, busy: false }),
        refreshing: false,
        channelError: kept && {
          message: failure.message,
          retryable: failure.retryable,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
        },
        channelRetrying: !!kept && passes(error),
        ...(listFailed ? { listError: REFRESH_FAILED, error: REFRESH_FAILED } : { error: failure.message })
      })
      if ((kept || listFailed) && failure.retryable) owe(kept, true, error, refused)
    }
    const shownFor = (at: Target) => {
      const { view } = get()
      return view?.group.groupId === at.groupId && view.channel.channelId === at.channelId ? view : null
    }
    let groups = get().groups
    const opened = openedAs(target, groups)
    let unanswered: { error: unknown; row: GroupSummary } | undefined
    if (list) {
      try {
        const collected = await collectGroups(port, () => token === read, token)
        if (!collected || token !== read) return
        // One that cannot be read right now keeps what was last read of it, unless this device was refused.
        const rows = collected.map((row) => {
          const known = row.unreachable && row.unreachable !== 'access_denied' && [...groups, carried].find((g) => g?.groupId === row.groupId && g.channels.length)
          return known ? { ...known, unreachable: row.unreachable } : row
        })
        const listed = target && groups.find((g) => g.groupId === target!.groupId)
        const before = listed ?? (carried?.groupId === target?.groupId ? carried : undefined)
        if (before && !before.discovered && !partialList && !rows.some((g) => g.groupId === before.groupId)) {
          try {
            const still = await askGroup(port, before)
            if (still) rows.push(still)
          } catch (error) {
            // Its row stays while it is open. After connecting again it is not shown: this may be another account.
            if (token !== read) return
            unanswered = { error, row: before }
            get().chat?.forgetGroupHistory(before.groupId)
            if (listed) rows.push(listed)
          }
          if (token !== read) return
        }
        if (partialList) {
          // Keep previously listed Groups when the local chat client did not answer; update any that came back.
          const returned = new Map(rows.map((g) => [g.groupId, g]))
          const merged = groups.map((g) => returned.get(g.groupId) ?? g)
          for (const row of rows) if (!merged.some((g) => g.groupId === row.groupId)) merged.push(row)
          groups = once(merged)
        } else {
          groups = once(rows)
          const { row } = unanswered ?? {}
          get().chat?.reconcile(row ? groups.filter((g) => g.groupId !== row.groupId) : groups)
        }
        set({
          groups,
          refreshing: false,
          invitations: get().invitations ?? invitationsFor(port),
          invitationOps: retainedInvitations(groups),
          issuedInvites: retainedIssuedInvites(groups),
          ...(partialList ? { listError: PARTIAL_GROUPS, error: PARTIAL_GROUPS } : listRead())
        })
      } catch (error) {
        if (token !== read) return
        const code = codeOf(error)
        const transportFailed = listing === token
        listing = undefined
        if (lostAccess(code)) {
          get().chat?.forgetAllHistory()
          carried = groups.find((g) => g.groupId === target?.groupId) ?? carried
          set({ groups: [], invitationOps: new Map(), issuedInvites: new Map() })
        }
        failedRead(error, true, !transportFailed)
        return
      }
    }
    if (!target || !current()) return get().listError ? oweList() : resetRetry()
    if (unanswered) return failedRead(unanswered.error, false)
    const { groupId, channelId } = target
    const group = groups.find((g) => g.groupId === groupId)
    // One opened before it could be read opens under its own row once that is listed. Until then it is tried again, but
    // not for another account than the one that opened it.
    const own = opened && ownRows(groups)(opened)
    if (own) return get().open(own.groupId)
    if (opened && group && !(opened === carried && get().chat?.switched())) return get().open(groupId)
    if (list && group?.unreachable) return failedRead({ code: group.unreachable }, false)
    const selected = group?.channels.find((c) => c.channelId === channelId)
    const channel = selected ?? group?.channels.find((c) => c.isGeneral)
    if (!group || !channel) {
      prefs().last.delete(groupId)
      redirect(null, groups)
      return
    }
    if (!selected) {
      target = { groupId, channelId: channel.channelId }
      redirect(target, groups)
    }
    const chat = get().chat
    // Its messages first: they wait for no answer about who else reads them, or what may be done there.
    const show = group.discovered ? undefined : chat?.history.first(group, channel.channelId, () => reading, () => !!port.online() && current())
    let readingDetails = true
    // The Group answered and refused only this channel: that is about the channel, not a moment's refusal of the device.
    let channelRefused = false
    const reading = port['groups.info']({ groupId })
    try {
      const [info, detail] = await Promise.all([
        reading,
        port['groups.channels.info']({ groupId, channelId: channel.channelId, shown: true }).catch(async (error) => {
          if (lostAccess(codeOf(error))) {
            // Hidden at once. Whether only the channel is refused is the Group's to say; without its answer it stays hidden.
            if (current()) {
              set({ view: null, panel: null })
              chat?.forgotten({ groupId, channelId: channel.channelId })
            }
            channelRefused = await reading.then(
              () => true,
              (failed) => {
                if (lostAccess(codeOf(failed))) throw failed
                return false
              }
            )
          }
          throw error
        })
      ])
      if (!current()) return
      // Only a rejected read can be a disconnect. Invalid data always closes the view.
      readingDetails = false
      const view = checkDetails(group, channel.channelId, info, detail)
      if (detail.adminsOnly && group.role === 'member') chat?.forgetDrafts(group, channel.channelId, true)
      prefs().last.set(group.groupId, channel.channelId)
      chat?.answered()
      resetRetry()
      const { channelError: prevChannelError, panel, busy, view: before } = get()
      // An editor still has the choices made from the details before these. An invitation needs none of them, only the
      // permission and the member who asked for it: making one is itself a change of the Group.
      const outdated =
        panel === 'invite'
          ? !canInvite(view.group) || (!!before && before.group.myMemberId !== view.group.myMemberId)
          : editor(panel) && !!before && before.group.revision !== view.group.revision
      // The settings stand in its place: whoever comes back from them reads it as it is then.
      if (panel !== 'group') show?.(view)
      set({
        target,
        view,
        ...(outdated ? { panel: null } : {}),
        channelError: null,
        channelRetrying: false,
        ...(outdated && panel !== 'invite' && !busy
          ? { error: 'Group changed. Review the latest details before editing again.' }
          : prevChannelError && get().error === prevChannelError.message
            ? { error: null }
            : {})
      })
      oweList()
    } catch (error) {
      if (!current()) return
      const code = codeOf(error)
      if (readingDetails && !lostAccess(code) && !port.online()) return failedRead(error)
      // A newer revision (an invitation issued a moment ago commits one) only means the list was behind: read again
      // and keep the panel the person asked for. Its editor checks the fresh details before anything is saved.
      if (retry && (code === 'stale_revision' || code === 'revision_conflict')) {
        if (!over) set({ view: null })
        return load(target, true, false, fromRetry, over)
      }
      if (retry && !channel.isGeneral && channelRefused) {
        // The restricted channel may be gone while membership remains.
        chat?.forgetDrafts(group, channel.channelId)
        const general = group.channels.find((c) => c.isGeneral)
        if (general) {
          const fallback = { groupId, channelId: general.channelId }
          redirect(fallback, groups)
          return load(fallback, true, false)
        }
      }
      if (lostAccess(code)) {
        const invitationOps = new Map(get().invitationOps)
        invitationOps.delete(groupId)
        const issuedInvites = new Map(get().issuedInvites)
        issuedInvites.delete(groupId)
        set({ invitationOps, issuedInvites })
        return failedRead(error, false)
      }
      // Details of another revision than the list are not malformed: the Group is changing faster than it is read.
      const failure = channelFailure(code, readingDetails || code === 'stale_revision')
      if (failure.malformed) {
        redirect(null, groups, failure.message)
        return
      }
      const retryAfterMs = retryAfterMsOf(error)
      const keepView = failure.retryable ? shownFor(target) : null
      // Keep the Group listed and the target selected so the workspace explains why and retries.
      // When retrying a transient failure on the currently shown channel, keep its last good messages on screen.
      if (!keepView) navigation++
      set({
        view: keepView,
        panel: keepView ? get().panel : null,
        // An edit being saved over what stays shown goes on.
        ...(keepView ? {} : { busy: false }),
        refreshing: false,
        target,
        channelError: {
          message: failure.message,
          retryable: failure.retryable,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
        },
        channelRetrying: passes(error),
        error: failure.message
      })
      if (failure.retryable) owe(target, false, error)
    }
  }
  return {
    ...initial,
    profile: null,
    activate(profile) {
      clear()
      unsettled.clear()
      undecided.clear()
      writing.clear()
      set({ ...initial, profile })
    },
    async connect(profile, port) {
      if (profile !== get().profile) return
      const creation = port?.creation
        ? { port: port.creation, scope: port.creation.recoveryScope }
        : null
      // The same attachment connecting again (another account scope) keeps the open Group selected: the refresh below
      // reads it again, and closes it when this account is not in it.
      const target = port && port === api ? get().target : null
      const row = target ? (get().groups.find((g) => g.groupId === target.groupId) ?? carried) : undefined
      // Check the previous attachment before clear() retires its callbacks.
      // current() compares the applicant and its captured trust scope, even
      // when the adapter rotates that scope in place.
      const previous = port === api && get().join?.current() ? get().join : null
      const pendingJoin = previous ? get().pendingJoin : null
      const resume =
        !pendingJoin &&
        get().creation?.port.signedIn === false &&
        creation?.port.signedIn === true &&
        previous?.signingIn?.()
      clear()
      const owner = session
      const applicant = port?.join
      const scope = applicant?.recoveryScope
      const join: JoinSession | null = resume
        ? previous
        : port && applicant && scope
          ? {
              port: applicant,
              current: () =>
                get().join === join && port.join === applicant && applicant.recoveryScope === scope,
              online: () => port.online()
            }
          : null
      deviceStatus = port?.['groups.commands.status']
      const privateGroup = (groupId: string) =>
        owner === session &&
        !!port &&
        port.online() &&
        !get().groups.find((g) => g.groupId === groupId)?.hosted
      const waiting = port?.['groups.bots.pending']
      const withdraw = port?.['groups.bots.remove']
      const receipt = port?.['groups.commands.status']
      // An unresolved withdrawal keeps its whole request, across reconnects, until it settles. A retry reads the receipt
      // of that opId first and resends the same request only when the child does not know the opId (Rule 4).
      const committed = async ({ groupId, opId }: { groupId: string; opId: string }): Promise<boolean | undefined> => {
        try {
          const check = await receipt!.call(port, { groupId, opId })
          return check.opId === opId && check.state === 'committed' ? true : undefined
        } catch (error) {
          return codeOf(error) === 'unknown_operation' ? false : undefined
        }
      }
      const withdrawn = async (slot: string, asked: Withdrawal) => {
        const saved = unresolvedWithdrawals.get(slot)
        if (saved) {
          const done = await committed(saved)
          if (done === undefined) throw Object.assign(new Error('unavailable'), { code: 'unavailable' })
          if (done) return void unresolvedWithdrawals.delete(slot)
        }
        const input = saved ?? asked
        unresolvedWithdrawals.set(slot, input)
        try {
          await withdraw!.call(port, input)
        } catch (error) {
          if (settled(codeOf(error))) unresolvedWithdrawals.delete(slot)
          if (settled(codeOf(error)) || !(await committed(input))) throw error
        }
        unresolvedWithdrawals.delete(slot)
      }
      const pendingBots: PendingBotsPort | null =
        port && waiting
          ? {
              canRemove: !!(withdraw && receipt),
              async list(groupId) {
                const group = get().groups.find((g) => g.groupId === groupId)
                if (!privateGroup(groupId) || !group || !canApprove(group)) return []
                const res = await waiting.call(port, { groupId })
                return res.groupId === groupId ? res.bots : []
              },
              async remove(view, botId) {
                const { group } = view
                if (!withdraw || !receipt || !privateGroup(group.groupId) || !canApprove(group)) throw denied()
                // Approved since: it is a bot of the Group now, removed in Group settings.
                if (group.bots.some((b) => b.botId === botId)) throw stale()
                try {
                  await withdrawn(`${profile}:${group.groupId}:${botId}`, {
                    groupId: group.groupId,
                    opId: crypto.randomUUID().replaceAll('-', ''),
                    expectedRevision: group.revision,
                    botId
                  })
                } catch (error) {
                  if (codeOf(error) === 'stale_revision' && owner === session) await get().reread()
                  throw error
                }
                if (owner === session) await get().reread()
              }
            }
          : null
      set({
        ...initial,
        target,
        pendingBots,
        chat: port && 'chat' in port ? port.chat : null,
        edits: port && 'chat' in port ? port.edits : null,
        approvals: !!(port?.['groups.pending.list'] && port['groups.pending.decide'] && port['groups.commands.status']),
        devices: port && 'chat' in port ? (port['groups.devices'] ?? null) : null,
        transfer: port && 'chat' in port ? (port.transfer ?? null) : null,
        connected: !!port,
        join,
        pendingJoin,
        invitations: invitationsFor(port),
        creation,
        // An unconfirmed leave or delete survives a reconnect: only its receipt settles it.
        departure: get().departure?.stage === 'confirm' ? null : get().departure,
        expanded: new Set(prefs().expanded)
      })
      if (!port) return
      api = port
      carried = row
      stop = port.subscribe(() => {
        if (owner === session) void get().refresh()
      })
      await get().refresh()
    },
    async loadRequests(groupId) {
      const port = api
      const group = get().groups.find((g) => g.groupId === groupId)
      const list = port?.['groups.pending.list']
      if (
        !port ||
        !list ||
        !get().approvals ||
        !group ||
        !canApprove(group) ||
        !port.online()
      )
        return
      const owner = session
      const items: PendingRequest[] = []
      let cursor: string | undefined
      try {
        // Bounded: a handful of pages of up to 16 requests.
        for (let page = 0; page < 8; page++) {
          const result = await list.call(port, { groupId, ...(cursor ? { cursor } : {}) })
          if (owner !== session || result.groupId !== groupId) return
          items.push(...result.requests)
          cursor = result.next
          if (!cursor) break
        }
      } catch {
        if (owner !== session) return
        const requests = new Map(get().requests)
        // A failed read never clears a decision still being written: keep its row and keep the list busy.
        const busy = writing.get(groupId)
        const kept = get().requests.get(groupId)
        if (busy && kept) requests.set(groupId, { ...kept, deciding: busy })
        else requests.delete(groupId)
        set({ requests })
        return
      }
      const requests = new Map(get().requests)
      const before = get().requests.get(groupId)
      const fresh = items.filter((r) => r.expires > Date.now())
      // A decision still in flight keeps its row busy through any refresh.
      // A decision still being written keeps the list busy, whether or not this read still shows its row.
      const deciding = writing.get(groupId)
      requests.set(groupId, {
        items: fresh,
        ...(deciding ? { deciding } : {}),
        ...(before?.refocus !== undefined ? { refocus: before.refocus } : {})
      })
      set({ requests })
    },
    focused(groupId) {
      const entry = get().requests.get(groupId)
      if (entry?.refocus === undefined) return
      const requests = new Map(get().requests)
      requests.set(groupId, { ...entry, refocus: undefined })
      set({ requests })
    },
    recordInvite(groupId, invite) {
      const now = Date.now()
      if (invite.expires <= now) return
      const issuedInvites = new Map(get().issuedInvites)
      const existing = (issuedInvites.get(groupId) ?? []).filter(
        (item) => item.inviteId !== invite.inviteId && item.memberId === invite.memberId && item.expires > now
      )
      issuedInvites.set(groupId, [Object.freeze(invite), ...existing].slice(0, 32))
      set({ issuedInvites })
    },
    forgetInvite(groupId, inviteId) {
      const existing = get().issuedInvites.get(groupId)
      if (!existing?.length) return
      const next = existing.filter((item) => item.inviteId !== inviteId)
      if (next.length === existing.length) return
      const issuedInvites = new Map(get().issuedInvites)
      if (next.length) issuedInvites.set(groupId, next)
      else issuedInvites.delete(groupId)
      set({ issuedInvites })
    },
    async decide(view, requestId, approve) {
      const port = api
      const { group } = view
      const decide = port?.['groups.pending.decide']
      const status = port?.['groups.commands.status']
      const current = get().requests.get(group.groupId)
      if (
        !port ||
        !decide ||
        !status ||
        !canApprove(group) ||
        !port.online() ||
        current?.deciding ||
        !current?.items.some((r) => r.requestId === requestId)
      )
        return
      const owner = session
      const groupId = group.groupId
      const mark = (next: JoinRequests) => {
        if (owner !== session) return
        const requests = new Map(get().requests)
        requests.set(groupId, next)
        set({ requests })
      }
      mark({ ...current, deciding: requestId, error: undefined })
      const index = current.items.findIndex((r) => r.requestId === requestId)
      const key = groupId + '/' + requestId
      // A decision keeps its opId until it settles. The next click reads that receipt before writing anything.
      const kept = undecided.get(key)
      const input = kept ?? {
        groupId,
        opId: crypto.randomUUID().replaceAll('-', ''),
        expectedRevision: group.revision,
        requestId,
        approve
      }
      undecided.set(key, input)
      writing.set(groupId, requestId)
      // Reads the receipt of the latest attempt for this request, whichever choice it was.
      // true: committed; false: the journal never saw it; undefined: still unknown.
      const receipt = (opId = undecided.get(key)?.opId ?? input.opId) =>
        status.call(port, { groupId, opId }).then(
          (r) => r.opId === opId,
          (e: unknown) => (codeOf(e) === 'unknown_operation' ? false : undefined)
        )
      let done = false
      let code: string | undefined
      try {
        const found = kept ? await receipt() : false
        if (found === undefined) throw Object.assign(new Error(), { code: 'unavailable' })
        if (found) done = true
        else {
          // Nothing landed: a new choice is a new decision; the same one keeps its opId.
          const send =
            kept && kept.approve !== approve
              ? { ...input, opId: crypto.randomUUID().replaceAll('-', ''), approve }
              : input
          if (send !== input) undecided.set(key, send)
          await decide.call(port, send)
          done = true
        }
      } catch (error) {
        code = codeOf(error)
        // A lost reply: read the journal instead of deciding again.
        if (code !== 'access_denied' && code !== 'stale_revision' && code !== 'not_found')
          done = (await receipt()) === true
      }
      const settledNow =
        done || code === 'access_denied' || code === 'stale_revision' || code === 'not_found'
      if (settledNow) undecided.delete(key)
      if (!done) {
        writing.delete(groupId)
        if (owner === session)
          mark({
            ...current,
            error:
              code === 'not_found'
                ? 'This request is no longer waiting.'
                : code === 'stale_revision'
                  ? 'Group changed. Try again.'
                  : 'Could not save the decision. Try again.'
          })
        return
      }
      if (owner !== session) return
      // Every decision changes the Group's revision: read the Group and the list again before the next one.
      mark({
        ...(get().requests.get(groupId) ?? current),
        deciding: requestId,
        refocus: Math.max(0, index)
      })
      await get().reread()
      writing.delete(groupId)
      await get().loadRequests(groupId)
      const after = get().requests.get(groupId)
      if (owner === session && after) mark({ ...after, deciding: undefined })
    },
    async refresh() {
      if (!api) return
      resetRetry()
      const { join } = get()
      if (join && !join.current()) set({ join: null, pendingJoin: null })
      const online = api.online()
      const { target, panel, busy } = get()
      if (!online && busy) navigation++
      const editing = panel === 'create' || panel === 'access'
      set({
        online,
        busy: online && busy,
        refreshing: true,
        listError: null,
        channelError: null,
        channelRetrying: false,
        view: null,
        panel: editing || panel === 'invite' ? null : panel,
        error:
          editing && !busy ? 'Group changed. Review the latest details before editing again.' : null
      })
      await load(target, true)
    },
    async reread(told) {
      const { view, target } = get()
      if (told && owedRead && retrying?.held()) return void (owedRead.list = true)
      if (!view || !api?.online()) return get().refresh()
      set({ refreshing: true, listError: null, channelRetrying: !!get().channelError })
      await readOver(target)
    },
    resumeOwed(word) {
      const owed = owedRead
      if (!owed) {
        if (heard === undefined || heard === 'answer') heard = word
        return false
      }
      if (pageHidden() || !api?.online()) return false
      if (owed.owner !== session || owed.nav !== navigation) return clearRetry(), false
      // Another request that worked says nothing about access.
      if (owed.refused && word === 'answer') return false
      owed.worded = true
      retrying?.word()
      return owedRead !== owed
    },
    async relist() {
      const port = api
      const owner = session
      // A read under way has a list from before: this one comes after it.
      if (!port || get().refreshing) return false
      const token = read
      const before = new Set(get().groups)
      // The newest one counts: an older list that comes back after it would take away what it added.
      const turn = ++relists
      const rows: GroupSummary[] = []
      try {
        const seen = new Set<string>()
        let cursor: string | undefined
        do {
          const page = await port['groups.list'](cursor ? { cursor } : {})
          if (api !== port || owner !== session || token !== read || turn !== relists || page.chatUnavailable) return false
          rows.push(...page.groups)
          cursor = page.next
          if (cursor && seen.has(cursor)) return false
          if (cursor) seen.add(cursor)
        } while (cursor)
        uniqueIds(rows.map((g) => g.groupId))
        rows.forEach(checkSummary)
      } catch {
        // Nothing the person asked for, so nothing is said: what is listed stays.
        return false
      }
      const listed = new Map(rows.map((g) => [g.groupId, g]))
      const { groups, target, invitations } = get()
      // One that could not be read shows what it is now, unless its row changed while this list was on its way.
      const kept = groups
        .filter((g) => {
          // Nothing of it was read here: the client lists it under another id once its server refused this device.
          const bare = g.discovered || (g.unreachable && !g.channels.length && before.has(g))
          return !bare || listed.has(g.groupId) || g.groupId === target?.groupId
        })
        .map((g) => {
          const now = listed.get(g.groupId)
          const readable = now && !now.unreachable && !now.discovered
          return readable && g.unreachable && before.has(g) && g.groupId !== target?.groupId ? now : g
        })
      const next = once([...kept, ...rows.filter((g) => !groups.some((known) => known.groupId === g.groupId))])
      const changed = next.length !== groups.length || next.some((g, i) => g !== groups[i])
      const offered = invitations ?? invitationsFor(port)
      if (changed || offered !== invitations || get().listError)
        set({ groups: changed ? next : groups, invitations: offered, ...listRead() })
      // The one that is open is listed under its own row again: it opens there, with what was being written.
      const opened = openedAs(target, groups)
      const own = opened && ownRows(next)(opened)
      if (own) {
        get().chat?.reconcile(next.filter((g) => listed.has(g.groupId)))
        void get().open(own.groupId)
      }
      // Rows that this list lacks may stay on screen. What waits to be sent goes by the list alone.
      get().chat?.relisted(rows)
      return true
    },
    toggle(id) {
      expand(id, !get().expanded.has(id))
    },
    async openReceipt(groupId, channelId, current, joinedMemberId, shown = () => true) {
      const port = api
      if (!port || !current() || !groupId) return false
      const owner = session
      const valid = () => owner === session && api === port && current() && port.online()
      const info = await port['groups.info']({ groupId })
      if (!valid() || info.groupId !== groupId) return false
      const general = info.channels.find((c) => c.isGeneral)
      if (
        (joinedMemberId === undefined
          ? info.role !== 'owner'
          : !joinedMemberId || info.myMemberId !== joinedMemberId) ||
        !general ||
        (channelId !== undefined && channelId !== general.channelId)
      )
        return false
      const summary = summaryOf(info)
      checkSummary(summary)
      const detail = await port['groups.channels.info']({ groupId, channelId: general.channelId })
      if (!valid()) return false
      const upsert = (list: GroupSummary[]) => {
        const existing = list.find((g) => g.groupId === groupId)
        const next: GroupSummary = existing?.hosted ? { ...summary, hosted: true } : summary
        return existing ? list.map((g) => (g.groupId === groupId ? next : g)) : [...list, next]
      }
      const groups = upsert(get().groups)
      const currentSummary = groups.find((g) => g.groupId === groupId)!
      const view = checkDetails(currentSummary, general.channelId, info, detail)
      const target = { groupId, channelId: general.channelId }
      if (!shown()) {
        expand(groupId, true)
        set({ groups })
        // A list already being read can be older than this Group: it would drop it again, or add it a second time under
        // the id a discovery gave it. Whoever asked for a relist asks again.
        relists++
        if (get().refreshing) void get().refresh()
        return true
      }
      resetRetry()
      navigation++
      read++
      prefs().last.set(groupId, general.channelId)
      expand(groupId, true)
      set({
        groups,
        invitationOps: retainedInvitations(groups),
        issuedInvites: retainedIssuedInvites(groups),
        view,
        target,
        panel: null,
        busy: false,
        refreshing: false,
        listError: null,
        channelError: null,
        channelRetrying: false,
        error: null,
        online: true
      })
      return true
    },
    async open(groupId, channelId, panel = null) {
      const group = get().groups.find((g) => g.groupId === groupId)
      if (!group || !api) return
      // A discovered-only hosted Group has no channels or local device key yet: opening it enrolls once (with the
      // same persisted key on retry) and refreshes the list before opening #general.
      if (group.discovered && !group.channels.length) {
        const owner = session
        const nav = ++navigation
        resetRetry()
        set({
          target: { groupId, channelId: '' },
          panel: null,
          view: null,
          busy: true,
          channelError: null,
          channelRetrying: false,
          error: null
        })
        try {
          const info = await api['groups.info']({ groupId })
          if (owner !== session || nav !== navigation) return
          const general = info.channels.find((c) => c.isGeneral) ?? info.channels[0]
          if (!general) throw new Error()
          await load(null, true, false)
          if (owner !== session || nav !== navigation) return
          // Let in, but refused again before it was listed: that passes, so it can be tried again.
          if (!get().groups.some((g) => g.groupId === info.groupId)) throw Object.assign(new Error(), { code: 'pass_required' })
          set({ busy: false })
          await get().open(info.groupId, general.channelId, panel)
        } catch (error) {
          if (owner !== session || nav !== navigation) return
          const failure = channelFailure(codeOf(error), true)
          set({
            busy: false,
            view: null,
            panel: null,
            channelError: { message: failure.message, retryable: failure.retryable },
            channelRetrying: false,
            error: failure.message
          })
        }
        return
      }
      if (!panelAllowed(panel, groupId)) panel = null
      const remembered = prefs().last.get(groupId)
      const id =
        channelId ??
        group.channels.find((c) => c.channelId === remembered)?.channelId ??
        group.channels.find((c) => c.isGeneral)?.channelId
      if (!id && !group.unreachable) return
      const key = `${groupId}/${id}`
      if (
        inFlightOpen &&
        inFlightOpen.key === key &&
        inFlightOpen.owner === session &&
        inFlightOpen.nav === navigation
      ) {
        if (panel !== get().panel) set({ panel })
        return inFlightOpen.promise
      }
      const sameView =
        get().view?.group.groupId === groupId && get().view?.channel.channelId === id
          ? get().view
          : null
      resetRetry()
      navigation++
      expand(groupId, true)
      const target = { groupId, channelId: id ?? '' }
      set({
        target,
        panel,
        view: sameView,
        channelError: null,
        channelRetrying: false,
        error: null,
        busy: false
      })
      const flight = {
        key,
        owner: session,
        nav: navigation,
        promise: Promise.resolve()
      }
      // One that could not be read is listed anew: that says whether it can be now, or why not.
      flight.promise = load(target, !!group.unreachable).finally(() => {
        if (inFlightOpen === flight) inFlightOpen = null
      })
      inFlightOpen = flight
      await flight.promise
    },
    startDeparture(view, kind) {
      if (get().departure?.stage === 'busy' || get().departure?.stage === 'uncertain') return
      if (!offers(get(), kind === 'leave' ? 'groups.leave' : 'groups.delete', view.group.groupId))
        return
      set({ departure: { view, kind, stage: 'confirm' } })
    },
    // Only before anything was sent or after a refusal: an unconfirmed departure stays until it settles.
    closeDeparture() {
      if (get().departure?.stage === 'confirm') set({ departure: null })
    },
    show(panel) {
      if (!panelAllowed(panel)) return
      // While an edit is saved its editor stays, and no other one opens on details about to change.
      if (get().busy && (editor(get().panel) || editor(panel))) return
      set({ panel, error: null })
    },
    leave() {
      if (!get().target) return
      resetRetry()
      navigation++
      // A pending list must still finish after leaving Chats. Its detail read
      // is fenced by the target as well as the read generation.
      set({
        view: null,
        target: null,
        panel: null,
        channelError: null,
        channelRetrying: false,
        error: null,
        busy: false
      })
      oweList()
    },
    connectDevices(devices, status) {
      deviceStatus = status
      set({ devices: devices ?? null })
    },
    bumpTransferSignal() {
      for (const offer of [...offerWatches.values()]) offer.look()
      // The look says so itself when the offer shown came to something.
      const shown = get().view?.group.groupId
      if (shown === undefined || !offerWatches.has(shown)) set((s) => ({ transferSignal: s.transferSignal + 1 }))
    },
    async transferOffer(view, successorMemberId) {
      const transfer = get().transfer
      if (!transfer) throw Object.assign(new Error('Transfer unavailable'), { code: 'unsupported' })
      const groupId = view.group.groupId
      const key = groupId + '/' + successorMemberId
      const started = session
      const request =
        transferOffers.get(key) ??
        Object.freeze({
          groupId,
          opId: crypto.randomUUID().replaceAll('-', ''),
          expectedRevision: view.group.revision,
          successorMemberId
        })
      transferOffers.set(key, request)
      try {
        const result = await transfer.offer({ ...request })
        if (result.state === 'committed' || result.state === 'expired') transferOffers.delete(key)
        else if (started === session) watchOffer(view, request.opId, result.expires)
        return result
      } catch (error) {
        if (settled(codeOf(error)) && transferOffers.get(key) === request) transferOffers.delete(key)
        else if (started === session) watchOffer(view, request.opId)
        throw error
      }
    },
    async transferStatus(view, opId) {
      const transfer = get().transfer
      if (!transfer) throw Object.assign(new Error('Transfer unavailable'), { code: 'unsupported' })
      const started = session
      let result: TransferOfferResult
      try {
        result = await lookAtOffer(transfer, view.group.groupId, opId)
      } catch (error) {
        // The child never journaled this offer (it failed before the write): nothing to read back, so the
        // owner may start a new offer with a fresh opId. The old opId is never resent.
        if (codeOf(error) === 'unknown_operation' && started === session) {
          // Only the lookup's own offer: never a newer offer or another profile's.
          const groupId = view.group.groupId
          for (const [k, req] of transferOffers)
            if (req.groupId === groupId && req.opId === opId) {
              transferOffers.delete(k)
              unwatchOffer(groupId)
            }
        }
        throw error
      }
      if ((result.state === 'committed' || result.state === 'expired') && started === session) {
        // Settle only this lookup's offer: a newer offer for the Group keeps its entry and its watch.
        for (const [k, req] of transferOffers)
          if (req.groupId === view.group.groupId && req.opId === opId) {
            transferOffers.delete(k)
            unwatchOffer(view.group.groupId)
          }
      }
      return result
    },
    async transferPending(groupId) {
      const transfer = get().transfer
      if (!transfer) return []
      const res = await transfer.pending({ groupId })
      return res.groupId === groupId ? res.offers : []
    },
    async transferAccept(view, transferId) {
      const transfer = get().transfer
      if (!transfer) throw Object.assign(new Error('Transfer unavailable'), { code: 'unsupported' })
      const groupId = view.group.groupId
      const key = groupId + '/' + transferId
      const request =
        transferAccepts.get(key) ??
        Object.freeze({
          groupId,
          opId: crypto.randomUUID().replaceAll('-', ''),
          expectedRevision: view.group.revision,
          transferId
        })
      transferAccepts.set(key, request)
      try {
        const result = await transfer.accept({ ...request })
        if (result.state === 'expired') transferAccepts.delete(key)
        return result
      } catch (error) {
        if (settled(codeOf(error)) && transferAccepts.get(key) === request) transferAccepts.delete(key)
        throw error
      }
    },
    frozenTransfer(groupId) {
      for (const req of transferOffers.values())
        if (req.groupId === groupId) return { opId: req.opId, successorMemberId: req.successorMemberId }
      return undefined
    },
    forgetTransfer(groupId) {
      unwatchOffer(groupId)
      for (const [k, req] of transferOffers) if (req.groupId === groupId) transferOffers.delete(k)
      for (const [k, req] of transferAccepts) if (req.groupId === groupId) transferAccepts.delete(k)
    },
    async deviceWrite(view, input) {
      const devices = get().devices
      if (!devices) throw Object.assign(new Error('Devices unavailable'), { code: 'unsupported' })
      const groupId = view.group.groupId
      const key = JSON.stringify([groupId, input])
      const kept = deviceWrites.get(key)
      const request =
        kept ??
        (Object.freeze({
          ...input,
          groupId,
          opId: crypto.randomUUID().replaceAll('-', ''),
          expectedRevision: view.group.revision
        }) as Readonly<DevicesInput & { opId: string }>)
      deviceWrites.set(key, request)
      {
        if (kept && deviceStatus) {
          let found: boolean
          const unconfirmed = () => Object.assign(new Error('Device change not confirmed yet'), { code: 'uncertain' })
          try {
            const r = await deviceStatus({ groupId, opId: request.opId })
            // The pinned client's receipt for a device approval or removal is `{revision}`. Anything else (another
            // opId, a channel or invitation receipt) does not say what happened: keep the write and send nothing.
            const result = r.result as Record<string, unknown>
            if (r.opId !== request.opId || Object.keys(result).join() !== 'revision') throw unconfirmed()
            found = true
          } catch (error) {
            if (codeOf(error) === 'uncertain') throw error
            // Only "no such operation" means it never ran. A denied, busy or unreachable lookup leaves the
            // outcome unknown: the frozen request stays, and nothing is sent.
            if (codeOf(error) !== 'unknown_operation') throw unconfirmed()
            found = false
          }
          if (found) {
            deviceWrites.delete(key)
            return
          }
        }
        try {
          await devices({ ...request })
        } catch (error) {
          if (settled(codeOf(error)) && deviceWrites.get(key) === request) deviceWrites.delete(key)
          throw error
        }
        deviceWrites.delete(key)
      }
    },
    async save(view, change) {
      if (
        !api ||
        !offers(get(), changeMethods[change.kind], view.group.groupId) ||
        get().busy ||
        // A departure keeps its own frozen view: the Group may have left the list while it is unconfirmed.
        (departing(change) ? get().departure?.view !== view : get().view !== view) ||
        !api.online() ||
        !get().online
      )
        return
      const owner = navigation
      set({ busy: true, error: null })
      if (departing(change)) mark('busy')
      const port = api as GroupsAdapter
      const status = port['groups.commands.status']
      const groupId = view.group.groupId
      // The same edit keeps its opId and revision until it settles: a lost reply is read back, never re-issued.
      // Keyed by what the write targets: the channel only for a channel's own settings, else the Group.
      const channelWrite =
        change.kind === 'access' || change.kind === 'posting' || change.kind === 'mute'
      const key = JSON.stringify([groupId, channelWrite ? view.channel.channelId : null, change])
      const kept = unsettled.get(key)
      const attempt = kept ?? {
        key,
        opId: crypto.randomUUID().replaceAll('-', ''),
        expectedRevision: view.group.revision
      }
      unsettled.set(key, attempt)
      // A receipt settles the write only if it is the receipt of this very write.
      const fits = (result: Record<string, unknown>) => {
        switch (change.kind) {
          case 'mute':
            return result.channelId === view.channel.channelId && result.muted === change.muted
          case 'create':
            return typeof result.channelId === 'string' && !('muted' in result)
          case 'access':
            return result.channelId === view.channel.channelId && !('muted' in result)
          default:
            return (
              'revision' in result &&
              !('channelId' in result) &&
              !('muted' in result) &&
              !('inviteId' in result)
            )
        }
      }
      const unknown = () => Object.assign(new Error(), { code: 'uncertain' })
      // Only a receipt, or the journal's word that it never saw the write, resolves it. Anything else (a denied
      // read, a receipt of another write) leaves it unknown, with its opId kept.
      const receipt = async () => {
        if (!status) throw unknown()
        let r
        try {
          r = await status.call(port, { groupId, opId: attempt.opId })
        } catch (error) {
          if (codeOf(error) === 'unknown_operation') return undefined
          throw unknown()
        }
        if (r.opId !== attempt.opId || !fits(r.result as Record<string, unknown>)) throw unknown()
        const result = r.result as { channelId?: string }
        return { channelId: result.channelId }
      }
      try {
        let created: string | undefined
        // A departure is never resent blind: a client that cannot read receipts leaves it unknown.
        if (kept && departing(change) && !status) throw unknown()
        const found = kept ? await receipt() : undefined
        if (found) created = change.kind === 'create' ? found.channelId : undefined
        else
          try {
            created = await applyChange(port, view, change, attempt.opId, attempt.expectedRevision)
          } catch (error) {
            // Only an answer that says what happened settles the edit. Otherwise read the journal once.
            if (settled(codeOf(error))) throw error
            const late = await receipt().catch(() => undefined)
            if (!late) throw unknown()
            created = change.kind === 'create' ? late.channelId : undefined
          }
        if (unsettled.get(key) === attempt) unsettled.delete(key)
        if (owner !== navigation) return
        if (departing(change)) {
          // This device is revoked there now: the Group leaves the list, with what was written for it.
          get().chat?.forgetDrafts(view.group)
          set({
            departure: null,
            view: null,
            target: null,
            panel: null,
            error: null,
            groups: get().groups.filter((g) => g.groupId !== groupId)
          })
          await load(null, true)
          return
        }
        const target = created ? { groupId: view.group.groupId, channelId: created } : get().target
        if (created) expand(view.group.groupId, true)
        const panel =
          change.kind === 'access'
            ? 'channel'
            : change.kind === 'rename' ||
                change.kind === 'retention' ||
                change.kind === 'member.remove' ||
                change.kind === 'bot.remove'
              ? 'group'
              : created
                ? null
                : get().panel
        // Only a channel just made is another one to open.
        set({ ...(created ? { view: null } : {}), target, panel, error: null })
        await readOver(target)
      } catch (error) {
        if (settled(codeOf(error)) && unsettled.get(key) === attempt) unsettled.delete(key)
        const code = codeOf(error)
        // A lost reply that could not be read back is not success or failure (Rule 4): keep its opId.
        const lost = !settled(code) || code === 'uncertain'
        if (departing(change)) {
          mark(
            lost ? 'uncertain' : 'confirm',
            lost ? "Can't confirm yet. Check again in a moment." : refusal(code)
          )
          return
        }
        if (owner !== navigation) return
        if (lost) {
          set({ error: "Can't confirm yet. Check again in a moment." })
          return
        }
        if (code === 'access_denied' || code === 'forbidden') {
          // A pending list will request fresh details. Otherwise restart the
          // read so even a successful pre-denial response cannot restore access.
          set({ view: null, panel: null, error: 'Could not save changes.' })
          if (listing !== read) await load(get().target, true)
          return
        }
        if (code === 'uncertain') {
          // Rule 4: not success, not failure. The opId stays; the next try reads the receipt first.
          set({ error: "Can't confirm yet. Check again in a moment." })
          return
        }
        if (code === 'update_required') {
          set({ error: 'This server needs an update before it can do this.' })
          return
        }
        if (code === 'revision_conflict' || code === 'stale_revision') {
          set({ panel: null, error: 'Group changed. Review the latest details before editing again.' })
          await readOver(get().target)
        } else if (code === 'invalid_params' || code === 'name_unavailable' || code === 'limit') {
          set({
            error:
              code === 'name_unavailable'
                ? 'Choose another name.'
                : 'Check your changes and try again.'
          })
        } else {
          set({ panel: null, error: 'Could not save changes. Refresh Groups.' })
          await readOver(get().target)
        }
      } finally {
        if (owner === navigation) set({ busy: false })
      }
    }
  }
})
