/**
 * What a window shows and asks for of "who can ask, who can read" in Groups
 * (docs/plans/groups-permissions-architecture.md). Types and method names only.
 *
 * The profile service decides. A window draws what it is told, and never works out a right, a reader or a state itself:
 * what it isn't told, it doesn't know, and a method that isn't advertised is not offered. Every change carries an
 * `opId`, and the version it was made for: sent again after a lost answer it is the same change, and an old version is
 * refused (`stale_revision`). Browser-safe.
 */
import type { GroupMessageFile } from './groupFiles'
import type { GroupReceipt } from './groups'
import type { GroupDraftCalls } from './groupPrivateDrafts'

type Group = { groupId: string }
type Channel = Group & { channelId: string }
type Change = { opId: string; expectedVersion: number }

// ——— Who can read ———

/** Why somebody is among the readers. The first that holds is given, in this order. */
export type ReaderReason = 'you' | 'started' | 'chosen' | 'member' | 'bot_owner' | 'runs_computer' | 'group_owner'
export type GroupReader = {
  memberId: string
  name: string
  why: ReaderReason
  /** For `bot_owner` and `runs_computer`: which bot brings them in. */
  botId?: string
}
export type GroupAudience = {
  /** Changes with every reader. A send, a preview and a card name the one they were made for. */
  version: number
  /** Everybody in the Group; `readers` may then be left out of what is shown. */
  everyone: boolean
  readers: GroupReader[]
  bots: { botId: string; name: string }[]
  /** Somebody added later reads what is here now too (channels). In a private conversation they read only from then on. */
  laterReadEarlier: boolean
  /** The readers could not be confirmed as current. Nothing restricted is read or sent until they are. */
  unconfirmed?: true
}

// ——— Private conversations ———

/** As in a message. With `botId` it is that bot, and never its owner. */
export type GroupReplier = { memberId: string; botId?: string }
/** One this device can open. Nothing at all is said of any other, not even that there is one. */
export type PrivateConversation = Channel & {
  conversationId: string
  /** The message it hangs under. Absent when it was started from the message box. */
  under?: string
  startedBy: string
  audience: GroupAudience
  /**
   * Its own numbering and counts. `count`: exactly the messages in it that this person can read now. The channel's message
   * it hangs under is not one of them.
   */
  head: string
  count: number
  unread: number
  /**
   * Who wrote those messages, each person and bot once, in the order of their first one.
   * Absent: not known, and then nothing is said of the replies at all.
   */
  repliers?: GroupReplier[]
  /** The last words, for the row that opens it. */
  last?: { memberId: string; botId?: string; text: string; at?: string }
  /** From when on this person reads it: added later, or a new Group owner. */
  readsFrom?: { reason: 'added' | 'new_owner'; at: string }
}
/** A private message. It has numbers of its own, one after the other, and never changes. */
export type PrivateMessage = {
  messageId: string
  sequence: string
  memberId: string
  text: string
  botId?: string
  mentions?: string[]
  clientMessageId?: string
  files?: GroupMessageFile[]
  /** The text only stands in for the files, for an app that knows none: it is not shown. */
  fallback?: true
  mark?: GroupMessageMark
}
export type PrivatePage = Channel & {
  head: string
  /** Messages up to this one are no longer kept, or not this person's to read. */
  floor?: string
  /** Highest sequence read by this member, on any device. */
  maxRead?: string
  messages: PrivateMessage[]
}
/** Whom a new private conversation is for. The asker is always in it. */
export type PrivateWith = { memberIds: string[]; botIds: string[] }
export type PrivatePlace = Group & { conversationId: string }
export type PrivateSend = {
  clientMessageId: string
  text: string
  mentions: string[]
  /** The readers shown when this was written. Others now: `readers_changed`, and nothing was sent. */
  audienceVersion: number
}

// ——— Where a request stands ———

/** The fixed lines of section 9. A window has the words; a bot can write neither. */
export type RequestNotice =
  | 'refused'
  | 'other_reader_not_allowed'
  | 'answered_privately'
  | 'confirm_passing_on'
  | 'confirm_action'
  | 'waiting_for_owner'
  | 'no_answer'
  | 'cannot_check'
  | 'bot_away'
  | 'too_many'
  | 'steered_without_right'
  | 'may_have_run'
