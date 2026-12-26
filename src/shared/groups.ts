export type ChannelSummary = {
  channelId: string
  name: string
  isGeneral: boolean
  unread: number
  /** Highest sequence read by this member on any device (when server negotiated read-sync). */
  maxRead?: string
}
export type GroupSummary = {
  groupId: string
  name: string
  revision: string
  myMemberId: string
  role: 'owner' | 'admin' | 'member'
  membersCanAddChannels: boolean
  membersCanInvite: boolean
  channels: ChannelSummary[]
  // Listed by MMS for a Group hosted by Mousse Plus. Its edits follow the hosted provider, not the chat client.
  hosted?: true
  // Read-only discovered hosted Space row from /v1/spaces/list before enrolling on this device.
  discovered?: true
  /** Why the Group cannot be read right now (a code). From the client it then has no more than its last known name. */
  unreachable?: string
  spaceId?: string
  owned?: boolean
  epoch?: number
}
export type GroupInfo = GroupSummary & {
  retentionDays: number
  members: { memberId: string; name: string; role: GroupSummary['role'] }[]
  bots: { botId: string; name: string; ownerMemberId: string; online: boolean; look?: string; inactive?: true }[]
}
export type ChannelInfo = ChannelSummary & {
  groupId: string
  revision: string
  memberIds: string[]
  botIds: string[]
  canManage: boolean
  adminsOnly: boolean
  muted: boolean
}

type Group = { groupId: string }
type Channel = Group & { channelId: string }
// Profile-local read and send surface. This subset does not enable the editor.
export type GroupPage = Channel & {
  head: string
  /** Retention removed messages up to this sequence. Absent when none were removed (or from an older client). */
  floor?: string
  /** Highest synced sequence read by this member (when server negotiated read-sync). */
  maxRead?: string
  messages: {
    messageId: string
    sequence: string
    memberId: string
    text: string
    botId?: string
    mentions?: string[]
  }[]
}
/** Reads the messages of a channel this computer kept from earlier reads (MMS only; the Group's client is not asked). */
export const GROUP_CACHED = 'groups.cached'
export type GroupCachedInput = Channel & { includeMeta?: true }
/** The kept messages, and the people and bots that wrote them. */
export type GroupCachedPage = Pick<GroupPage, 'groupId' | 'channelId' | 'head' | 'floor' | 'messages'> & {
  myMemberId: string
  members: GroupInfo['members']
  bots: GroupInfo['bots']
}
/** `null` when nothing is kept, or this run of Mousse has not yet read that the Group and channel are still open to it. */
export type GroupCachedReply = { page: GroupCachedPage | null }
/**
 * Kept messages MMS deleted, so every window drops them too: of one channel, of a Group (no `channelId`) or all (no
 * `groupId`). `before`: only the messages before this sequence, which are past the Group's retention.
 */
export type GroupForgotten = { groupId?: string; channelId?: string; before?: string }
const maxGroupMessageBytes = 16 * 1024
const groupTextEncoder = new TextEncoder()
export const groupMessageTooLong = (text: string) =>
  text.length > maxGroupMessageBytes || groupTextEncoder.encode(text).length > maxGroupMessageBytes

// Rust str::trim uses Unicode White_Space. JS trim drops U+FEFF and misses
// U+0085. Check the original scalar values without changing the signed text.
export function isGroupMessageText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /\P{White_Space}/u.test(value) &&
    !/\p{Cs}/u.test(value) &&
    !groupMessageTooLong(value)
  )
}

export type GroupSend = Channel & { clientMessageId: string; text: string; mentions: string[] }
export type GroupReceipt = Channel & {
  clientMessageId: string
  messageId: string
  sequence: string
}
export type GroupCalls = {
  // `chatUnavailable`: only hosted Groups are listed because the local chat client did not answer.
  // Plus keys can arrive after the window asked which methods the client offers.
  'groups.list': [{ cursor?: string }, { groups: GroupSummary[]; next?: string; chatUnavailable?: true; hostedInvites?: true }]
  'groups.info': [Group & { includeLook?: true }, GroupInfo]
  'groups.channels.info': [Channel, ChannelInfo]
  'groups.open': [Channel & { after?: string; includeMeta?: true }, GroupPage]
  'groups.send': [GroupSend, GroupReceipt]
} & GroupEditCalls &
  GroupBotCalls &
  GroupServerCalls &
  GroupTransferCalls
