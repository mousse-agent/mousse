import type { ResponderModel, ResponderPlace } from '../../../shared/groupResponders'
import type { Rollup, RollupRequest } from '../../../shared/groupRollups'
import { isGroupMessageText, type ChannelInfo, type GroupInfo, type GroupPage } from '../../../shared/groups'
import { refusal } from '../bots/responderWire'
import type { GroupService } from '../GroupService'
import type { RollupLine } from './rollupModel'
import { isScheduledSummary, isSummaryOf } from './summaryFormat'
import { withoutMentions } from './withoutMentions'

export interface ChannelRollupsDeps {
  groups: Pick<GroupService, 'call'>
  /** Whose Groups the client holds now. Undefined while that can't be told. */
  owner: () => string | undefined
  models: {
    list(): ResponderModel[]
    summarize(route: ResponderModel, lines: readonly RollupLine[], signal: AbortSignal): Promise<string>
  }
}

/** What a scheduled run adds: only messages after `after`, and while it is `still` wanted. */
export type RollupSince = { after?: string; still?: () => boolean }

/** What is summarized for another channel: `from`, each read as the same person. `channelId` is where it is meant to go. */
export type AcrossRequest = RollupRequest & { from: readonly string[] }
/** `through`: how far each channel was read. `channels`: the names of those that had something new. */
export type AcrossRollup =
  | { text: string; through: Record<string, string>; messages: number; channels: string[]; partial?: true }
  | { nothing: true; through: Record<string, string> }

type Access = { info: GroupInfo; channel: ChannelInfo }

/** A cursor past the head reads the newest messages, and unlike `groups.open` marks nothing as read. */
const NEWEST = String(0x7fffffffffffffffn)
const MAX_MESSAGES = 240
const MAX_BYTES = 96 * 1024
const ROSTER_TRIES = 3
/** Messages the Groups client writes itself to hand a Group over. */
export const CONTROL = /^\[mousse:transfer:(offer|accept):v1\] /
/** What nobody said: a summary of summaries would go on for ever where several schedules post in one channel. */
const leftOut = ({ botId, text }: GroupPage['messages'][number]) => CONTROL.test(text) || (!botId && isScheduledSummary(text))
/**
 * For another channel, only a channel's summary of itself is left out, as its messages are read anyway. One that came up
 * from a channel below stays, so what a project reports reaches those its department reports to.
 */
const leftOutAcross = (name: string) => ({ botId, text }: GroupPage['messages'][number]) =>
  CONTROL.test(text) || (!botId && isSummaryOf(text, name))

/**
 * Summaries of one channel. They are made from that channel's history alone, which holds no private conversation or
 * private reply, so everyone who can read the channel can read the summary. Nothing is posted or kept here.
 *
 * The person's place in the channel is read before the messages, again before they go to a model, and again before the
 * summary is given out. After a change of account, a lost place or a closed window nothing is.
 */
export class ChannelRollups {
  constructor(private readonly deps: ChannelRollupsDeps) {}

  async create(request: RollupRequest, signal: AbortSignal, { after = '0', still = () => true }: RollupSince = {}): Promise<Rollup> {
    const { groupId, channelId, account, instanceId, model } = request
    const offered = () => this.deps.models.list().some((m) => m.instanceId === instanceId && m.model === model)
    // The signal is only looked at between calls: given to the service, it would end the client for every window.
    const live = () => {
      if (signal.aborted || this.deps.owner() !== account) throw refusal('unavailable')
      if (!still()) throw refusal('withdrawn')
    }
    live()
    if (!offered()) throw refusal('model_unavailable')
    await this.access(request, live)
    const page = await this.read(groupId, channelId, after, live)
    const { info } = await this.access(request, live)
    const lines = linesOf(page.messages, info)
    if (!lines.length) return { nothing: true, through: page.through }
    if (!offered()) throw refusal('model_unavailable')
    const text = withoutMentions(await this.written({ instanceId, model }, lines, signal, live), info).trim()
    await this.access(request, live)
    if (!isGroupMessageText(text)) throw refusal('model_failed')
    return { text, through: page.through, messages: lines.length, ...(page.partial ? { partial: true as const } : {}) }
  }

