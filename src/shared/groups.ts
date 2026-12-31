import type { GroupDraftFile, GroupMessageFile } from './groupFiles'
import type { GroupMessageMark, GroupPermissionEvent, GroupPermissionMethod } from './groupPermissions'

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
  /** The Space of a hosted Group: the same on its own row and on a discovered one. */
  spaceId?: string
  /** On a discovered row, when this device joined that Space: the id of the Group. Its server refuses this device for now. */
  joinedId?: string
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
    /** Unix ms, by the writer's clock and when the server took it. Absent from private conversations and older clients. */
    created?: number
    committed?: number
    botId?: string
    mentions?: string[]
    /** One of the `clientMessageIds` asked about: the client matched this message to its own record of that send. */
    clientMessageId?: string
    files?: GroupMessageFile[]
    /** The text only stands in for the files, for an app that knows none: it is not shown. */
    fallback?: true
    mark?: GroupMessageMark
  }[]
}
/**
 * Sends of this window that may have arrived, at most `GROUP_SENT_IDS`. The Groups client alone compares them with the
 * messages it reads, on this computer. A message without a name says nothing about them.
 */
type AskSent = { clientMessageIds?: string[] }
export const GROUP_SENT_IDS = 64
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

/**
 * A message as it is read back, at any size: what this computer writes stays within `groupMessageTooLong`, but a newer
 * writer can send more, and a page is never refused for one longer message in it.
 */
export function isReadGroupMessageText(value: unknown): value is string {
  return typeof value === 'string' && /\P{White_Space}/u.test(value) && !/\p{Cs}/u.test(value)
}

/**
 * mousse-spaces#152 (docs/groups-wire-caps.md): what a Group's server takes past the old limits. `unbounded`: more mentions (and other
 * counts); `longBody`: messages over 16K.
 */
export type GroupLimits = { unbounded: boolean; longBody: boolean }
/**
 * Owner device abilities desktop's readers accept past the old caps (mousse-spaces#243, #259). Sorted to match the client's reply.
 */
export const GROUP_DEVICE_ABILITIES = ['approvals-uncapped', 'bot-text-uncapped', 'receipts-uncapped'] as const
export type GroupDeviceAbility = typeof GROUP_DEVICE_ABILITIES[number]
/**
 * Whether every enrolled device of this owner announced it reads approval cards or personal-bot text past the old caps.
 */
export type GroupUncapped = { approvals: boolean; botText: boolean }
/** Mentions one message may hold where its Group does not take more (`GroupLimits.unbounded`). */
export const GROUP_SEND_MENTIONS = 32
/**
 * Send mentions past `GROUP_SEND_MENTIONS` where the Group's live watch reports `limits.unbounded: true`.
 * `mousse-spaces` writes and merges `mousse-spaces-message-mentions-v1` (pinned `stdio.rs` / `unbounded.rs` tests);
 * desktop guards retries and downgrades in `GroupService` and `groupOutbox`.
 */
export const SEND_EXTRA_MENTIONS: boolean = true
/**
 * Mention limit for a message to a Group: `undefined` (no limit) when its live watch reports `limits.unbounded: true`
 * and this build sends them (`extra`), otherwise `GROUP_SEND_MENTIONS`. Its text is checked as before: long bodies are a later stage.
 */
export const groupMentionLimit = (limits?: GroupLimits, extra: boolean = SEND_EXTRA_MENTIONS): number | undefined =>
  extra && limits?.unbounded ? undefined : GROUP_SEND_MENTIONS
/**
 * Whether a message's mentions can be sent to its Group: checked against `groupMentionLimit`.
 */
export const groupMentionsFit = (mentions: number, limits?: GroupLimits, extra: boolean = SEND_EXTRA_MENTIONS) => {
  const limit = groupMentionLimit(limits, extra)
  return limit === undefined || mentions <= limit
}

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