/** Exactly what is about to be done or passed on, as fixed fields. Never a bot's description of it. */
export type ExactInput = { label: string; value: string }[]
/** Only to those who can read the answer: a request nobody was told about looks like any unanswered message. */
export type GroupRequest = Channel & {
  requestId: string
  version: number
  /** The message that asked, and the private conversation it is in, if any. */
  messageId: string
  conversationId?: string
  botId: string
  askerId: string
  state: 'waiting' | 'working' | 'done' | 'cancelled' | 'notice'
  notice?: RequestNotice
  /** `answered_privately`: where. */
  opens?: string
  /** Whom to ask or wait for: the bot's owner. Absent for a Group bot. */
  owner?: string
  /** `confirm_*`: the exact step, who receives it, and until when. The answer names `digest`. */
  confirm?: {
    digest: string
    ability: string
    input: ExactInput
    receivers: GroupReader[]
    toBotId?: string
    expires: number
    /** Yours to decide, as the asker or as the owner of what it acts on. */
    as: 'asker' | 'resource_owner'
  }
  can: ('cancel' | 'ask_privately' | 'confirm' | 'do_this_myself' | 'open_place')[]
}

// ——— Roles and rights ———

export type GroupRole = { roleId: string; name: string; memberIds: string[] }
export type GroupRoles = Group & { version: number; roles: GroupRole[]; canEdit: boolean }

/** Who may use one ability. No one listed means only the owner (or, for a Group bot, nobody yet). */
export type RightHolder = { kind: 'everyone' } | { kind: 'role'; roleId: string } | { kind: 'person'; memberId: string }
/** Owner-local resource identity includes the isolated installation. A saved
 * selection remains visible when its tool becomes unavailable. */
export type AbilityResource = {
  id: string
  name: string
  on: boolean
  /** Owner only. The digest binds the live configuration and both tool schemas. */
  tool?: { name: string; account?: string; digest: string; changed?: true }
}
export type AbilityRight = {
  abilityId: string
  /** What it is called and what comes out, from Mousse's own catalogue. */
  name: string
  about: string
  kind: 'answer' | 'read' | 'act'
  version: number
  to: RightHolder[]
  /** What it covers, such as calendars or folders: those chosen, of those there are. */
  scope?: AbilityResource[]
  /** Fixed labels from Mousse's catalogue, never supplied by a tool. */
  fields?: { input: string[]; output: string[] }
  /** For `act`: it may run without a yes when only the asker's own words shaped it. */
  alone?: boolean
  /** Its tool changed: nobody can use it until its owner looked at it. */
  paused?: 'changed'
}
/** Something the owner is asked once, about somebody who would come in through a role or an office. */
export type RightAgreement = {
  agreementId: string
  kind: 'joined_role' | 'new_group_owner'
  memberId: string
  roleId?: string
  abilityIds: string[]
}
export type BotRights = Group & {
  botId: string
  version: number
  personal: boolean
  /** False: nothing was granted yet. That is the same as granted to nobody: no other list ever stands in for it. */
  set?: boolean
  /** The words the Group sees: what it can help with. */
  about: string
  /** The skills it brings along, of those its owner has. */
  skills: { id: string; name: string; on: boolean }[]
  abilities: AbilityRight[]
  /** Sharing an answer from private notes requires approval. A directly named owner alone with the bot can get a direct reply. */
  privateAnswers?: RightHolder[]
  /** Who reads every restricted answer because of their office. */
  groupOwner: string
  /** Waiting for this owner's yes or no. */
  agreements: RightAgreement[]
  canEdit: boolean
}
export type BotRightsChange = Group & {
  /** Personal edits use the exact roles.list revision shown for consent. */
  rolesVersion?: number
  botId: string
  about: string
  skills: string[]
  abilities: {
    abilityId: string
    version: number
    to: RightHolder[]
    scope?: string[]
    /**
     * Owner-local yes for each calendar in `scope`. One in `scope` without a digest is kept as it was and not allowed
     * anew: it must have been chosen before, and stays off while its tool is gone or changed. Nothing else waits for it.
     */
    tools?: { id: string; digest: string }[]
    alone?: boolean
  }[]
  privateAnswers?: RightHolder[]
}
/** One of this person's own bots, and whether it can join. */
export type JoinableBot = {
  mousseBotId: string
  name: string
  /** As in `groups.info`. */
  look?: string
  about: string
  joined: boolean
  /** Present only when this bot's current model cannot answer in Groups (advisory; excluded from the consent snapshot). */
  answers?: false
  answersReason?: 'local_only' | 'unavailable'
}
/**
 * What became of adding one of this person's own bots from their phone (docs/plans/groups-phone-admission.md). `refused`:
 * nothing was added and nothing will be, which is kept for good. `unknown`: that can't be said now.
 */