export type GroupMethod = keyof GroupCalls
export const GROUP_CHAT_METHODS = [
  'groups.list',
  'groups.info',
  'groups.channels.info',
  'groups.open',
  'groups.send'
] as const satisfies readonly GroupMethod[]

type Operation = { opId: string }
type Revision = { revision: string }
type Edit = Group & Operation & { expectedRevision: string }
type ChannelEdit = Edit & Pick<ChannelInfo, 'name' | 'memberIds' | 'botIds'>
type SavedChannel = Revision & { channelId: string }

// Single-use member invitations only. The adapter verifies the descriptor and
// supplies its public locator. Expirations are Unix milliseconds.
export type InviteRequest = Group &
  Operation &
  (
    | { action: 'invite.issue'; purpose: 'member'; expires: number }
    | { action: 'invite.revoke'; inviteId: string }
  )
/** A join request waiting for an admin. `comparison` is shown to both sides to compare. */
export type PendingRequest = { requestId: string; displayName: string; comparison: string; expires: number }
export type ChildJoinResult =
  | { operationId: string; state: 'pending'; comparison: string; expires: number }
  | { operationId: string; state: 'joined'; groupId: string; memberId: string; channelId?: string }
  | { operationId: string; state: 'failed'; errorCode: 'closed' }
  | { operationId: string; state: 'cancelled' }
  /** Status or cancel only: the server holds no request for a join whose reply was lost. Join again. */
  | { operationId: string; state: 'retry' }
  /** Status only, for a hosted join: the application's reply was lost before any receipt. Only joining again sends it. */
  | { operationId: string; state: 'replay' }
/** A private server's invitation names it; a Mousse Plus one names no server. */
export type ChildJoinPreview =
  | { kind: 'standalone'; host: string; fingerprint: string; expires: number }
  | { kind: 'managed'; expires: number }
export type ChannelEditInput = ChannelEdit
export type PermissionsInput = Edit & Pick<GroupSummary, 'membersCanAddChannels' | 'membersCanInvite'>
export type PendingDecision = Edit & { requestId: string; approve: boolean }
/**
 * The chat Group client's version 2 operations (mousse-spaces stdio IPC). Every edit carries an `opId` the
 * client journals; a lost reply is read back with `groups.commands.status`, never replayed blindly.
 */
export type GroupEditCalls = {
  'groups.invite': [InviteRequest, InviteResult]
  'groups.pending.list': [Group & { cursor?: string }, Group & { requests: PendingRequest[]; next?: string }]
  'groups.pending.decide': [PendingDecision, Revision]
  'groups.commands.status': [
    Group & Operation,
    Operation & { state: 'committed'; result: InviteResult | SavedChannel | RegisteredBot | TransferReceipt }
  ]
  'groups.channels.create': [ChannelEdit, SavedChannel]
  'groups.channels.update': [ChannelEdit & Channel, SavedChannel]
  'groups.history': [Channel & { before: string; includeMeta?: true }, GroupPage]
  'groups.permissions': [PermissionsInput, Revision]
  // Group management (mousse-spaces #62, #63). A leave or delete revokes this device once it commits.
  'groups.retention': [Edit & { retentionDays: number }, Revision]
  'groups.channels.posting': [Edit & Channel & { adminsOnly: boolean }, Revision]
  'groups.channels.mute': [Channel & Operation & { muted: boolean }, Channel & { muted: boolean }]
  'groups.leave': [Edit, Revision]
  'groups.delete': [Edit, Revision]
  'groups.join.preview': [{ locator: string }, ChildJoinPreview]
  'groups.join': [{ operationId: string; locator: string; displayName: string }, ChildJoinResult]
  'groups.join.status': [{ operationId: string }, ChildJoinResult]
  'groups.join.cancel': [{ operationId: string }, ChildJoinResult]
}
export const GROUP_EDIT_METHODS = [
  'groups.invite',
  'groups.pending.list',
  'groups.pending.decide',
  'groups.commands.status',
  'groups.channels.create',
  'groups.channels.update',
  'groups.history',
  'groups.permissions',
  'groups.join.preview',
  'groups.join',
  'groups.join.status',
  'groups.join.cancel',
  'groups.retention',
  'groups.channels.posting',
  'groups.channels.mute',
  'groups.leave',
  'groups.delete'
] as const satisfies readonly (keyof GroupEditCalls)[]
/** A bot a member registered: the owner's client made and keeps its private key; MMS sees only the ID. */
export type RegisteredBot = Revision & { botId: string }
/** A bot key prepared locally by its owner: only the 65-byte uncompressed SEC1 public key crosses IPC. */
export type PreparedBotKey = Group & { name: string; publicKey: string }
/** A person's mention of a bot this profile runs. Only people's mentions are listed, never a bot's. */
export type BotMention = {
  cursor: string
  channelId: string
  messageId: string
  memberId: string
  sequence: string
  text: string
  /** The text was shortened to fit one reply frame; read the whole message with `groups.history`. */
  truncated?: true
}
/** Where a bot's reply stands, read without sending it. */
export type BotReplyStatus =
  | { state: 'committed' | 'purged'; messageId: string; sequence: string }
  | { state: 'not_committed'; messageId: string }