/**
 * `createdAt` (Unix ms) makes a send recoverable (`groups.send.recoverable`): repeated unchanged, the client knows it
 * again even after it lost its own record. It is there from the first attempt on, or never.
 */
export type GroupSend = Channel & {
  clientMessageId: string
  /** Blank only with `files`. */
  text: string
  mentions: string[]
  createdAt?: number
  /** Kept on this computer (`groups.files.stage`), so only a message that is kept too (`groups.unsent.save`) has any. */
  files?: GroupDraftFile[]
}
/** The request the Group's client gets: its files are uploaded and named by their upload. */
export type GroupSendRequest = Omit<GroupSend, 'files'> & {
  files?: string[]
  /**
   * With words of another channel (`groups.send.guarded`): the Group takes the message only while it is at this revision,
   * the one at which everyone who would read it was checked. Else `stale_revision`, and it was not posted. Sent again after
   * another check it names the new one, and is the same message. `unsupported`: this Group can't promise that.
   */
  expectedRevision?: string
}
/** Whether a message with this text can be sent: it needs words or a file. */
export const isGroupMessageBody = (text: unknown, files: readonly unknown[] | undefined): text is string =>
  isGroupMessageText(text) || (!!files?.length && typeof text === 'string' && !/\P{White_Space}/u.test(text) && !groupMessageTooLong(text))
/** A send that is kept on this computer until it is confirmed. */
export type KeptGroupSend = GroupSend & { createdAt: number }
export type GroupReceipt = Channel & {
  clientMessageId: string
  messageId: string
  sequence: string
  /** As in a message. A receipt that an older client saved has no `committed`. */
  created?: number
  committed?: number
}
/** A message kept until it is confirmed. The names say where it was written once its Group is not listed any more. */
type UnsentMessage = {
  input: KeptGroupSend
  myMemberId: string
  groupName: string
  channelName: string
  /** The channel's newest sequence known when it was written. */
  after?: string
}
/** `owner`: whose Groups these are, as `groupsOwner` said it. Another account's window is refused (`stale_revision`). */
export type GroupSaveUnsent = UnsentMessage & { owner: string }
/** `failed`: it waits for its owner to send it again or remove it. `maybe`: it may have arrived. */
export type GroupUnsent = UnsentMessage & { order: number; state: 'queued' | 'failed'; maybe: boolean }
/**
 * `unwritten`: given up, but the disk still says it waits, so a restart would send it. The window has it kept (`mark`).
 * `unreadable`: the IDs of messages that are kept but can't be read now, of whichever account.
 */
export type GroupUnsentList = { messages: (GroupUnsent & { unwritten?: true })[]; unreadable: string[] }
/**
 * The messages of this computer that no server confirmed yet (MMS only). `save` answers once the message is on disk,
 * encrypted: `unprotected` without an OS vault, `storage_unavailable` when it could not be written.
 */
