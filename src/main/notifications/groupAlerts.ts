import { isInList, MAIN_LIST } from '../../shared/groupCopy'
import type { GroupMessage, GroupMessageCalls } from '../../shared/groupMessages'
import { groupLine } from '../../shared/groupWords'
import type { ChannelInfo, GroupCapabilities, GroupInfo, GroupWatchEvent } from '../../shared/groups'

/** A new Group message, or one of this person's that became the answer, as the system notification says it. */
export interface GroupAlert {
  groupId: string
  channelId: string
  /** The private conversation it opens beside the channel, or the replies to this message. */
  conversationId?: string
  parentId?: string
  title: string
  body: string
}

const MAX_TEXT = 160
const MAX_NAME = 60

/** One line of another person's words: no control or direction characters, which could make a banner read as something else. */
export function line(text: string, max: number): string {
  const points = Array.from(text.replace(/\s+/g, ' ').replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '').trim())
  return points.length > max ? `${points.slice(0, max - 1).join('').trimEnd()}…` : points.join('')
}

/** Linux desktops read a notification's body as markup, and Electron passes it on as it is. */
export function notificationBody(text: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : text
}

type Channel = {
  /** The newest message heard of, so the same one told to another window is not alerted again. */
  head: bigint
  /** How far this person has read each list of it, on any device. */
  read: Map<string, bigint>
  /** Muted here, or its access ended, since the message being read was asked for. */
  hushed?: boolean
}

/** `chosen`: it is told that this question has an answer, not that it is new. `passed`: a newer one came, so it is told only if it names this person. */
type Due<Window> = { window: Window; profileId: string; groupId: string; channelId: string; message: GroupMessage; chosen?: true; passed?: true }
const names = ({ people, everyone }: GroupMessage, memberId: string) => !!everyone || !!people?.includes(memberId)
/** Where a message counts as unread: a reply that stands in the main list too counts there. */
const listOf = (message: GroupMessage) => (isInList(message, MAIN_LIST) ? MAIN_LIST : message.parentId!)
const keyOf = (...of: [profileId: string, groupId: string, channelId: string, list?: string]) => JSON.stringify(of)

/**
 * Tells the person about new messages in their Groups, from the live updates the windows already have (`groups.watch`):
 * nothing is asked on a timer, and a message from before the watch is never alerted. One change is: a message of this
 * person was chosen as the answer since Mousse started. A message is read again without marking it read, one at a time;
 * several that come meanwhile in one list are one alert, for the newest, and one for each that names this person. A failed read is not repeated: the message still
 * counts as unread.
 */
export class GroupAlerts<Window> {
  private readonly channels = new Map<string, Channel>()
  /** By list: a reply that is not followed says nothing, and may not stand in the way of a message in the channel. */
  private readonly due = new Map<string, Due<Window>>()
  private working = false
  /** The choices that were told, each by its version. */
  private readonly chosen = new Set<string>()
  private readonly began = Date.now()

  constructor(
    private readonly deps: {
      /** One request on that window's own connection. */
      request: (window: Window, method: string, params: object) => Promise<unknown>
      /** Whether that window still shows this profile, and its person wants these alerts. */
      wanted: (window: Window, profileId: string) => boolean
      /** Whether the person is looking at this channel, in any window. */
      viewing: (profileId: string, groupId: string, channelId: string) => boolean
      show: (window: Window, profileId: string, alert: GroupAlert) => void
    }
  ) {}