/**
 * The chat Group client's bot operations (mousse-spaces #59 and #60, version 2, private server only). Bot keys stay in
 * the client: no call or reply carries one. A member registers only its own bots.
 */
export type GroupBotCalls = {
  'groups.bots.prepare': [Group & Operation & { name: string }, PreparedBotKey]
  'groups.bots.register': [
    Group & Operation & { expectedRevision: string; name: string; ownerMemberId?: string; publicKey?: string },
    RegisteredBot
  ]
  'groups.bots.approve': [Group & Operation & { expectedRevision: string; botId: string; publicKey: string }, Revision]
  'groups.bots.remove': [Group & Operation & { expectedRevision: string; botId: string }, Revision]
  'groups.bots.look': [Group & Operation & { expectedRevision: string; botId: string; look: string }, Revision]
  'groups.bots.list': [Group, Group & { bots: { botId: string; name: string }[] }]
  'groups.bots.pending': [Group, Group & { bots: { botId: string; name: string; ownerMemberId: string }[] }]
  /**
   * Mentions after `after` and never before the bot's recorded `start`; the first read records the start and lists
   * none, so earlier mentions are never invocations.
   */
  'groups.bots.mentions': [
    Group & { botId: string; after?: string },
    Group & { botId: string; start: string; head: string; mentions: BotMention[] }
  ]
  /** Kept under its `opId` before it is sent; a retry reads its status and sends again only if it never committed. */
  'groups.bots.reply': [
    Channel & Operation & { botId: string; text: string },
    { messageId: string; sequence: string }
  ]
  'groups.bots.reply.status': [Group & Operation & { botId: string }, BotReplyStatus]
}
export const GROUP_BOT_METHODS = [
  'groups.bots.prepare',
  'groups.bots.register',
  'groups.bots.approve',
  'groups.bots.remove',
  'groups.bots.look',
  'groups.bots.list',
  'groups.bots.pending',
  'groups.bots.mentions',
  'groups.bots.reply',
  'groups.bots.reply.status'
] as const satisfies readonly (keyof GroupBotCalls)[]
/** Bot runner ops kept strictly inside MMS's bot bridge; never offered to a window. */
export const GROUP_BOT_RUNNER_METHODS = [
  'groups.bots.list',
  'groups.bots.mentions',
  'groups.bots.reply',
  'groups.bots.reply.status'
] as const satisfies readonly (keyof GroupBotCalls)[]
/**
 * A Group bot this profile runs, answered by one of this computer's own Mousse bots, and the members whose mentions
 * invoke it. Anyone else's mention is read and skipped. `tools`: what the bot may use when it answers in that Group, as
 * its owner chose (`GroupBotTool` ids); absent: nothing.
 */