  /** One summary of several channels, for another one. Whether its readers may have it is decided where it is posted. */
  async across(
    { from, ...request }: AcrossRequest,
    signal: AbortSignal,
    { after = {}, still = () => true }: { after?: Readonly<Record<string, string>>; still?: () => boolean } = {}
  ): Promise<AcrossRollup> {
    const { groupId, account, instanceId, model } = request
    const offered = () => this.deps.models.list().some((m) => m.instanceId === instanceId && m.model === model)
    const live = () => {
      if (signal.aborted || this.deps.owner() !== account) throw refusal('unavailable')
      if (!still()) throw refusal('withdrawn')
    }
    live()
    if (!offered()) throw refusal('model_unavailable')
    const accessTo = (channelId: string) => this.access({ ...request, channelId }, live)
    // Each has its share, so that a busy channel never pushes a quiet one out.
    const share = { messages: Math.floor(MAX_MESSAGES / from.length), bytes: Math.floor(MAX_BYTES / from.length) }
    const read: { channelId: string; page: Awaited<ReturnType<ChannelRollups['read']>> }[] = []
    for (const channelId of from) {
      const { channel } = await accessTo(channelId)
      read.push({ channelId, page: await this.read(groupId, channelId, after[channelId] ?? '0', live, leftOutAcross(channel.name), share) })
    }
    const lines: RollupLine[] = []
    const channels: string[] = []
    let last: GroupInfo | undefined
    for (const { channelId, page } of read) {
      const { info, channel } = await accessTo(channelId)
      last = info
      if (page.messages.length) channels.push(channel.name)
      lines.push(...linesOf(page.messages, info).map((line) => ({ channel: channel.name, ...line })))
    }
    const through = Object.fromEntries(read.map(({ channelId, page }) => [channelId, page.through]))
    if (!lines.length || !last) return { nothing: true, through }
    if (!offered()) throw refusal('model_unavailable')
    const text = withoutMentions(await this.written({ instanceId, model }, lines, signal, live), last).trim()
    for (const channelId of from) await accessTo(channelId)
    if (!isGroupMessageText(text)) throw refusal('model_failed')
    const partial = read.some(({ page }) => page.partial)
    return { text, through, messages: lines.length, channels, ...(partial ? { partial: true as const } : {}) }
  }

  private async written(route: ResponderModel, lines: readonly RollupLine[], signal: AbortSignal, live: () => void): Promise<string> {
    let text: string
    try {
      text = await this.deps.models.summarize(route, lines, signal)
    } catch (error) {
      live()
      console.warn('[groups] a rollup could not be written', { code: (error as { code?: unknown } | null)?.code ?? 'unknown' })
      throw refusal('model_failed')
    }
    live()
    return text
  }

  /** The person's place there now, from one revision of the Group. */
  private async access({ groupId, channelId, memberId }: ResponderPlace, live: () => void): Promise<Access> {
    for (let attempt = 0; attempt < ROSTER_TRIES; attempt++) {
      const info = await this.deps.groups.call('groups.info', { groupId })
      live()
      const channel = await this.deps.groups.call('groups.channels.info', { groupId, channelId })
      live()
      if (info.revision !== channel.revision) continue
      if (info.myMemberId !== memberId || !channel.memberIds.includes(memberId)) throw refusal('access_denied')
      return { info, channel }
    }
    throw refusal('stale_revision')
  }

  /** The newest messages after `after`, oldest first, as many as fit. Those left out count only towards how many are read. */
  private async read(
    groupId: string, channelId: string, after: string, live: () => void,
    skip: (message: GroupPage['messages'][number]) => boolean = leftOut,
    most = { messages: MAX_MESSAGES, bytes: MAX_BYTES }
  ): Promise<{ messages: GroupPage['messages']; through: string; partial?: true }> {
    let since = BigInt(after)
    const messages: GroupPage['messages'] = []
    let through: string | undefined
    let before = NEWEST
    let bytes = 0
    let seen = 0
    for (;;) {
      const page = await this.deps.groups.call('groups.history', { groupId, channelId, before, includeMeta: true })
      live()
      through ??= page.head
      // A server restored from a backup: what was covered before says nothing about it, so this starts over.
      if (BigInt(through) < since) since = 0n
      for (const message of [...page.messages].reverse()) {
        if (BigInt(message.sequence) <= since) return { messages, through }
        if (seen++ === most.messages) return { messages, through, partial: true }
        if (skip(message)) continue
        bytes += Buffer.byteLength(message.text)
        if (bytes > most.bytes) return { messages, through, partial: true }
        messages.unshift(message)
      }
      const oldest = page.messages[0]?.sequence
      if (!oldest || BigInt(oldest) <= BigInt(page.floor ?? '0') + 1n) return { messages, through }
      before = oldest
    }
  }
}

function linesOf(messages: GroupPage['messages'], info: GroupInfo): RollupLine[] {
  const people = new Map(info.members.map((m) => [m.memberId, m.name]))
  const bots = new Map(info.bots.map((b) => [b.botId, b.name]))
  return messages.map(({ botId, memberId, text }) =>
    botId ? { from: bots.get(botId) ?? 'Former bot', bot: true, text } : { from: people.get(memberId) ?? 'Former member', text }
  )
}
