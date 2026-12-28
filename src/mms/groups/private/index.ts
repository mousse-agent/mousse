import { isDeepStrictEqual } from 'node:util'
import type {
  GroupAudience,
  GroupPermissionCalls,
  PrivateConversation,
  PrivateWith
} from '../../../shared/groupPermissions'
import type { GroupDraftCalls, PrivateDraftEdit } from '../../../shared/groupPrivateDrafts'
import type { GroupPage, GroupReceipt } from '../../../shared/groups'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { validReply } from '../validation'
import { privateDrafts, validDraftInput } from './drafts'

type Input<M extends keyof GroupPermissionCalls> = GroupPermissionCalls[M][0]
type Channel = Input<'groups.private.list'>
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
 * The shared client verifies the signed logs and keeper, filters delivery before sync, and invalidates
 * lifetime on loss of confirmation, access changes or profile retirement. No channel fallback.
 */
export interface ConfirmedGroup {
  groupId: string
  memberId: string
  ownerId: string
  lifetime: AbortSignal
  preview(input: Input<'groups.private.preview'>): GroupAudience
  list(channelId: string): string[]
  conversation(id: string): PrivateConversation | undefined
  page(
    input: Read,
    signal: AbortSignal
  ): Promise<{
    conversationId: string
    audienceVersion: number
    /** Last sequence excluded by the reader's entry or handover. */
    excludedThrough: string
    page: GroupPage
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

function visible(group: ConfirmedGroup, id: string, channelId?: string): PrivateConversation {
  const place = group.conversation(id)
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

async function read(group: ConfirmedGroup, input: Read, signal: AbortSignal): Promise<GroupPage> {
  const place = visible(group, input.conversationId)
  const { conversationId, audienceVersion, excludedThrough, page } = await group.page(input, signal)
  const channel = { groupId: input.groupId, channelId: place.channelId }
  if (
    conversationId !== input.conversationId ||
    audienceVersion !== place.audience.version ||
    !/^(0|[1-9]\d{0,18})$/.test(excludedThrough) ||
    !validReply(
      'before' in input ? 'groups.history' : 'groups.open',
      { ...input, ...channel },
      page
    ) ||
    BigInt(page.floor ?? '0') < BigInt(excludedThrough)
  )
    refuse()
  return page
}

async function change(group: ConfirmedGroup, intent: PrivateChange, signal: AbortSignal) {
  if (intent.kind !== 'start') visible(group, intent.input.conversationId)
  const confirmed = await group.lookup(intent, signal)
  if (signal.aborted) refuse()
  let result = confirmed
  if (confirmed === null) {
    let readers: GroupAudience
    if (intent.kind === 'start') {
      const { groupId, channelId, under, memberIds, botIds } = intent.input
      readers = audience(
        group,
        group.preview({ groupId, channelId, under, memberIds, botIds }),
        intent.input
      )
    } else readers = visible(group, intent.input.conversationId).audience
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
  const conversation = visible(group, conversationId)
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
      !receipt ||
      !validReply('groups.send', { ...intent.input, channelId: conversation.channelId }, receipt)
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
          ['readers_changed', 'stale_revision', 'not_available', 'id_conflict'].includes(error.code)
        )
          refuse(error.code)
        refuse()
      }
    }
  }

  return {
    'groups.audience': bind((group, input) => {
      if (!input.conversationId || input.proposed !== undefined) refuse('not_available')
      return visible(group, input.conversationId, input.channelId).audience
    }),
    'groups.private.preview': bind((group, input) => audience(group, group.preview(input), input)),
    'groups.private.list': bind((group, input) => ({
      conversations: group.list(input.channelId).map((id) => visible(group, id, input.channelId))
    })),
    'groups.private.open': bind(read),
    'groups.private.history': bind(read),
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