export type GroupUnsentCalls = {
  'groups.unsent.save': [GroupSaveUnsent, { order: number }]
  'groups.unsent.list': [{ owner: string }, GroupUnsentList]
  'groups.unsent.send': [{ clientMessageId: string }, GroupReceipt]
  'groups.unsent.mark': [{ clientMessageId: string; state: 'queued' | 'failed'; maybe: boolean }, { order: number }]
  'groups.unsent.remove': [{ clientMessageId: string }, Record<string, never>]
}
export type GroupUnsentMethod = keyof GroupUnsentCalls
/** Answers to a send that say nothing about the message itself: it is tried again. Any other one is a refusal. */
export const GROUP_SEND_PASSING: ReadonlySet<unknown> = new Set([
  undefined,
  'offline',
  'disconnected',
  'timeout',
  'busy',
  'rate_limited',
  'unavailable',
  'uncertain',
  'storage_unavailable',
  'pass_required',
  'pass_expired',
  'pass_invalid',
  // This Mousse is too old for the Group, which passes with its update. Or the server for this message: then it is given up in time.
  'update_required'
])
/** Refused before the message was handed on: it cannot have arrived. */
export const GROUP_SEND_NOT_TAKEN: ReadonlySet<unknown> = new Set(['busy', 'rate_limited', 'update_required'])
export const GROUP_UNSENT_METHODS = [
  'groups.unsent.save',
  'groups.unsent.list',
  'groups.unsent.send',
  'groups.unsent.mark',
  'groups.unsent.remove'
] as const satisfies readonly GroupUnsentMethod[]
export type GroupCalls = {
  // `chatUnavailable`: only hosted Groups are listed because the local chat client did not answer.
  // Plus keys can arrive after the window asked which methods the client offers.
  'groups.list': [{ cursor?: string }, { groups: GroupSummary[]; next?: string; chatUnavailable?: true; hostedInvites?: true }]
  'groups.info': [Group & { includeLook?: true }, GroupInfo]
  /** `shown`: the window opens this channel, so what is asked for it goes first (`GroupService`). The client is not told. */
  'groups.channels.info': [Channel & { shown?: true }, ChannelInfo]
  'groups.open': [Channel & AskSent & { after?: string; includeMeta?: true }, GroupPage]
  'groups.send': [GroupSendRequest, GroupReceipt]
} & GroupEditCalls &
  GroupReactionCalls &
  GroupBotCalls &
  GroupServerCalls &
  GroupTrustCalls &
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
/**
 * What this profile knows about the server a link names. `changed`: it trusts that server with another identity, and
 * never replaces it. A link alone never makes a server `known`.
 */
export type ServerTrust = 'known' | 'new' | 'changed'
/** A private server's invitation names it; a Mousse Plus one names no server. An older client has no `trust`. */
export type ChildJoinPreview =
  | { kind: 'standalone'; host: string; fingerprint: string; expires: number; trust?: ServerTrust }
  | { kind: 'managed'; expires: number }
  /** A link for another device of a member, on a private server. */
  | { kind: 'device'; host: string; fingerprint: string; expires: number; trust?: ServerTrust }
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
    Operation & { state: 'committed'; result: InviteResult | SavedChannel | TransferReceipt }
  ]
  'groups.channels.create': [ChannelEdit, SavedChannel]
  'groups.channels.update': [ChannelEdit & Channel, SavedChannel]
  'groups.history': [Channel & AskSent & { before: string; includeMeta?: true }, GroupPage]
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
/** Who reacted to a message, by emoji: each person is under one emoji at most, and an emoji without anyone is left out. */
export type GroupReactions = {
  messageId: string
  /** Grows with every change of this message's reactions, so an answer that comes late is known as the older one. */
  version: string
  reactions: { emoji: string; memberIds: string[] }[]
}
/**
 * Reactions to a channel's messages. They need a client and a server that keep them (mousse-spaces #166): without both methods advertised, or where a Group's server refuses the read, no reaction is offered.
 */
export type GroupReactionCalls = {
  /** Those of messages on screen. A message that is not named in the answer cannot be read any more. */
  'groups.reactions': [Channel & { messageIds: string[] }, Channel & { messages: GroupReactions[] }]
  /** Sets this person's one reaction, or takes it away (`null`). The same again changes nothing, from any device. */
  'groups.react': [Channel & { messageId: string; emoji: string | null }, Channel & GroupReactions]
}
export const GROUP_REACTION_METHODS = ['groups.reactions', 'groups.react'] as const satisfies readonly (keyof GroupReactionCalls)[]
/** The messages one `groups.reactions` may ask about. */
export const GROUP_REACTION_IDS = 64
/**
 * What is left of members' own bots in a Group: taking one or a waiting one out (mousse-spaces
 * #59 and #60, private server only). None can be added, and none answers.
 */
