import { isDeepStrictEqual } from 'node:util'
import type {
  GroupAudience,
  GroupPermissionCalls,
  PrivateConversation,
  PrivatePage,
  PrivateWith
} from '../../../shared/groupPermissions'
import type { GroupDraftCalls, PrivateDraftEdit } from '../../../shared/groupPrivateDrafts'
import type { GroupReceipt } from '../../../shared/groups'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validPermissionInput, validPrivateHistoryReply, validPrivateOpenReply, validPrivateReceipt } from '../validation'
import { privateDrafts, validDraftInput } from './drafts'

type Input<M extends keyof GroupPermissionCalls> = GroupPermissionCalls[M][0]
type Channel = Input<'groups.private.drafts.list'>
type Read = Input<'groups.private.open'> | Input<'groups.private.history'>
export type PrivateChange =
  | { kind: 'start'; input: Input<'groups.private.start'> }
  | { kind: 'send'; input: Input<'groups.private.send'> }
  | { kind: 'people'; input: Input<'groups.private.people'> }
export type ConfirmedChange = {
  intent: PrivateChange
  conversationId: string
  receipt?: GroupReceipt
}

/**
 * Local, profile-bound groups-client only. Never obtain this from a server reply or a window.
 * The shared client verifies the Group's signed authority, filters delivery before sync, and invalidates
 * lifetime on loss of confirmation, access changes or profile retirement. No channel fallback.
 */
export interface ConfirmedGroup {
  groupId: string
  memberId: string
  ownerId: string
  lifetime: AbortSignal
  preview(input: Input<'groups.private.preview'>): Promise<GroupAudience>
  /** Those this reader can open now, in one channel or in all of the Group's that they can read. */
  list(channelId?: string): Promise<PrivateConversation[]>
  conversation(id: string, channelId?: string): Promise<PrivateConversation | undefined>
  page(
    input: Read,
    signal: AbortSignal
  ): Promise<{
    conversationId: string
    audienceVersion: number
    /** Last sequence excluded by the reader's entry or handover. */
    excludedThrough: string
    page: PrivatePage
  }>
  /** Only a definitive absence returns null. Reused IDs with different intent must be refused. */
  lookup(intent: PrivateChange, signal: AbortSignal): Promise<ConfirmedChange | null>
  /** Persist locally first. The journal checks readers and writer atomically before releasing ciphertext. */
  publish(intent: PrivateChange, signal: AbortSignal): Promise<ConfirmedChange>
  /** The author's verified private stream, including the edit once durably sealed locally. */
  drafts(
    channel: Channel,
    edit: PrivateDraftEdit | undefined,
    signal: AbortSignal
  ): Promise<readonly unknown[]>
}

type Calls = GroupDraftCalls &
  Pick<
    GroupPermissionCalls,
    'groups.audience' | Extract<keyof GroupPermissionCalls, `groups.private.${string}`>
  >
type Handlers = {
  [K in keyof Calls]: (input: Calls[K][0], signal?: AbortSignal) => Promise<Calls[K][1]>
}

function refuse(code = 'cannot_check'): never {
  throw new DomainRpcError(code, 'Private Group request could not be completed')
}

function audience(
  group: ConfirmedGroup,
  value: GroupAudience,
  chosen?: PrivateWith
): GroupAudience {
  if (
    value.unconfirmed !== undefined ||
    value.everyone !== false ||
    value.laterReadEarlier !== false ||
    !Number.isSafeInteger(value.version) ||
    value.version < 0
  )
    refuse()
  const people = new Set(value.readers.map((r) => r.memberId))
  const bots = new Set(value.bots.map((b) => b.botId))
  if (
    !people.has(group.memberId) ||
    !people.has(group.ownerId) ||
    people.size !== value.readers.length ||
    bots.size !== value.bots.length ||
    (chosen &&
      (!chosen.memberIds.every((id) => people.has(id)) ||
        chosen.botIds.length !== bots.size ||
        !chosen.botIds.every((id) => bots.has(id))))
  )
    refuse()
  return value
}

