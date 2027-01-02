import type { ChannelInfo, GroupCapabilities, GroupWatchEvent } from '../../shared/groups'
import type { GroupHandoffCalls } from '../../shared/groupHandoffs'
import type { GroupPermissionCalls, GroupPermissionMethod } from '../../shared/groupPermissions'
import { line, type GroupAlert } from './groupAlerts'

const MAX_NAME = 60
type Due<Window> = { window: Window; profileId: string } & (
  | { kind: 'approval' }
  | { kind: 'handoff'; groupId: string }
  | { kind: 'private'; groupId: string; channelId: string; conversationId: string }
)

/**
 * Tells the person, from the word the windows get (`groups.watch`, `permissions`), that one of their bots needs their OK,
 * or that somebody wrote to them privately. A locked screen may show it, so it never says who wrote or what. Nothing is
 * asked on a timer, one thing is read at a time, and a read that failed is not repeated: what waits is in the window.
 */
export class GroupPrivateAlerts<Window> {
  /** The cards already told, by profile. Another version of a card is another one to look at. */
  private readonly told = new Map<string, ReadonlySet<string>>()
  /** The work between channels already told, by profile and Group. */
  private readonly toldWork = new Map<string, ReadonlySet<string>>()
  /** How far each private conversation was told. */
  private readonly heads = new Map<string, bigint>()
  private readonly due = new Map<string, Due<Window>>()
  private working = false
  /** Grows when access ended somewhere: what was read before then is not shown. */
  private ended = 0

  constructor(
    private readonly deps: {
      /** One request on that window's own connection. */
      request: (window: Window, method: string, params: object) => Promise<unknown>
      /** Whether that window still shows this profile, and its person wants these alerts. */
      wanted: (window: Window, profileId: string, kind: Due<Window>['kind']) => boolean
      /** Whether the person is looking at this profile (at this channel, if one is given), in any window. */
      viewing: (profileId: string, at?: { groupId: string; channelId: string }) => boolean
      show: (window: Window, profileId: string, alert: GroupAlert) => void
    }
  ) {}

  heard(window: Window, profileId: string, event: GroupWatchEvent): void {
    if (event.reason === 'ended') this.ended++
    if (event.reason !== 'permissions') return
    const { what, groupId, channelId, conversationId } = event
    // What this person may read may have ended: what is being read now is from before.
    if (what === 'rights') this.ended++
    if (what === 'approvals') this.add(['approval', profileId], { kind: 'approval', window, profileId })
    else if (what === 'private' && channelId !== undefined && conversationId !== undefined)
      this.add(['private', profileId, groupId, conversationId], { kind: 'private', window, profileId, groupId, channelId, conversationId })
  }

  /** Something of the work that bots give to other channels changed in that Group: some may wait for a yes. */
  handoffs(window: Window, profileId: string, groupId: string): void {
    this.add(['handoff', profileId, groupId], { kind: 'handoff', window, profileId, groupId })
  }

  /** This computer was told that access to a Group, or to all of them, ended. */
  hush(): void {
    this.ended++
  }

  private add(key: string[], next: Due<Window>): void {
    this.due.set(JSON.stringify(key), next)
    void this.work()
  }

  private async work(): Promise<void> {
    if (this.working) return
    this.working = true
    try {
      for (let next = this.due.entries().next(); !next.done; next = this.due.entries().next()) {
        const [key, due] = next.value
        this.due.delete(key)
        const { window, profileId } = due
        if (!this.deps.wanted(window, profileId, due.kind)) continue
        const { ended } = this
        const at = due.kind === 'private' ? due : undefined
        try {
          const alert = due.kind === 'private' ? await this.message(key, due) : due.kind === 'handoff' ? await this.handoff(key, due) : await this.approval(due)
          if (ended !== this.ended) {
            // It may be of what ended, or not: the next word of it is looked at anew.
            this.told.delete(profileId)
            this.heads.delete(key)
            this.toldWork.delete(key)
          } else if (alert && this.deps.wanted(window, profileId, due.kind) && !this.deps.viewing(profileId, at))
            this.deps.show(window, profileId, alert)
        } catch (error) {
          console.warn('[groups] something private was not alerted', { code: (error as { code?: unknown } | null)?.code ?? 'unknown' })
        }
      }
    } finally {
      this.working = false
    }
  }

  private async ask<M extends GroupPermissionMethod>(window: Window, method: M, params: GroupPermissionCalls[M][0]) {
    const { capabilities } = (await this.deps.request(window, 'groups.capabilities', {})) as GroupCapabilities
    if (!capabilities.includes(method)) return undefined
    return (await this.deps.request(window, method, params)) as GroupPermissionCalls[M][1]
  }

  /** The cards that wait and were not told yet, as one alert. */
  private async approval({ window, profileId }: Due<Window>): Promise<GroupAlert | undefined> {
    const answer = await this.ask(window, 'groups.approvals.list', {})
    if (!answer) return undefined
    // One that found nothing waits silently: its owner need not hurry.
    const waiting = answer.cards.filter((c) => (c.state === 'open' || c.state === 'void') && c.expires > Date.now())
    const keyOf = (c: (typeof waiting)[number]) => JSON.stringify([c.approvalId, c.digest, c.state])
    const before = this.told.get(profileId)
    this.told.set(profileId, new Set(waiting.map(keyOf)))
    const fresh = waiting.filter((c) => !before?.has(keyOf(c)))
    const [card] = fresh
    if (!card) return undefined
    return {
      groupId: card.groupId,
      channelId: card.channelId,
      ...(card.conversationId === undefined ? {} : { conversationId: card.conversationId }),
      title: 'Mousse',
      body: fresh.length > 1 ? `${fresh.length} answers need your OK` : `${line(card.botName ?? '', MAX_NAME) || 'Your bot'} needs your OK`
    }
  }

  /** Neither which bots nor any of the words: a private channel can be told by them. */
  private async handoff(key: string, { window, groupId }: Due<Window> & { kind: 'handoff' }): Promise<GroupAlert | undefined> {
    const { requests } = (await this.deps.request(window, 'groups.handoffs.read', { groupId })) as GroupHandoffCalls['groups.handoffs.read'][1]
    const before = this.toldWork.get(key)
    this.toldWork.set(key, new Set(requests.map((one) => one.digest)))
    const fresh = requests.filter((one) => !before?.has(one.digest))
    const [first] = fresh
    return first && { groupId, channelId: first.from.channelId, title: 'Mousse', body: fresh.length > 1 ? `${fresh.length} things your bots want to do need your OK` : 'One of your bots needs your OK' }
  }

  private async message(key: string, due: Due<Window> & { kind: 'private' }): Promise<GroupAlert | undefined> {
    const { window, groupId, channelId, conversationId } = due
    const answer = await this.ask(window, 'groups.private.list', { groupId, channelId })
    const conversation = answer?.conversations.find((c) => c.conversationId === conversationId)
    if (!conversation?.last || !conversation.unread) return undefined
    const head = BigInt(conversation.head)
    if (head <= (this.heads.get(key) ?? 0n)) return undefined
    this.heads.set(key, head)
    // Sent by this person, here or on another device. Their bot's messages are not theirs.
    const { last, audience } = conversation
    if (!last.botId && audience.readers.some((r) => r.why === 'you' && r.memberId === last.memberId)) return undefined
    const { muted } = (await this.deps.request(window, 'groups.channels.info', { groupId, channelId })) as ChannelInfo
    return muted ? undefined : { groupId, channelId, conversationId, title: 'Mousse', body: 'New private message' }
  }
}