  heard(window: Window, profileId: string, event: GroupWatchEvent): void {
    if (event.reason === 'messages') {
      const { groupId, channelId } = event
      const key = keyOf(profileId, groupId, channelId)
      const channel = this.channels.get(key) ?? { head: 0n, read: new Map() }
      const from = channel.head > BigInt(event.known) ? channel.head : BigInt(event.known)
      const fresh = event.messages.filter((m) => BigInt(m.sequence) > from)
      const answered = event.messages.filter(({ answer }) => answer?.state === 'chosen' && (answer.at ?? 0) >= this.began && !this.chosen.has(answer.version))
      if (!fresh.length && !answered.length) return
      channel.head = fresh.length ? BigInt(fresh.at(-1)!.sequence) : from
      this.channels.set(key, channel)
      for (const { answer } of answered) this.chosen.add(answer!.version)
      if (!this.wanted(window, profileId, groupId, channelId)) return
      const heard = { window, profileId, groupId, channelId }
      for (const message of answered) this.due.set(keyOf(profileId, groupId, channelId, 'answer to ' + message.messageId), { ...heard, message, chosen: true })
      for (const message of fresh) {
        const list = keyOf(profileId, groupId, channelId, listOf(message))
        const before = this.due.get(list)
        if (before?.message.people || before?.message.everyone) this.due.set(keyOf(profileId, groupId, channelId, 'names in ' + before.message.messageId), { ...before, passed: true })
        this.due.set(list, { ...heard, message })
      }
      void this.work()
    } else if (event.reason === 'read') {
      const channel = this.channels.get(keyOf(profileId, event.groupId, event.channelId))
      const list = event.parentId ?? MAIN_LIST
      const read = BigInt(event.maxRead)
      if (channel && read > (channel.read.get(list) ?? 0n)) channel.read.set(list, read)
    } else if (event.reason === 'coverage') {
      // Its server went back to an earlier state: the numbers begin again before those alerted.
      for (const { channelId, head } of event.channels) if ((this.channels.get(keyOf(profileId, event.groupId, channelId))?.head ?? 0n) > BigInt(head)) this.forget(profileId, event.groupId, channelId)
    } else if (event.reason === 'revision') {
      for (const channelId of event.channelsRemoved ?? []) this.forget(profileId, event.groupId, channelId)
    } else if (event.reason === 'ended' && (event.error === 'access_denied' || event.error === 'trust_failed' || event.error === 'reset_required')) {
      this.forget(profileId, event.groupId)
    }
  }

  /**
   * This computer muted the channel, or was told that access to it, to the Group or to all Groups ended: what is being
   * read of it is not shown. Later messages ask the server again.
   */
  hush(profileId: string, groupId?: string, channelId?: string): void {
    for (const [key, state] of this.channels) {
      const [profile, group, channel] = JSON.parse(key) as string[]
      if (profile === profileId && (groupId ?? group) === group && (channelId ?? channel) === channel) state.hushed = true
    }
  }

  /** Access ended, or the server went back to an earlier state: what is being read of it is not shown any more. */
  private forget(profileId: string, groupId: string, channelId?: string): void {
    for (const known of [this.channels, this.due])
      for (const key of [...known.keys()]) {
        const [profile, group, channel] = JSON.parse(key) as string[]
        if (profile === profileId && group === groupId && (channelId ?? channel) === channel) known.delete(key)
      }
  }

  private wanted(window: Window, profileId: string, groupId: string, channelId: string): boolean {
    return this.deps.wanted(window, profileId) && !this.deps.viewing(profileId, groupId, channelId)
  }

  private async work(): Promise<void> {
    if (this.working) return
    this.working = true
    try {
      for (let next = this.due.entries().next(); !next.done; next = this.due.entries().next()) {
        const [waiting, { window, profileId, groupId, channelId, message, chosen, passed }] = next.value
        this.due.delete(waiting)
        const key = keyOf(profileId, groupId, channelId)
        const channel = this.channels.get(key)
        if (!channel) continue
        channel.hushed = false
        try {
          const alert = await (chosen ? this.readChosen(window, groupId, channelId, message) : this.read(window, groupId, channelId, message, passed))
          // Read elsewhere, opened or muted here, switched off or no longer this person's to see, while it was being read.
          const read = !chosen && (channel.read.get(listOf(message)) ?? 0n) >= BigInt(message.sequence)
          if (alert && this.channels.get(key) === channel && !channel.hushed && !read && this.wanted(window, profileId, groupId, channelId))
            this.deps.show(window, profileId, alert)
        } catch (error) {
          console.warn('[groups] a message was not alerted', { code: (error as { code?: unknown } | null)?.code ?? 'unknown' })
        }
      }
    } finally {
      this.working = false
    }
  }