export type GroupBotBindingRecord = { groupId: string; botId: string; mousseBotId: string; allowed: string[]; tools?: string[] }
/**
 * Whether a Group bot this computer answers for can be reached there now. The Group's server does not report it
 * (`online` in `GroupInfo` is always false), so a bot of another person or computer has none.
 */
export type GroupBotPresence = { groupId: string; botId: string; online: boolean }
/** The web, as Mousse's own search and page tools. */
export const GROUP_TOOL_WEB = 'web'
/** The folders the owner allowed the bot, to read: never its own files folder, which holds their private chat's files. */
export const GROUP_TOOL_FOLDERS = 'folders'
/** One connected app (an MCP server, by its exact identity), to read. */
export const GROUP_TOOL_APP = 'app:'
/**
 * The bot's memory in that Group, by the account that switched it on (`local` when this computer never signed in): what
 * the bot saved in its memory, to read, and that Group's own notes. Signed in as someone else, it gives nothing.
 */
export const GROUP_TOOL_MEMORY = 'memory:'
export const isGroupMemoryChoice = (id: string): boolean => id.startsWith(GROUP_TOOL_MEMORY)
/**
 * Whether `id`, saved in a binding, is the memory choice `choice` of one account. Saved, it ends with a mark of its own for
 * each time it was switched on (`memory:<account>:<mark>`): what was read under an earlier one stays taken back.
 */
export const isMemoryChoiceOf = (id: string, choice: string | undefined): boolean => choice !== undefined && (id === choice || id.startsWith(choice + ':'))
/** `GROUP_TOOL_MEMORY` itself in `off`: every memory choice there is when this is saved, but the one in `on`. */
export type GroupBotToolsChange = { groupId: string; botId: string; mousseBotId: string; on: string[]; off: string[] }
export type GroupBotMemoryTarget = { groupId: string; botId: string; mousseBotId: string }
/** One thing its owner may let a bot use in a Group: only what the bot may already use. */
export type GroupBotTool = { id: string; kind: 'web' | 'folders' | 'app'; name: string; folders?: string[] }
/** MMS profile methods for the bindings (local windows only; nothing here reaches the chat Group client). */
export type GroupBotBindingCalls = {
  /** `memory`: the memory choice of the account signed in now (`GROUP_TOOL_MEMORY`); any other in a binding gives nothing. */
  'groups.bots.bindings.list': [Record<string, never>, { bindings: GroupBotBindingRecord[]; memory?: string; presence?: GroupBotPresence[] }]
  'groups.bots.bindings.set': [GroupBotBindingRecord, { binding: GroupBotBindingRecord }]
  'groups.bots.bindings.remove': [{ groupId: string; botId: string }, Record<string, never>]
  /** What a bot of this computer could be let use in a Group. */
  'groups.bots.bindings.tools': [{ mousseBotId: string }, { tools: GroupBotTool[] }]
  /** Switch tools on and off for a bound bot; everything else of the binding stays as it is when this is saved. */
  'groups.bots.bindings.tools.set': [GroupBotToolsChange, { binding: GroupBotBindingRecord }]
  /**
   * The memory choice of a bound bot in that Group: its id for `tools.set` (absent: whose Groups these are is not known
   * now, so it can't be switched on), and how many notes it keeps of that Group
   * (null: they can't be read now; they can still be deleted, and memory switched off). `unprotected`: this computer has
   * no OS vault now, so no notes are kept or read.
   */
  'groups.bots.bindings.memory': [GroupBotMemoryTarget, { id?: string; notes: number | null; unprotected?: true }]
  /** Delete the notes it keeps of that Group, of the account `id` was answered for: refused once another is signed in. */
  'groups.bots.bindings.memory.clear': [GroupBotMemoryTarget & { id: string }, Record<string, never>]
  /** Remove one of your own bots (one this profile runs), then forget its binding. Moderators use `groups.bots.remove`. */
  'groups.bots.own.remove': [Group & Operation & { expectedRevision: string; botId: string }, Revision]
}
export const GROUP_BOT_BINDING_METHODS = [
  'groups.bots.bindings.list',
  'groups.bots.bindings.set',
  'groups.bots.bindings.remove',
  'groups.bots.bindings.tools',
  'groups.bots.bindings.tools.set',
  'groups.bots.bindings.memory',
  'groups.bots.bindings.memory.clear',
  'groups.bots.own.remove'
] as const satisfies readonly (keyof GroupBotBindingCalls)[]
/**
 * Live updates for one open Group (mousse-spaces `groups.watch`, hello version 2). MMS
 * keeps the client's watch and sends its changes only to the local windows that asked for them.
 */