function visible(
  group: ConfirmedGroup,
  place: PrivateConversation | undefined,
  id: string,
  channelId?: string
): PrivateConversation {
  if (
    !place ||
    place.groupId !== group.groupId ||
    place.conversationId !== id ||
    (channelId !== undefined && place.channelId !== channelId)
  )
    refuse('not_available')
  audience(group, place.audience)
  return place
}

async function conversationFor(group: ConfirmedGroup, id: string, channelId?: string) {
  return visible(group, await group.conversation(id, channelId), id, channelId)
}

/**
 * The sealed client names the send behind each message. A window is told that only of sends it asks about, and here it asks
 * about none: it knows its own by their receipts.
 */
function withoutSendIds(page: PrivatePage): PrivatePage {
  if (!Array.isArray(page?.messages)) refuse()
  return { ...page, messages: page.messages.map(({ clientMessageId: _, ...message }) => message) }
}

async function read(
  method: 'groups.private.open' | 'groups.private.history',
  group: ConfirmedGroup,
  input: Read,
  signal: AbortSignal
): Promise<PrivatePage> {
  if (!validPermissionInput(method, input)) refuse()
  const place = await conversationFor(group, input.conversationId)
  if (signal.aborted) refuse()
  const { conversationId, audienceVersion, excludedThrough, page: raw } = await group.page(input, signal)
  const page = withoutSendIds(raw)
  const channel = { groupId: input.groupId, channelId: place.channelId }
  if (
    signal.aborted ||
    conversationId !== input.conversationId ||
    audienceVersion !== place.audience.version ||
    typeof excludedThrough !== 'string' ||
    !/^(0|[1-9]\d{0,18})$/.test(excludedThrough) ||
    !('before' in input
      ? validPrivateHistoryReply({ ...input, ...channel }, page)
      : validPrivateOpenReply({ ...input, ...channel }, page)) ||
    BigInt(page.floor ?? '0') < BigInt(excludedThrough) ||
    page.messages.some((message) => message.messageId === place.under)
  )
    refuse()
  // An explicit forward cursor may return only the next bounded chunk. A foreground
  // open without a cursor and an older page must describe the confirmed private head.
  const head = BigInt(place.head)
  const floor = BigInt(page.floor ?? '0')
  if ('before' in input) {
    const end = BigInt(input.before) - 1n
    if (page.head !== place.head || end > head || (!page.messages.length && end > floor))
      refuse()
  } else if (input.after === undefined) {
    if (page.head !== place.head) refuse()
  } else if (
    BigInt(page.head) > head ||
    (!page.messages.length && BigInt(page.head) < head)
  ) {
    refuse()
  }
  const latest = await conversationFor(group, conversationId, place.channelId)
  // Opening can advance the read marker. Other changes invalidate this snapshot.
  if (!isDeepStrictEqual({ ...latest, unread: place.unread }, place)) refuse()
  return page
}

async function change(group: ConfirmedGroup, intent: PrivateChange, signal: AbortSignal) {
  const current =
    intent.kind === 'start' ? undefined : await conversationFor(group, intent.input.conversationId)
  if (signal.aborted) refuse()
  const confirmed = await group.lookup(intent, signal)
  if (signal.aborted) refuse()
  let result = confirmed
  if (confirmed === null) {
    let readers: GroupAudience
    if (intent.kind === 'start') {
      const { groupId, channelId, under, memberIds, botIds } = intent.input
      readers = audience(
        group,
        await group.preview({ groupId, channelId, ...(under && { under }), memberIds, botIds }),
        intent.input
      )
    } else {
      readers = (await conversationFor(group, intent.input.conversationId, current?.channelId))
        .audience
    }
    if (signal.aborted) refuse()
    if (readers.version !== intent.input.audienceVersion) refuse('readers_changed')
    if (
      intent.kind !== 'people' &&
      !intent.input.mentions.every((id) => readers.bots.some((bot) => bot.botId === id))
    )
      refuse('not_available')
    try {
      result = await group.publish(intent, signal)
    } catch (error) {
      if (signal.aborted || (error instanceof DomainRpcError && error.code !== 'unavailable'))
        throw error
      // Lost reply: look up the same intent once. Never issue another publication from this attempt.
      result = await group.lookup(intent, signal)
    }
  }
  if (signal.aborted || !result) refuse()
  if (!isDeepStrictEqual(result.intent, intent)) refuse('id_conflict')
  const { conversationId, receipt } = result
  const conversation = await conversationFor(
    group,
    conversationId,
    intent.kind === 'start' ? intent.input.channelId : current?.channelId
  )
  if (
    intent.kind === 'start'
      ? conversation.channelId !== intent.input.channelId ||
        conversation.under !== intent.input.under ||
        conversation.startedBy !== group.memberId
      : conversation.conversationId !== intent.input.conversationId
  )
    refuse()
  if (intent.kind !== 'people') {
    if (
      !validPrivateReceipt(receipt) ||
      receipt?.groupId !== intent.input.groupId ||
      receipt.channelId !== conversation.channelId ||
      receipt.clientMessageId !== intent.input.clientMessageId
    )
      refuse()
  }
  return { conversation, receipt }
}