export type GroupBotCalls = {
  'groups.bots.remove': [Group & Operation & { expectedRevision: string; botId: string }, Revision]
  'groups.bots.pending': [Group, Group & { bots: { botId: string; name: string; ownerMemberId: string }[] }]
}
export const GROUP_BOT_METHODS = [
  'groups.bots.remove',
  'groups.bots.pending'
] as const satisfies readonly (keyof GroupBotCalls)[]
/** MMS profile methods for what this computer's bots noted in a Group (local windows only). */
export type GroupBotNotesCalls = {
  /**
   * What this computer's bots noted of that Group while they answered there, for the account signed in now: how many
   * notes each keeps (null: they can't be read now, and can still be deleted). Without `account` it is not known whose
   * they are, and none are listed.
   */
  'groups.bots.notes': [Group, { account?: string; bots: { mousseBotId: string; notes: number | null }[] }]
  /** Delete one bot's notes of that Group, of the `account` they were listed for: refused once another is signed in. */
  'groups.bots.notes.clear': [Group & { mousseBotId: string; account: string }, Record<string, never>]
}
export const GROUP_BOT_NOTES_METHODS = [
  'groups.bots.notes',
  'groups.bots.notes.clear'
] as const satisfies readonly (keyof GroupBotNotesCalls)[]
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
export type GroupCapability =
  | GroupMethod
  | GroupPermissionMethod
  | typeof GROUP_WATCH
  | 'groups.messages.meta'
  | 'groups.messages.sent'
  | 'groups.send.recoverable'
  | 'groups.send.guarded'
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
  /**
   * mousse-spaces#152 (docs/groups-wire-caps.md): what this Group's server takes past the old limits, on this watch, as
   * the client heard it (`groupMentionsFit`). A hint for what is shown: the client checks every send itself. Absent: the old
   * limits hold.
   */
  limits?: GroupLimits
  /** Whether every enrolled device of this owner reads approval cards or personal-bot text past the old caps on this watch. */
  uncapped?: GroupUncapped
  /** Absent when every channel asked for is covered. */
  notLive?: GroupNotLive
  channels: { channelId: string; head: string; maxRead?: string }[]
}
/** A change the window reads again: a new message (`groups.open` with `after`), read position update, or the Group's details. */
export type GroupWatchEvent =
  // `begins`: where the watch of a channel starts. Its messages up to there are not new.
  | (Channel & { reason: 'message'; head: string; mentions?: string[]; messageId?: string; begins?: true })
  | (Channel & { reason: 'read'; maxRead: string })
  // Someone's reaction changed: read again for that message, or for all on screen when changes may have been missed.
  | (Channel & { reason: 'reaction'; messageId?: string; version?: string })
  // `channelsAdded` are covered from here on, `channelsRemoved` no longer.
  | (Group & { reason: 'revision'; revision: string; channelsAdded?: string[]; channelsRemoved?: string[] })
  // Another window's channel took a place: which channels are covered now, and which are not.
  | (Group & { reason: 'coverage'; channelIds: string[]; notLive?: GroupNotLive })
  // mousse-spaces#152 (docs/groups-wire-caps.md): what this Group's server takes past the old limits changed. Absent: the old limits.
  | (Group & { reason: 'limits'; limits?: GroupLimits })
  // Owner device abilities changed on this Group's live watch. Absent: the old caps hold.
  | (Group & { reason: 'uncapped'; uncapped?: GroupUncapped })
  // The watch stopped (`access_denied` after a removal, `unavailable` when the client or its connection went away).
  | (Group & { reason: 'ended'; error: string })
  // Who can read or ask, or a request, changed for this person: what to read again.
  | GroupPermissionEvent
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
  | (Group & { action: 'link' })
  | (Group & { action: 'list'; cursor?: string; revoked?: boolean })
  | (Edit & { action: 'approve'; requestId: string })
  | (Edit & { action: 'revoke'; deviceId: string })
  | { action: 'add'; operationId: string; group: string; memberId: string; server?: string }
  // On the new device, from a link. The same call again finishes it; one that ran out asks again, with another code.
  | { action: 'add'; operationId: string; locator: string }
