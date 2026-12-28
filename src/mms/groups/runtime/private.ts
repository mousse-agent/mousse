import type { GroupAudience, PrivateConversation } from '../../../shared/groupPermissions'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { privateHandlers, type ConfirmedChange, type ConfirmedGroup } from '../private'
import { validPermissionInput } from '../validation'

const conversationMethods = [
  'groups.private.preview',
  'groups.private.list',
  'groups.private.open',
  'groups.private.history',
  'groups.private.start',
  'groups.private.send',
  'groups.private.people'
] as const

// The private audience is projected locally. Channels and status are native prerequisites
// and are never offered to a window.
export const privateMethods = ['groups.audience', ...conversationMethods] as const
export const privateNativeMethods = [
  'groups.private.channels',
  'groups.private.status',
  ...conversationMethods
] as const
export const privateDraftMethods = [
  'groups.private.drafts.list',
  'groups.private.drafts.save'
] as const

type Dispatch = (method: string, input: unknown, signal: AbortSignal) => Promise<unknown>

function check(ok: unknown): asserts ok {
  if (!ok) throw new DomainRpcError('cannot_check', 'Private Group unavailable')
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
}

function count(value: unknown) {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function name(value: unknown) {
  return typeof value === 'string' && value.length > 0 && !/[\p{Cc}\p{Cs}]/u.test(value)
}

// Construct the public projection explicitly. In particular, no message preview, key material
// or private log metadata may escape through the conversation list.
function readers(value: GroupAudience): GroupAudience {
  check(
    value.unconfirmed === undefined && Array.isArray(value.readers) && Array.isArray(value.bots)
  )
  return {
    everyone: value.everyone,
    laterReadEarlier: value.laterReadEarlier,
    version: value.version,
    readers: value.readers.map(({ memberId, name: label, why, botId }) => {
      check(
        id(memberId) &&
          name(label) &&
          [
            'you',
            'started',
            'chosen',
            'member',
            'bot_owner',
            'runs_computer',
            'group_owner'
          ].includes(why)
      )
      check(botId === undefined || id(botId))
      return { memberId, name: label, why, ...(botId && { botId }) }
    }),
    bots: value.bots.map(({ botId, name: label }) => {
      check(id(botId) && name(label))
      return { botId, name: label }
    })
  }
}

type Author = { memberId: string; botId?: string }
type ListedConversation = PrivateConversation & { floor: string; partial?: boolean }

function authorKey({ memberId, botId }: Author) {
  check(id(memberId) && (botId === undefined || id(botId)))
  return botId ? 'bot:' + botId : 'person:' + memberId
}

function row(value: ListedConversation, groupId: string, channelId: string): PrivateConversation {
  const { conversationId, startedBy, under, head, count: total, unread, readsFrom, last } = value
  check(
    value.groupId === groupId &&
      value.channelId === channelId &&
      id(conversationId) &&
      id(startedBy)
  )
  check(under === undefined || id(under))
  check(typeof head === 'string' && /^(0|[1-9]\d{0,18})$/.test(head))
  check(count(total) && count(unread) && unread <= total)
  check(typeof value.floor === 'string' && /^(0|[1-9]\d{0,18})$/.test(value.floor))
  check(BigInt(total) + BigInt(value.floor) <= BigInt(head) && BigInt(head) <= 0x7fffffffffffffffn)
  check(value.partial === undefined || value.partial === false)
  // The sealed list counts visible messages only, excluding the channel parent. Keep its
  // first-visible order. Opening a conversation to reconstruct this would mark it read.
  if (under && total > 0) check(value.repliers !== undefined)
  const authors = new Set<string>()
  if (value.repliers !== undefined) {
    check(Array.isArray(value.repliers) && value.repliers.length <= total)
    check(total === 0 || value.repliers.length > 0)
  }
  const repliers = value.repliers?.map(({ memberId, botId }) => {
    const key = authorKey({ memberId, botId })
    check(!authors.has(key))
    authors.add(key)
    return botId ? { memberId, botId } : { memberId }
  })
  if (repliers) check(authors.size === repliers.length)
  if (last !== undefined) {
    const key = authorKey(last)
    check(total > 0 && (!repliers || authors.has(key)))
  }
  check(
    readsFrom === undefined ||
      ((readsFrom.reason === 'added' || readsFrom.reason === 'new_owner') &&
        typeof readsFrom.at === 'string')
  )
  return {
    groupId,
    channelId,
    conversationId,
    startedBy,
    head,
    count: total,
    ...(repliers && { repliers }),
    unread,
    audience: readers(value.audience),
    ...(last && {
      last: { memberId: last.memberId, ...(last.botId && { botId: last.botId }), text: '' }
    }),
    ...(under && { under }),
    ...(readsFrom && { readsFrom: { reason: readsFrom.reason, at: readsFrom.at } })
  }
}

/**
 * Installed only for a profile-bound native client with verified private capabilities for this
 * Group. The client seals before commit and rechecks access before delivery. Composition revokes
 * lifetime on a reader/key change or loss of confirmation. No data survives between requests.
 */
export function privateRuntime(
  groupId: string,
  lifetime: AbortSignal,
  call: Dispatch,
  verifiedOwnerMethods: readonly string[] = []
) {
  const handlers = privateHandlers(async (requested, caller) => {
    const signal = caller ? AbortSignal.any([lifetime, caller]) : lifetime
    check(requested === groupId && id(groupId))
    async function request<T>(method: string, input: unknown): Promise<T> {
      check(!signal.aborted)
      let result: unknown
      try {
        result = await call(method, input, signal)
      } catch (error) {
        // A refusal from the previous login or watch must not describe the
        // current readers, or trigger recovery against a replacement session.
        check(!signal.aborted)
        throw error
      }
      check(!signal.aborted)
      return result as T
    }
    const channels = await request<{
      groupId: string
      memberId: string
      ownerId: string
      channelIds: string[]
      partial?: boolean
      next?: unknown
    }>('groups.private.channels', { groupId })
    const { memberId, ownerId, channelIds } = channels
    check((channels.partial === undefined || channels.partial === false) && channels.next === undefined)
    check(channels.groupId === groupId && id(memberId) && id(ownerId))
    check(
      Array.isArray(channelIds) &&
        channelIds.every(id) &&
        new Set(channelIds).size === channelIds.length
    )

    // Keep the reader's boundary inside this one request. A page cannot cross
    // the boundary confirmed by the list, even when its own cursor is older.
    const floors = new Map<string, string>()
    async function list(channelId: string) {
      check(channelIds.includes(channelId))
      const { conversations, partial, next } = await request<{
        conversations: ListedConversation[]
        partial?: boolean
        next?: unknown
      }>('groups.private.list', { groupId, channelId })
      check(next === undefined)
      check(Array.isArray(conversations) && (partial === undefined || partial === false))
      const rows = conversations.map((item) => {
        const projected = row(item, groupId, channelId)
        const previous = floors.get(projected.conversationId)
        check(previous === undefined || previous === item.floor)
        floors.set(projected.conversationId, item.floor)
        return projected
      })
      check(new Set(rows.map((item) => item.conversationId)).size === rows.length)
      return rows
    }

    // Keep the checked recipients through commit and lost-reply recovery.
    // A fresh exact retry gets its own snapshot and consults status first.
    let previous: GroupAudience | undefined
    let publishing = false
    function observe(value: GroupAudience) {
      if (previous && (publishing || previous.version === value.version)) {
        const members = new Set(previous.readers.map((reader) => reader.memberId))
        const bots = new Set(previous.bots.map((bot) => bot.botId))
        check(previous.version === value.version)
        check(members.size === value.readers.length && value.readers.every((r) => members.has(r.memberId)))
        check(bots.size === value.bots.length && value.bots.every((b) => bots.has(b.botId)))
      }
      previous = value
      return value
    }

    const group: ConfirmedGroup = {
      groupId,
      memberId,
      ownerId,
      lifetime: signal,
      async list(channelId) {
        if (channelId !== undefined) return list(channelId)
        const all: PrivateConversation[] = []
        for (const key of channelIds) {
          for (const item of await list(key)) all.push(item)
        }
        check(new Set(all.map((item) => item.conversationId)).size === all.length)
        return all
      },
      async conversation(key, knownChannel) {
        check(id(key))
        for (const channelId of knownChannel ? [knownChannel] : channelIds) {
          const found = (await list(channelId)).find((item) => item.conversationId === key)
          if (found) {
            observe(found.audience)
            return found
          }
        }
        return undefined
      },
      async preview(input) {
        check(channelIds.includes(input.channelId))
        return observe(readers(await request<GroupAudience>('groups.private.preview', input)))
      },
      async page(input) {
        const floor = floors.get(input.conversationId)
        check(floor !== undefined)
        const result = await request<Awaited<ReturnType<ConfirmedGroup['page']>>>(
          'before' in input ? 'groups.private.history' : 'groups.private.open', input
        )
        const pageFloor = result.page.floor ?? '0'
        check(typeof pageFloor === 'string' && /^(0|[1-9]\d{0,18})$/.test(pageFloor))
        check(BigInt(pageFloor) >= BigInt(floor))
        // Rust attaches this device's journal IDs to its own replies, including
        // the first send. Private reads never request or expose that metadata.
        // Keep the ordinary page validator strict for every other field.
        const limit = 'after' in input && input.after !== undefined ? 64 : 12
        check(Array.isArray(result.page.messages) && result.page.messages.length <= limit)
        const local = new Set<string>()
        const messages = result.page.messages.map((message) => {
          if (!Object.hasOwn(message, 'clientMessageId')) return message
          const { clientMessageId, ...visible } = message
          check(id(clientMessageId) && !local.has(clientMessageId))
          check(visible.memberId === memberId && visible.botId === undefined)
          local.add(clientMessageId)
          return visible
        })
        return { ...result, page: { ...result.page, messages } }
      },
      lookup(intent) {
        if (intent.kind === 'start') check(channelIds.includes(intent.input.channelId))
        const opId = intent.kind === 'people' ? intent.input.opId : intent.input.clientMessageId
        return request<ConfirmedChange | null>('groups.private.status', { groupId, opId })
      },
      publish(intent) {
        const method = `groups.private.${intent.kind}` as const
        check(validPermissionInput(method, intent.input))
        if (intent.kind === 'people') previous = undefined
        else publishing = true
        return request<ConfirmedChange>(method, intent.input)
      },
      async drafts(channel, edit) {
        check(channelIds.includes(channel.channelId))
        const { edits } = await request<{ edits: unknown[] }>(
          edit ? 'groups.private.drafts.save' : 'groups.private.drafts.list',
          edit ?? channel
        )
        check(Array.isArray(edits))
        return edits
      }
    }
    return group
  })
  // A verified conversation session alone says nothing about the author's sealed stream.
  // Recovery of a lost save also needs a verified read of that same stream.
  const {
    'groups.private.drafts.list': list,
    'groups.private.drafts.save': save,
    ...conversations
  } = handlers
  return {
    ...conversations,
    ...(verifiedOwnerMethods.includes('groups.private.drafts.list') && {
      'groups.private.drafts.list': list,
      ...(verifiedOwnerMethods.includes('groups.private.drafts.save') && {
        'groups.private.drafts.save': save
      })
    })
  }
}