  /** A message as an alert, or undefined when it is muted, read, the person's own or gone. */
  private async read(window: Window, groupId: string, channelId: string, { messageId, parentId, ...heard }: GroupMessage, passed = false): Promise<GroupAlert | undefined> {
    const ask = this.asking(window)
    const list = listOf({ messageId, parentId, ...heard })
    const { capabilities } = await ask<GroupCapabilities>('groups.capabilities', {})
    if (!capabilities.includes('groups.messages.get')) return undefined
    const channel = await ask<ChannelInfo>('groups.channels.info', { groupId, channelId })
    const waiting = ({ unread, unreadReplies }: Pick<ChannelInfo, 'unread' | 'unreadReplies'>) => (list === MAIN_LIST ? unread : unreadReplies) > 0
    if (channel.muted || !waiting(channel)) return undefined
    // As it stands now, and what it replies to: that says whether the replies are followed, and whether they were read.
    const { messages } = await ask<GroupMessageCalls['groups.messages.get'][1]>('groups.messages.get', { groupId, channelId, messageIds: [messageId, ...(list === MAIN_LIST ? [] : [list])] })
    const message = messages.find((m) => m.messageId === messageId)
    if (!message || message.removed) return undefined
    if (list !== MAIN_LIST && !messages.find((m) => m.messageId === list)?.replies?.unread) return undefined
    const group = await ask<GroupInfo>('groups.info', { groupId })
    // Asked last, so it says how things are now: whether the channel is still this person's, and what they read of it.
    const now = group.channels.find((c) => c.channelId === channelId)
    if (!now || !waiting(now) || (list === MAIN_LIST && now.maxRead !== undefined && BigInt(now.maxRead) >= BigInt(message.sequence))) return undefined
    // Sent by this person, here or on another device. Their bot's messages are not theirs.
    if (!message.botId && message.memberId === group.myMemberId) return undefined
    if (passed && !names(message, group.myMemberId)) return undefined
    const author = message.botId
      ? group.bots.find((b) => b.botId === message.botId)?.name
      : group.members.find((m) => m.memberId === message.memberId)?.name
    return {
      groupId,
      channelId,
      ...(list === MAIN_LIST ? {} : { parentId: list }),
      title: titleOf(group, channel),
      body: `${line(author ?? '', MAX_NAME) || 'Someone'}: ${line(groupLine(message.text), MAX_TEXT)}`
    }
  }

  /** A question with its answer as an alert, or undefined when somebody else wrote that, or this person chose it. */
  private async readChosen(window: Window, groupId: string, channelId: string, { messageId, answer: heard }: GroupMessage): Promise<GroupAlert | undefined> {
    const ask = this.asking(window)
    const channel = await ask<ChannelInfo>('groups.channels.info', { groupId, channelId })
    if (channel.muted) return undefined
    const { messages } = await ask<GroupMessageCalls['groups.messages.get'][1]>('groups.messages.get', { groupId, channelId, messageIds: [messageId] })
    const { state, version, by, message: reply } = messages[0]?.answer ?? {}
    // A later choice is told by itself.
    if (state !== 'chosen' || version !== heard?.version || !reply || reply.botId) return undefined
    const group = await ask<GroupInfo>('groups.info', { groupId })
    if (reply.memberId !== group.myMemberId || by === group.myMemberId || !group.channels.some((c) => c.channelId === channelId)) return undefined
    const who = line(group.members.find((m) => m.memberId === by)?.name ?? '', MAX_NAME) || 'Someone'
    const words = line(groupLine(reply.text), MAX_TEXT)
    return { groupId, channelId, ...(reply.parentId ? { parentId: reply.parentId } : {}), title: titleOf(group, channel), body: `${who} chose your answer${words && ': ' + words}` }
  }

  private asking(window: Window) {
    return <T>(method: string, params: object) => this.deps.request(window, method, params) as Promise<T>
  }
}
const titleOf = (group: { name: string }, channel: { name: string }) => `${line(group.name, MAX_NAME)} · ${line(channel.name, MAX_NAME)}`
