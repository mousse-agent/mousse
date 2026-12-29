import type { ResponderModel, ResponderPlace } from '../../../shared/groupResponders'
import type { Rollup, RollupRequest } from '../../../shared/groupRollups'
import { isGroupMessageText, type ChannelInfo, type GroupInfo, type GroupPage } from '../../../shared/groups'
import { refusal } from '../bots/responderWire'
import type { GroupService } from '../GroupService'
import type { RollupLine } from './rollupModel'

export interface ChannelRollupsDeps {
  groups: Pick<GroupService, 'call'>
  /** Whose Groups the client holds now. Undefined while that can't be told. */
  owner: () => string | undefined
  models: {
    list(): ResponderModel[]
    summarize(route: ResponderModel, lines: readonly RollupLine[], signal: AbortSignal): Promise<string>
  }
}

/** What a scheduled run adds: only messages after `after`, and never the rollups it posted before (`skip`). */
export type RollupSince = { after?: string; skip?: readonly string[] }

type Access = { info: GroupInfo; channel: ChannelInfo }

/** A cursor past the head reads the newest messages, and unlike `groups.open` marks nothing as read. */
const NEWEST = String(0x7fffffffffffffffn)
const MAX_MESSAGES = 240
const MAX_BYTES = 96 * 1024
const ROSTER_TRIES = 3
/** Messages the Groups client writes itself to hand a Group over. */
const CONTROL = /^\[mousse:transfer:(offer|accept):v1\] /

/**
 * Summaries of one channel. They are made from that channel's history alone, which holds no private conversation or
 * private reply, so everyone who can read the channel can read the summary. Nothing is posted or kept here.
 *
 * The person's place in the channel is read before the messages, again before they go to a model, and again before the
 * summary is given out. After a change of account, a lost place or a closed window nothing is.
 */
export class ChannelRollups {
  constructor(private readonly deps: ChannelRollupsDeps) {}

  async create(request: RollupRequest, signal: AbortSignal, { after = '0', skip = [] }: RollupSince = {}): Promise<Rollup> {
    const { groupId, channelId, account, instanceId, model } = request
    const offered = () => this.deps.models.list().some((m) => m.instanceId === instanceId && m.model === model)
    // The signal is only looked at between calls: given to the service, it would end the client for every window.
    const live = () => {
      if (signal.aborted || this.deps.owner() !== account) throw refusal('unavailable')
    }
    live()
    if (!offered()) throw refusal('unsupported')
    await this.access(request, live)
    const page = await this.read(groupId, channelId, after, live)
    const { info } = await this.access(request, live)
    const lines = linesOf(page.messages, info, skip)
    if (!lines.length) return { nothing: true, through: page.through }
    if (!offered()) throw refusal('unsupported')
    const text = (await this.deps.models.summarize({ instanceId, model }, lines, signal)).trim()
    live()
    await this.access(request, live)
    if (!isGroupMessageText(text)) throw refusal('unavailable')
    return { text, through: page.through, messages: lines.length, ...(page.partial ? { partial: true as const } : {}) }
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

  /** The newest messages after `after`, oldest first, as many as fit. */
  private async read(groupId: string, channelId: string, after: string, live: () => void) {
    const since = BigInt(after)
    const messages: GroupPage['messages'] = []
    let through: string | undefined
    let before = NEWEST
    let bytes = 0
    for (;;) {
      const page = await this.deps.groups.call('groups.history', { groupId, channelId, before, includeMeta: true })
      live()
      through ??= page.head
      // A server restored from a backup: what was covered before says nothing about it.
      if (BigInt(through) < since) throw refusal('cannot_check')
      for (const message of [...page.messages].reverse()) {
        if (BigInt(message.sequence) <= since) return { messages, through }
        bytes += Buffer.byteLength(message.text)
        if (messages.length === MAX_MESSAGES || bytes > MAX_BYTES) return { messages, through, partial: true }
        messages.unshift(message)
      }
      const oldest = page.messages[0]?.sequence
      if (!oldest || BigInt(oldest) <= BigInt(page.floor ?? '0') + 1n) return { messages, through }
      before = oldest
    }
  }
}

function linesOf(messages: GroupPage['messages'], info: GroupInfo, skip: readonly string[]): RollupLine[] {
  const people = new Map(info.members.map((m) => [m.memberId, m.name]))
  const bots = new Map(info.bots.map((b) => [b.botId, b.name]))
  return messages
    .filter((m) => !skip.includes(m.messageId) && !CONTROL.test(m.text))
    .map(({ botId, memberId, text }) =>
      botId ? { from: bots.get(botId) ?? 'Former bot', bot: true, text } : { from: people.get(memberId) ?? 'Former member', text }
    )
}