export type TransferReceipt = Revision & { successorMemberId: string }
export type TransferOfferInput = Edit & { successorMemberId: string }
export type TransferOfferResult =
  | (Group &
      Operation & {
        transferId: string
        successorMemberId: string
        expectedRevision: string
        expires: number
        state: 'offered' | 'expired'
      })
  | (Group &
      Operation & {
        transferId: string
        successorMemberId: string
        expectedRevision: string
        state: 'committed'
        revision: string
      })
export type PendingTransferOffer =
  | {
      transferId: string
      fromMemberId: string
      expectedRevision: string
      expires: number
      state: 'pending'
    }
  | {
      transferId: string
      fromMemberId: string
      expectedRevision: string
      expires: number
      state: 'accepted'
      acceptanceExpires: number
    }
export type TransferAcceptInput = Edit & { transferId: string }
export type TransferAcceptResult = Group &
  Operation & {
    transferId: string
    expectedRevision: string
    expires: number
    state: 'accepted' | 'expired'
  }
export type TransferStatusInput = Group & Operation
export type GroupTransferCalls = {
  'groups.transfer.offer': [TransferOfferInput, TransferOfferResult]
  'groups.transfer.pending': [Group, Group & { offers: PendingTransferOffer[] }]
  'groups.transfer.accept': [TransferAcceptInput, TransferAcceptResult]
  'groups.transfer.status': [TransferStatusInput, TransferOfferResult]
}
export const GROUP_TRANSFER_METHODS = [
  'groups.transfer.offer',
  'groups.transfer.pending',
  'groups.transfer.accept',
  'groups.transfer.status'
] as const satisfies readonly (keyof GroupTransferCalls)[]

export const GROUP_WATCH = 'groups.watch'
export const GROUP_SEND_MENTIONS = 'groups.send.mentions'
export type GroupCapability =
  | GroupMethod
  | typeof GROUP_WATCH
  | 'groups.messages.meta'
  | typeof GROUP_SEND_MENTIONS
/** `shown`: the first channel is on screen. A server that can't watch them all then watches that one before others. */
export type GroupWatchInput = Group & { channelIds: string[]; shown?: true }
/** Channels without live updates, as the Group's server takes only 8 in a watch until it is updated. */
export type GroupNotLive = { channelIds: string[]; reason: 'server_update' }
/**
 * The channels the watch covers, each with the head it was watched from: every later message is pushed. A window reads
 * up to these heads after the reply, and the Group's details when `revision` is not the one it shows. An older client
 * gives no revision and covers at most 8 channels.
 */
export type GroupWatchReply = Group & {
  revision?: string
  /** Absent when every channel asked for is covered. */
  notLive?: GroupNotLive
  channels: { channelId: string; head: string; maxRead?: string }[]
}
/** A change the window reads again: a new message (`groups.open` with `after`), read position update, or the Group's details. */
export type GroupWatchEvent =
  // `begins`: where the watch of a channel starts. Its messages up to there are not new.
  | (Channel & { reason: 'message'; head: string; mentions?: string[]; messageId?: string; begins?: true })
  | (Channel & { reason: 'read'; maxRead: string })
  // `channelsAdded` are covered from here on, `channelsRemoved` no longer.
  | (Group & { reason: 'revision'; revision: string; channelsAdded?: string[]; channelsRemoved?: string[] })
  // Another window's channel took a place: which channels are covered now, and which are not.
  | (Group & { reason: 'coverage'; channelIds: string[]; notLive?: GroupNotLive })
  // The watch stopped (`access_denied` after a removal, `unavailable` when the client or its connection went away).
  | (Group & { reason: 'ended'; error: string })