export type PhoneBotState =
  | { state: 'confirm_on_computer' | 'adding' | 'unknown' }
  | { state: 'added'; botId: string }
  | { state: 'refused'; code: 'not_confirmed' | 'stale_revision' | 'id_conflict' | 'expired' | 'not_available' | 'cannot_check' }
/** One request from this person's phone, to be looked at in a window of this computer. */
export type PhoneBotReview = Group & {
  /** New each time it is handed to the windows. After a lost watch or lost access the one before is gone, and answers nothing. */
  reviewId: string
  /** The phone, as this computer knows it. Never a name the request brought along. */
  phone: string
  /** Of the bot, for the list of what waits. */
  botName: string
  /** Ten minutes after the first request. After it only the service can say what became of it. */
  expires: number
  /** Covers the phone, `input` and `skills`, exactly as they are here. The yes names it. */
  digest: string
  /** What was chosen on the phone, unchanged. */
  input: Omit<GroupPermissionCalls['groups.personal.add'][0], 'opId'>
  /** Those of `input.skills`, as this computer has them and the bot would get them. */
  skills: { id: string; name: string; version: string; text: string }[]
  now: PhoneBotState
}

/** One approved installation in this owner's isolated Group profile. */
export type GroupCalendarProvider = {
  toolId: string
  name: string
  state: 'ready' | 'needs_sign_in' | 'unreachable' | 'no_calendar'
  account?: string
}

// ——— The approval card. For the bot's owner alone ———

export type ApprovalCard = Channel & {
  approvalId: string
  conversationId?: string
  botId: string
  /** For the list of what waits, which is shown without the Group being open. */
  botName?: string
  /** The question, its asker and its place. */
  messageId: string
  askerId: string
  askerName: string
  question: string
  state: 'open' | 'nothing' | 'void' | 'sending' | 'sent' | 'rejected' | 'today' | 'ended'
  /** `nothing`: there is no proposal to offer, and closing it is all there is to do. */
  nothing?: 'not_found' | 'failed' | 'too_long' | 'others_source'
  /** The whole text and every file, exactly as they go out. Over the limit it is not offered at all. */
  text: string
  files: { name: string; bytes: number; hiddenDetails?: true; preview?: string }[]
  audience: GroupAudience
  /** Covers the question, text, files, place, readers and versions. A decision names it. */
  digest: string
  /** What changed since the card before it, which was void. */
  changed?: ('readers' | 'question' | 'text' | 'rights' | 'source')[]
  expires: number
  /** `sent` and `today`: the message it became, under which it can be ended. */
  sentAs?: string
  /** `today`: until when it may be repeated. Fixed when it was allowed. */
  until?: number
  /** Whether the bot may repeat it: only when the asker may ask for private answers. */
  canToday: boolean
}
/** Waiting for this person as a bot's owner, outside any card: somebody would come in through a role or an office. */
export type PendingAgreement = Group & RightAgreement & { botId: string; expectedVersion: number }
export type ApprovalDecision = 'once' | 'today' | 'reject'

/** What a restricted read, action or refusal leaves behind. It has no content. */
export type GroupReceiptLine = {
  id: string
  at: number
  askerId: string
  botIds: string[]
  ability: string
  result: 'read' | 'done' | 'refused' | 'unknown' | 'sent_with_ok'
}