export function privateHandlers(
  confirm: (groupId: string, signal?: AbortSignal) => Promise<ConfirmedGroup | undefined>
): Handlers {
  function bind<I extends { groupId: string }, O>(
    run: (group: ConfirmedGroup, input: I, signal: AbortSignal) => O | Promise<O>
  ) {
    return async (params: I, signal?: AbortSignal): Promise<O> => {
      try {
        if (signal?.aborted) refuse()
        const input = structuredClone(params)
        const group = await confirm(input.groupId, signal)
        if (!group || group.groupId !== input.groupId) refuse()
        const lifetime = signal ? AbortSignal.any([signal, group.lifetime]) : group.lifetime
        if (lifetime.aborted) refuse()
        const result = await run(group, input, lifetime)
        if (lifetime.aborted) refuse()
        return structuredClone(result)
      } catch (error) {
        // Native errors may contain input, keys or details about a conversation the caller cannot open.
        if (
          error instanceof DomainRpcError &&
          ['readers_changed', 'readers_not_ready', 'stale_revision', 'not_available', 'id_conflict'].includes(error.code)
        )
          refuse(error.code)
        refuse()
      }
    }
  }

  return {
    'groups.audience': bind(async (group, input) => {
      if (!input.conversationId || input.proposed !== undefined) refuse('not_available')
      return (await conversationFor(group, input.conversationId, input.channelId)).audience
    }),
    'groups.private.preview': bind(async (group, input) =>
      audience(group, await group.preview(input), input)
    ),
    'groups.private.list': bind(async (group, input) => ({
      conversations: (await group.list(input.channelId)).map((row) =>
        visible(group, row, row.conversationId, input.channelId)
      )
    })),
    'groups.private.open': bind((group, input, signal) =>
      read('groups.private.open', group, input, signal)
    ),
    'groups.private.history': bind((group, input, signal) =>
      read('groups.private.history', group, input, signal)
    ),
    'groups.private.start': bind(async (group, input, signal) => {
      const result = await change(group, { kind: 'start', input }, signal)
      return { conversation: result.conversation, receipt: result.receipt! }
    }),
    'groups.private.send': bind(
      async (group, input, signal) =>
        (await change(group, { kind: 'send', input }, signal)).receipt!
    ),
    'groups.private.people': bind(
      async (group, input, signal) =>
        (await change(group, { kind: 'people', input }, signal)).conversation.audience
    ),
    'groups.private.drafts.list': bind(async (group, input, signal) => {
      if (!validDraftInput('groups.private.drafts.list', input)) refuse()
      return { drafts: privateDrafts(input, await group.drafts(input, undefined, signal)) }
    }),
    'groups.private.drafts.save': bind(async (group, input, signal) => {
      if (!validDraftInput('groups.private.drafts.save', input)) refuse()
      const channel = { groupId: input.groupId, channelId: input.channelId }
      let edits
      try {
        edits = await group.drafts(channel, input, signal)
      } catch (error) {
        if (signal.aborted || (error instanceof DomainRpcError && error.code !== 'unavailable'))
          throw error
        // A lost reply may follow a durable save. Read back the author's stream without writing again.
        edits = await group.drafts(channel, undefined, signal)
      }
      return { drafts: privateDrafts(channel, edits, input) }
    })
  }
}