/** What the profile's chat Group client advertised: only these may be offered in the UI. */
export type GroupCapabilities = { capabilities: GroupCapability[] }

/** One of this member's devices in a Group (private server or hosted). */
export type GroupDevice = { deviceId: string; current: boolean; revoked: boolean; addedAt?: number }
/** A device of this member asking to be added, shown with its comparison code. */
export type DeviceRequest = { requestId: string; comparison: string; expires: number }
export type DeviceList = Group & {
  /** Private server key fingerprint. Pass it unchanged to the new device. */
  server?: string
  group: string
  memberId: string
  devices: GroupDevice[]
  requests: DeviceRequest[]
  next?: string
}
export type DevicesInput =
  | (Group & { action: 'list'; cursor?: string; revoked?: boolean })
  | (Edit & { action: 'approve'; requestId: string })
  | (Edit & { action: 'revoke'; deviceId: string })
  | { action: 'add'; operationId: string; group: string; memberId: string; server?: string }
export type DevicesResult =
  | DeviceList
  | (Revision & { deviceId: string })
  | Revision
  | { operationId: string; state: 'pending'; requestId: string; comparison: string; expires: number }
  | { operationId: string; state: 'added'; groupId: string }
/**
 * Creating a Group on the profile's own private server (D4): pair as creator with a setup link and code, then
 * create there. `groups.protect` holds the link and code inside the client and returns a one-use handle, so the
 * code is sent once and never echoed. `groups.status` only looks a create up; only `groups.create` sends it.
 */
export type GroupServerCalls = {
  'groups.protect': [{ value: string }, { codeHandle: string }]
  'groups.connect': [
    { intent: 'create'; locator: 'server_link'; codeHandle: string },
    { candidateId: string; host: string; fingerprint: string; trust: 'verified' | 'mismatch'; capabilities: ['create'] }
  ]
  'groups.confirm': [
    { operationId: string; decision: 'connect'; candidateId: string },
    { state: 'ready'; serverHandle: string } | { state: 'failed'; errorCode: string }
  ]
  'groups.create': [GroupCreateRequest & { target: { serverHandle: string } }, CreationResult]
  'groups.status': [{ operationId: string }, CreationResult]
  'groups.devices': [DevicesInput, DevicesResult]
}
export const GROUP_SERVER_METHODS = [
  'groups.protect',
  'groups.connect',
  'groups.confirm',
  'groups.create',
  'groups.status',
  'groups.devices'
] as const satisfies readonly (keyof GroupServerCalls)[]

export type MemberInvite = Group & {
  inviteId: string
  purpose: 'member'
  locator: string
  expires: number
}
export type InviteResult = MemberInvite | Revision
type Method<Input, Output> = (input: Input) => Promise<Output>

/**
 * One negotiated session for the active profile. The transport owns operation
 * reconciliation (including lost replies) and signals invalidation on reconnect,
 * access changes and loss of connectivity. No fallback to local chat methods.
 */
