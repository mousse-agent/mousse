import { groupLine } from '../../shared/groupWords'
import type { ChannelInfo, GroupCapabilities, GroupInfo, GroupPage, GroupWatchEvent } from '../../shared/groups'

/** A new Group message, as the system notification says it. */
export interface GroupAlert {
  groupId: string
  channelId: string
  /** The private conversation it opens beside the channel. */
  conversationId?: string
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
  /** How far this person has read, on any device. */
  read: bigint
  /** Muted here, or its access ended, since the message being read was asked for. */
  hushed?: boolean
}

/**
 * Tells the person about new messages in their Groups, from the live updates the windows already have (`groups.watch`):
 * nothing is asked on a timer, and a message from before the watch is never alerted. A message is read without marking it
 * read, one at a time; several that come meanwhile in one channel are one alert, for the newest. A failed read is not
 * repeated: the message still counts as unread.
 */
export class GroupAlerts<Window> {
  private readonly channels = new Map<string, Channel>()
  private readonly due = new Map<string, { window: Window; profileId: string; groupId: string; channelId: string; head: bigint }>()
  private working = false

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
    if (event.reason === 'message') {
      const { groupId, channelId } = event
      const key = JSON.stringify([profileId, groupId, channelId])
      const head = BigInt(event.head)
      const channel = this.channels.get(key)
      if (channel && head <= channel.head) return
      if (channel) channel.head = head
      else this.channels.set(key, { head, read: 0n })
      if (event.begins || !this.wanted(window, profileId, groupId, channelId)) return
      this.due.set(key, { window, profileId, groupId, channelId, head })
      void this.work()
    } else if (event.reason === 'read') {
      const channel = this.channels.get(JSON.stringify([profileId, event.groupId, event.channelId]))
      const read = BigInt(event.maxRead)
      if (channel && read > channel.read) channel.read = read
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
    for (const key of [...this.channels.keys()]) {
      const [profile, group, channel] = JSON.parse(key) as string[]
      if (profile !== profileId || group !== groupId || (channelId !== undefined && channel !== channelId)) continue
      this.channels.delete(key)
      this.due.delete(key)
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
        const [key, { window, profileId, groupId, channelId, head }] = next.value
        this.due.delete(key)
        const channel = this.channels.get(key)
        if (!channel) continue
        channel.hushed = false
        try {
          const alert = await this.read(window, groupId, channelId, head)
          // Read elsewhere, opened or muted here, switched off or no longer this person's to see, while it was being read.
          if (alert && this.channels.get(key) === channel && !channel.hushed && channel.read < head && this.wanted(window, profileId, groupId, channelId))
            this.deps.show(window, profileId, alert)
        } catch (error) {
          console.warn('[groups] a message was not alerted', { code: (error as { code?: unknown } | null)?.code ?? 'unknown' })
        }
      }
    } finally {
      this.working = false
    }
  }

  /** Message `head` as an alert, or undefined when it is muted, read, the person's own or gone. */
  private async read(window: Window, groupId: string, channelId: string, head: bigint): Promise<GroupAlert | undefined> {
    const ask = <T>(method: string, params: object) => this.deps.request(window, method, params) as Promise<T>
    const { capabilities } = await ask<GroupCapabilities>('groups.capabilities', {})
    // `groups.open` would mark it as read. Without the author's details a bot's message looks like its owner's.
    if (!capabilities.includes('groups.history') || !capabilities.includes('groups.messages.meta')) return undefined
    const channel = await ask<ChannelInfo>('groups.channels.info', { groupId, channelId })
    if (channel.muted || !channel.unread) return undefined
    const page = await ask<GroupPage>('groups.history', { groupId, channelId, before: String(head + 1n), includeMeta: true })
    const message = page.messages.find((m) => BigInt(m.sequence) === head)
    if (!message) return undefined
    const group = await ask<GroupInfo>('groups.info', { groupId })
    // Asked last, so it says how things are now: whether the channel is still this person's, and what they read of it.
    const now = group.channels.find((c) => c.channelId === channelId)
    if (!now?.unread || [now.maxRead, page.maxRead].some((read) => read !== undefined && BigInt(read) >= head)) return undefined
    // Sent by this person, here or on another device. Their bot's messages are not theirs.
    if (!message.botId && message.memberId === group.myMemberId) return undefined
    const author = message.botId
      ? group.bots.find((b) => b.botId === message.botId)?.name
      : group.members.find((m) => m.memberId === message.memberId)?.name
    return {
      groupId,
      channelId,
      title: `${line(group.name, MAX_NAME)} · ${line(channel.name, MAX_NAME)}`,
      body: `${line(author ?? '', MAX_NAME) || 'Someone'}: ${line(groupLine(message.text), MAX_TEXT)}`
    }
  }
}