export type GroupPermissionCalls = GroupDraftCalls & {
  /** What works in this Group now, for this person. Anything missing or not proven is absent, and is then not offered. */
  'groups.features': [Group, {
    methods: GroupPermissionMethod[]
    /**
     * Whether this Group has private conversations, also while they can't be used now: with the watch lost, `methods` leaves
     * them out and this stays true. False: it never had them, or they were stopped. Absent: not known.
     */
    private?: boolean
  }]

  /**
   * Of a channel, or of a private conversation in it. `proposed`: who would read this channel (or, with `new`, a new
   * one) with these people and bots in it, so a dialog can say so before anything is saved.
   */
  'groups.audience': [Channel & { conversationId?: string; proposed?: PrivateWith & { new?: true } }, GroupAudience]

  /** Who would read a private conversation with these, before a word of it is written. */
  'groups.private.preview': [Channel & PrivateWith & { under?: string }, GroupAudience]
  /** Without `channelId`: those of every channel of the Group, for unread counts of what is not open. */
  'groups.private.list': [Group & { channelId?: string }, { conversations: PrivateConversation[] }]
  'groups.private.start': [Channel & PrivateWith & PrivateSend & { under?: string }, { conversation: PrivateConversation; receipt: GroupReceipt }]
  'groups.private.open': [PrivatePlace & { after?: string }, PrivatePage]
  'groups.private.history': [PrivatePlace & { before: string }, PrivatePage]
  'groups.private.send': [PrivatePlace & PrivateSend, GroupReceipt]
  'groups.private.people': [PrivatePlace & PrivateWith & { opId: string; audienceVersion: number }, GroupAudience]

  /** Of the messages in one channel or private conversation, those whose answer this person can read. */
  'groups.requests.list': [Channel & { conversationId?: string }, { requests: GroupRequest[] }]
  'groups.requests.cancel': [Group & { requestId: string; opId: string }, Record<string, never>]
  'groups.requests.confirm': [Group & { requestId: string; opId: string; digest: string; yes: boolean }, Record<string, never>]
  /** A new request in this person's own name, for the exact action shown. */
  'groups.requests.mine': [Group & { requestId: string; opId: string }, Record<string, never>]

  'groups.roles.list': [Group, GroupRoles]
  /** Without `roleId` a new one. */
  'groups.roles.save': [Group & Change & { roleId?: string; name: string; memberIds: string[] }, GroupRoles]
  'groups.roles.remove': [Group & Change & { roleId: string }, GroupRoles]

  'groups.rights.read': [Group & { botId: string }, BotRights]
  'groups.rights.save': [BotRightsChange & Change, BotRights]
  'groups.rights.agree': [Group & Change & { botId: string; agreementId: string; yes: boolean }, BotRights]

  'groups.personal.list': [Group, { snapshotId: string; rolesVersion: number; bots: JoinableBot[]; /** Their bots here that live on another of their computers. */ joinedElsewhere?: string[]; template: Omit<BotRights, 'botId' | 'version'> }]
  'groups.tools.list': [Group, { providers: GroupCalendarProvider[] }]
  'groups.tools.signIn': [Group & { toolId: string; attemptId: string }, GroupCalendarProvider]
  'groups.tools.cancel': [Group & { attemptId: string }, Record<string, never>]
  'groups.tools.remove': [Group & { toolId: string; opId: string }, Record<string, never>]
  'groups.personal.add': [Channel & Omit<BotRightsChange, 'botId' | 'rolesVersion'> & { mousseBotId: string; snapshotId: string; opId: string }, { botId: string; placed?: boolean; placement?: 'pending' | 'refused' }]

  /** For the windows of this computer alone, never routed: what waits here, of every Group, and what can't be told yet. */
  'groups.phone.review.list': [Record<string, never>, { requests: PhoneBotReview[] }]
  /** The yes to exactly what `digest` covers. The service adds its own copy of it, and only while this `reviewId` holds. */
  'groups.phone.review.confirm': [Group & { reviewId: string; digest: string }, PhoneBotState]
  /** A no, or a system check that was not passed. `refused` only once it is kept for good; an add that was first wins. */
  'groups.phone.review.end': [Group & { reviewId: string }, PhoneBotState]

  'groups.approvals.list': [Record<string, never>, { cards: ApprovalCard[]; agreements: PendingAgreement[] }]
  'groups.approvals.decide': [{ approvalId: string; opId: string; digest: string; decision: ApprovalDecision }, ApprovalCard]
  /** Other words or fewer readers: the card before it is void, and this one has a digest of its own. */
  'groups.approvals.revise': [{ approvalId: string; opId: string; digest: string; text?: string; memberIds?: string[]; withoutOthersSource?: true }, ApprovalCard]
  'groups.approvals.end': [{ approvalId: string; opId: string }, ApprovalCard]

  'groups.receipts.list': [Group & { botId: string; cursor?: string }, { receipts: GroupReceiptLine[]; next?: string }]
}
export type GroupPermissionMethod = keyof GroupPermissionCalls
export const GROUP_PERMISSION_METHODS = [
  'groups.features',
  'groups.audience',
  'groups.private.preview', 'groups.private.list', 'groups.private.start', 'groups.private.open',
  'groups.private.history', 'groups.private.send', 'groups.private.people',
  'groups.private.drafts.list', 'groups.private.drafts.save',
  'groups.requests.list', 'groups.requests.cancel', 'groups.requests.confirm', 'groups.requests.mine',
  'groups.roles.list', 'groups.roles.save', 'groups.roles.remove',
  'groups.rights.read', 'groups.rights.save', 'groups.rights.agree',
  'groups.personal.list', 'groups.personal.add',
  'groups.phone.review.list', 'groups.phone.review.confirm', 'groups.phone.review.end',
  'groups.tools.list', 'groups.tools.signIn', 'groups.tools.cancel', 'groups.tools.remove',
  'groups.approvals.list', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end',
  'groups.receipts.list'
] as const satisfies readonly GroupPermissionMethod[]