export interface GroupsAdapter {
  creation?: GroupCreationAdapter
  join?: GroupJoinAdapter
  'groups.invite'?: Method<InviteRequest, InviteResult>
  // Join requests waiting for an owner or admin. Optional: only a client that advertises them.
  'groups.pending.list'?: Method<GroupEditCalls['groups.pending.list'][0], GroupEditCalls['groups.pending.list'][1]>
  'groups.pending.decide'?: Method<PendingDecision, Revision>
  // Reads a journaled edit's receipt by its opId, so a lost reply is never resent under a new ID.
  'groups.commands.status'?: Method<
    GroupEditCalls['groups.commands.status'][0],
    GroupEditCalls['groups.commands.status'][1]
  >
  // Cross-member bot prepare, register, approve, pending and remove. Optional: only when advertised.
  'groups.bots.prepare'?: Method<GroupBotCalls['groups.bots.prepare'][0], GroupBotCalls['groups.bots.prepare'][1]>
  'groups.bots.register'?: Method<GroupBotCalls['groups.bots.register'][0], GroupBotCalls['groups.bots.register'][1]>
  'groups.bots.approve'?: Method<GroupBotCalls['groups.bots.approve'][0], GroupBotCalls['groups.bots.approve'][1]>
  'groups.bots.pending'?: Method<GroupBotCalls['groups.bots.pending'][0], GroupBotCalls['groups.bots.pending'][1]>
  'groups.bots.remove'?: Method<GroupBotCalls['groups.bots.remove'][0], GroupBotCalls['groups.bots.remove'][1]>
  'groups.bots.look'?: Method<GroupBotCalls['groups.bots.look'][0], GroupBotCalls['groups.bots.look'][1]>
  online(): boolean
  subscribe(invalidate: () => void): () => void
  'groups.list': Method<
    { cursor?: string },
    { groups: GroupSummary[]; next?: string; chatUnavailable?: true }
  >
  'groups.info': Method<Group & { includeLook?: true }, GroupInfo>
  'groups.channels.info': Method<Channel, ChannelInfo>
  'groups.channels.create': Method<ChannelEdit, SavedChannel>
  'groups.channels.update': Method<ChannelEdit & Channel, SavedChannel>
  'groups.moderate': Method<Edit & { action: 'member.remove'; memberId: string }, Revision>
  'groups.bots': Method<Edit & { action: 'bot.remove'; botId: string }, Revision>
  'groups.rename': Method<Edit & { name: string }, Revision>
  'groups.policy.set': Method<Edit & { retentionDays: number }, Revision>
  'groups.permissions': Method<
    Edit & Pick<GroupSummary, 'membersCanAddChannels' | 'membersCanInvite'>,
    Revision
  >
  'groups.channels.posting': Method<Edit & Channel & { adminsOnly: boolean }, Revision>
  'groups.channels.mute': Method<Channel & Operation & { muted: boolean }, { muted: boolean }>
  // Optional: only a client that advertises them. Both revoke this device once they commit.
  'groups.leave'?: Method<Edit, Revision>
  'groups.delete'?: Method<Edit, Revision>
}

export type GroupDestination = 'hosted' | { serverHandle: string }
export type GroupCreateRequest = {
  opId: string
  target: GroupDestination
  name: string
  displayName: string
  projectId?: string
  agentIds?: string[]
}

export type ServerCandidate = {
  candidateId: string
  host: string
  fingerprint: string
  trust: 'verified' | 'unverified' | 'mismatch'
  capabilities: string[]
}

export type CreationResult =
  | { state: 'created'; groupId: string; channelId?: string }
  | { state: 'pending' | 'retry' }
  | { state: 'failed'; errorCode?: string }

type CreationOperation = { operationId: string }

export type JoinPreview = Readonly<
  {
    candidateId: string
    expires: number
  } & ({ kind: 'managed' } | { kind: 'standalone'; host: string; fingerprint: string })
>

export type GroupJoinRequest = Readonly<Operation & { candidateId: string; displayName: string }>
type JoinBinding = { operationId: string; candidateId: string }
export type JoinResult = JoinBinding &
  (
    | { state: 'joined' | 'existing'; groupId: string; memberId: string; channelId?: string }
    | { state: 'pending'; comparison: string; expires: number }
    | { state: 'retry' | 'cancelled' }
    | { state: 'failed'; errorCode: string }
  )

/**
 * Optional applicant capability. Connect consumes a protected input and parses
 * only a member invitation, locally. No resolution, trust changes or contact
 * until confirm. Bind the opaque candidate to the complete reviewed destination
 * and Group. Never redirect. Sign-in is only for the configured managed route.
 * The adapter owns key proofs, receipt verification and the operation journal.
 * Status and cancellation are scoped to that same applicant and candidate.
 */