export type DevicesResult =
  | (Group & { locator: string; expires: number })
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
    {
      candidateId: string
      host: string
      fingerprint: string
      trust: 'verified' | 'mismatch' | Exclude<ServerTrust, 'known'>
      capabilities: ['create']
    }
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

/** What a private server itself answered, before anybody trusts it. */
export type ReviewedServer = { host: string; fingerprint: string; network: 'public' | 'private'; expires: number }
/**
 * Trusting a private server this profile doesn't know, from a setup, Join or device link. `review` contacts the server
 * and saves nothing. `trust` saves exactly the reviewed one, and only after the system's own confirmation. The same
 * operation again answers what it did.
 */
export type GroupTrustCalls = {
  'groups.server.review': [{ locator: string }, ReviewedServer & { candidateId: string }]
  'groups.server.trust': [{ operationId: string; candidateId: string; fingerprint: string }, { state: 'trusted' }]
}
export const GROUP_TRUST_METHODS = [
  'groups.server.review',
  'groups.server.trust'
] as const satisfies readonly (keyof GroupTrustCalls)[]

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
  // Bots that wait for their owner's approval, and taking one out. Optional: only when advertised.
  'groups.bots.pending'?: Method<GroupBotCalls['groups.bots.pending'][0], GroupBotCalls['groups.bots.pending'][1]>
  'groups.bots.remove'?: Method<GroupBotCalls['groups.bots.remove'][0], GroupBotCalls['groups.bots.remove'][1]>
  online(): boolean
  subscribe(invalidate: () => void): () => void
  'groups.list': Method<
    { cursor?: string },
    { groups: GroupSummary[]; next?: string; chatUnavailable?: true }
  >
  'groups.info': Method<Group & { includeLook?: true }, GroupInfo>
  'groups.channels.info': Method<Channel & { shown?: true }, ChannelInfo>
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
}

export type ServerCandidate = {
  candidateId: string
  host: string
  fingerprint: string
  trust: 'verified' | 'unverified' | 'mismatch' | Exclude<ServerTrust, 'known'>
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
  } & (
    | { kind: 'managed' }
    // `device`: the link adds this computer to somebody who is in the Group. It is approved on their other device.
    | { kind: 'standalone'; host: string; fingerprint: string; trust?: Exclude<ServerTrust, 'known'>; device?: true }
  )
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
 * only a member invitation or a private server's device link, locally. No resolution, trust changes or contact
 * until confirm. For a server that is `new`, `connect` only asks it who it is and
 * answers `trust`; nothing is saved before `decision: 'trust'`. Bind the opaque candidate to the complete reviewed destination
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
    JoinBinding &
      ({ decision: 'connect' } | { decision: 'trust'; fingerprint: string } | { decision: 'sign_in'; codeHandle?: string }),
    JoinBinding & (Prepared | AskTrust)
  >
  'groups.join': Method<GroupJoinRequest, JoinResult>
  // A matching 'retry' proves no application was sent and no earlier attempt
  // can still commit. It cannot follow 'pending'. Reject the call on uncertainty.
  // Only an explicit user retry may submit the same operation again.
  'groups.status': Method<JoinBinding, JoinResult>
  'groups.cancel': Method<{ operationId: string }, { state: 'cancelled'; operationId: string }>
}

/** This server is new here: the person has to trust it, by the fingerprint shown, before anything goes on. */
export type AskTrust = { state: 'trust'; server: ReviewedServer }
export type Prepared = { state: 'ready' } | { state: 'sign_in' } | { state: 'failed'; errorCode?: string }

/**
 * Optional, profile-local capability. The service binds reviewed candidates to
 * opaque server handles and journals operations before sending them. Only an
 * explicit retry status permits replay. The project ID stays local.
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
        | { decision: 'trust'; candidateId: string; fingerprint: string }
        | { decision: 'sign_in'; codeHandle?: string }
      ),
    (Prepared & { serverHandle?: string }) | AskTrust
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