/** Only a direct action in the local app may authorize these changes. */
export const GROUP_CONSENT_METHODS: ReadonlySet<string> = new Set([
  'groups.server.trust', 'groups.setup.approve',
  'groups.roles.save', 'groups.roles.remove', 'groups.rights.save', 'groups.rights.agree',
  'groups.personal.add', 'groups.phone.review.confirm', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end',
  'groups.requests.confirm', 'groups.requests.mine',
  'groups.tools.signIn', 'groups.tools.remove', 'groups.channelTools.save', 'groups.handoffs.answer'
] satisfies (GroupPermissionMethod | 'groups.server.trust' | 'groups.setup.approve' | 'groups.channelTools.save' | 'groups.handoffs.answer')[])

/**
 * Whether one of these changes needs the system's own check (Touch ID, Windows Hello) beside the press in Mousse. A plain
 * no, or an end, gives nobody anything. Whatever is not exactly that needs it.
 */
export function needsSystemConsent(method: string, params: unknown): boolean {
  const { decision, yes, removing, allow } = (params ?? {}) as { decision?: unknown; yes?: unknown; removing?: unknown; allow?: unknown }
  if (method === 'groups.approvals.end') return false
  // The service refuses one that says so and would still give a tool.
  if (method === 'groups.channelTools.save') return removing !== true
  if (method === 'groups.handoffs.answer') return allow !== false
  if (method === 'groups.approvals.decide') return decision !== 'reject'
  if (method === 'groups.requests.confirm' || method === 'groups.rights.agree') return yes !== false
  return GROUP_CONSENT_METHODS.has(method)
}

/** Pushed to the windows of the people it is for, on the `groups.watch` channel. It says what to read again, nothing more. */
export type GroupPermissionEvent = Group & {
  reason: 'permissions'
  what: 'audience' | 'private' | 'requests' | 'roles' | 'rights' | 'approvals' | 'phone'
  /** Where, when it is about one place this person can read. */
  channelId?: string
  conversationId?: string
}

/** What Mousse, never the bot, says of a message (`PrivateMessage.mark`). */
export type GroupMessageMark = {
  /** Sent after a card: whose OK. */
  okBy?: string
  /** A repeat of an answer allowed for today: the question it first answered. */
  earlierTo?: string
}

/**
 * Refusals a window has words for, beside those of every Group request. `not_confirmed`: the person did not confirm it
 * with the system, so it was never sent. `readers_not_ready`: somebody chosen has no device yet that could open it.
 */
export type GroupPermissionCode = 'not_confirmed' | 'readers_changed' | 'readers_not_ready' | 'stale_revision' | 'not_available' | 'cannot_check' | 'approval_void' | 'expired'