export interface GroupJoinAdapter {
  // Rotate and reconnect when the account, trust or authenticated session changes.
  readonly recoveryScope: string
  protectInput(value: string): string
  'groups.connect': Method<
    { intent: 'join'; locator: 'invitation'; operationId: string; codeHandle: string },
    JoinPreview
  >
  'groups.confirm': Method<
    JoinBinding & ({ decision: 'connect' } | { decision: 'sign_in'; codeHandle?: string }),
    JoinBinding & Prepared
  >
  'groups.join': Method<GroupJoinRequest, JoinResult>
  // A matching 'retry' proves no application was sent and no earlier attempt
  // can still commit. It cannot follow 'pending'. Reject the call on uncertainty.
  // Only an explicit user retry may submit the same operation again.
  'groups.status': Method<JoinBinding, JoinResult>
  'groups.cancel': Method<{ operationId: string }, { state: 'cancelled'; operationId: string }>
}

export type Prepared = { state: 'ready' } | { state: 'sign_in' } | { state: 'failed'; errorCode?: string }

/**
 * Optional, profile-local capability. The service binds reviewed candidates to
 * opaque server handles and journals operations before sending them. Only an
 * explicit retry status permits replay. Project and agent IDs stay local.
 * Selected agents are suggestions until separate consent after creation.
 */
export type GroupUsage = { used: number; limit: number }
export type CancelCreation = { state: 'cancelled' | 'cancelling' | 'active' }
export interface GroupCreationAdapter {
  usage?(): Promise<GroupUsage | undefined>
  // Opaque, non-secret identity. Rotate and reconnect on account or trust changes.
  recoveryScope: string
  displayName: string
  /** The profile's chat Group client can pair with its own server and create there (D4). */
  servers?: boolean
  /** False while creating a hosted Group needs a sign-in first. */
  signedIn?: boolean
  /** The service can add the chosen agents to the new Group after a separate yes (`add_agents`). Not offered otherwise. */
  addsAgents?: boolean
  // Consume private input once. Only the resulting one-use handle enters a request.
  protectInput(value: string): string
  'groups.prepare': Method<{ draftId: string; target: 'hosted' }, Prepared>
  'groups.connect': Method<
    { intent: 'create'; locator: 'server_link'; codeHandle: string },
    ServerCandidate
  >
  'groups.confirm': Method<
    CreationOperation &
      (
        | { decision: 'connect'; candidateId: string }
        | { decision: 'sign_in'; codeHandle?: string }
        | { decision: 'add_agents' }
      ),
    Prepared & { serverHandle?: string }
  >
  'groups.cancel': Method<CreationOperation, CancelCreation>
  'groups.create': Method<GroupCreateRequest, CreationResult>
  'groups.status': Method<CreationOperation, CreationResult>
}

/** Whether this profile can create Groups hosted by Mousse Plus (the helper serves `plus.spaces`). */
export type HostedGroupsState = {
  usage?: GroupUsage
  available: boolean
  linked: boolean
  /**
   * Whose Groups this computer holds: a short hash of the account, or `local` for none. The same while the helper is
   * away. Null while an account's Groups are being cleared, or when it can't be told. Missing from an older service.
   */
  groupsOwner?: string | null
  recoveryScope: string
  displayName: string
}
/** Result of reconciling read-only hosted Group discovery from Plus. */
export type HostedSyncResult = { synced: boolean; active: number; pruned: number; stale?: boolean }
/** Profile methods behind the hosted creation adapter. Keys and request IDs stay in the profile process. */
export type HostedGroupCalls = {
  'groups.hosted.state': [{ usage?: boolean }, HostedGroupsState]
  'groups.hosted.prepare': [{ draftId: string; target: 'hosted' }, Prepared]
  'groups.hosted.create': [GroupCreateRequest, CreationResult]
  'groups.hosted.status': [{ operationId: string }, CreationResult]
  'groups.hosted.cancel': [{ operationId: string }, CancelCreation]
  'groups.hosted.sync': [Record<string, never>, HostedSyncResult]
}
export type HostedGroupMethod = keyof HostedGroupCalls
export const HOSTED_GROUP_METHODS = [
  'groups.hosted.state',
  'groups.hosted.prepare',
  'groups.hosted.create',
  'groups.hosted.status',
  'groups.hosted.cancel',
  'groups.hosted.sync'
] as const satisfies readonly HostedGroupMethod[]
