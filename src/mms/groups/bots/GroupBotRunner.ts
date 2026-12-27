import type { GroupBotPresence, GroupCalls, GroupMethod, GroupWatchEvent, GroupWatchInput, GroupWatchReply } from '../../../shared/groups'
import { TurnUnread, type GroupBotBridge } from './GroupBotBridge'
import type { GroupBotBinding } from './savedReplies'

/** What the runner needs of the chat Group client (`GroupService`). */
export interface GroupBotRunnerClient {
  capabilities(): Promise<readonly string[]>
  call<M extends GroupMethod>(method: M, input: GroupCalls[M][0]): Promise<GroupCalls[M][1]>
  watch(input: GroupWatchInput, connection: string, deliver: (event: GroupWatchEvent) => void): Promise<unknown>
  unwatch(groupId: string, connection: string): void
}

/** The watch name the runner uses on the chat Group client, beside windows' connections. */
const CONNECTION = 'group-bot-bridge'
let runners = 0
/** The first wait before a lost connection is tried again; it doubles up to the longest. */
const RETRY_MS = 3_000
const LONGEST_RETRY_MS = 5 * 60_000
/**
 * No connection: only this is tried again after a wait. Whatever else fails waits for the next word about the Group,
 * or for the service to say that it may work now (a bot just added has no pass yet, a server is busy).
 */
const UNREACHABLE = new Set<unknown>(['unavailable', 'offline'])
/** A watch that ended for good: the bot's owner lost the Group. */
const ENDED_FOR_GOOD = new Set<unknown>(['access_denied', 'trust_failed'])
const NEEDED = ['groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status']

/**
 * Runs the bot bridge for the profile's bound Group bots (issue #3287, D5): reads a bot's mentions when its Group reports
 * a new message (`groups.watch`), and once whenever that watch starts, for what came before it. Nothing is read on a
 * timer. A lost connection is tried again within seconds, then less often, with the channels known from before, so that
 * nothing is read to find out whether it is back. A read that failed is not tried again: that bot is read when its
 * Group changes or the service says that it may work now. Starts nothing when the client lacks the bot ops.
 */
export class GroupBotRunner {
  /** Its own watch name: a runner stopped while its watch still starts never drops its replacement's. */
  private readonly connection = `${CONNECTION}-${(runners += 1)}`
  private readonly watched = new Set<string>()
  /** The channels of each Group when they were last read, or told of. */
  private readonly known = new Map<string, { channelIds: string[]; revision?: string }>()
  /** Groups watched with channels of before a break: which it has now could not be read yet. */
  private readonly unsure = new Set<string>()
  /** The next try of each binding, and how long it waited. */
  private readonly retries = new Map<GroupBotBinding, { handle?: unknown; ms: number }>()
  /** Bindings owed a read: done at the next word. */
  private readonly refused = new Set<GroupBotBinding>()
  private stopped = false
  private canWatch = false
  /** Bindings whose bot was removed: nothing more is asked for them. */
  private readonly revoked = new Set<GroupBotBinding>()
  /** Bindings whose bot has no key here: said once. */
  private readonly unheld = new Set<GroupBotBinding>()
  /** Groups whose watch is open now (true), or was lost or refused (false). One still being opened is in neither. */
  private readonly connected = new Map<string, boolean>()
  /** Bindings whose last read the Group refused: whether the bot can answer is not known. */
  private readonly unread = new Set<GroupBotBinding>()
  /** What `presence` said when it was last told, so only a change is told. */
  private told = '[]'
  private bound: readonly GroupBotBinding[] = []

  constructor(
    private readonly deps: {
      bridge: Pick<GroupBotBridge, 'poll'>
      bindings: () => readonly GroupBotBinding[]
      groups: GroupBotRunnerClient
      timers?: { once(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
      log?: (message: string) => void
      /** Whether a bot of this computer takes messages now: not while it is paused, nor once it is deleted. */
      answers?: (mousseBotId: string) => boolean
      /** `presence` is different now. */
      onPresence?: () => void
    }
  ) {}

  /**
   * Which of this computer's Group bots can be reached: the server does not say. A bot is left out while that is not
   * known (its watch is still opening, or the client has none).
   */
  presence(): GroupBotPresence[] {
    return this.bound.flatMap((binding) => {
      const connected = this.connected.get(binding.groupId)
      const gone = this.revoked.has(binding) || this.unheld.has(binding) || this.deps.answers?.(binding.mousseBotId) === false
      if (this.stopped || (!gone && (connected === undefined || (connected && this.unread.has(binding))))) return []
      return [{ groupId: binding.groupId, botId: binding.botId, online: !gone && !!connected }]
    })
  }

  /** Tells `presence` if it is different now. Also called when a bot of this computer changed. */
  tell(): void {
    const now = JSON.stringify(this.presence())
    if (this.stopped || now === this.told) return
    this.told = now
    this.deps.onPresence?.()
  }

  private reach(groupId: string, connected: boolean) {
    this.connected.set(groupId, connected)
    this.tell()
  }

  private get timers() {
    return this.deps.timers ?? { once: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(), clear: (h: unknown) => clearTimeout(h as NodeJS.Timeout) }
  }

  private poll(binding: GroupBotBinding) {
    if (this.stopped || this.revoked.has(binding)) return
    void this.deps.bridge.poll(binding).then(
      (result) => {
        if (result === 'revoked') this.revoked.add(binding)
        // No new try is planned: it is looked at again at a new message.
        if (result === 'unheld' && !this.unheld.has(binding)) {
          this.unheld.add(binding)
          this.deps.log?.('group bot bridge: this computer no longer has the key of a bot it answers for')
        }
        if (result === 'ok') this.unheld.delete(binding)
        this.unread.delete(binding)
        this.tell()
        // A refused watch still waits for its word.
        if (!this.canWatch || this.watched.has(binding.groupId)) this.refused.delete(binding)
        if (!this.retries.get(binding)?.handle) this.retries.delete(binding)
      },
      (error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code
        this.deps.log?.(`group bot bridge: ${error instanceof Error ? error.message : 'poll failed'}${typeof code === 'string' ? ` (${code})` : ''}`)
        // A turn that goes on is a bot at work.
        if (!(error instanceof TurnUnread)) this.unread.add(binding)
        this.tell()
        this.failed(binding)
      }
    )
  }

  /** A read that failed is owed until the next word: the service makes a broken connection again and says so. */
  private failed(binding: GroupBotBinding) {
    if (!this.stopped) this.refused.add(binding)
  }

  /** The list of Groups changed: what was refused before may be allowed now. */
  wake(): void {
    for (const groupId of [...this.unsure]) void this.widen(groupId)
    for (const binding of [...this.refused]) {
      this.refused.delete(binding)
      this.connect(binding)
    }
  }

  /** Watch the binding's Group, then read what came before that, for every bot in it when the watch is new. */
  private connect(binding: GroupBotBinding) {
    void this.watch(binding).then((watch) => {
      if (watch === 'started') this.pollGroup(binding.groupId)
      // Nothing is read over a connection that is not there.
      else if (watch !== 'failed') this.poll(binding)
    })
  }

  /** Watch and read a binding again after a wait that doubles while it keeps failing. */
  private retry(binding: GroupBotBinding) {
    const last = this.retries.get(binding)
    if (this.stopped || last?.handle) return
    const ms = Math.min(last ? last.ms * 2 : RETRY_MS, LONGEST_RETRY_MS)
    const fire = () => {
      this.retries.set(binding, { ms })
      this.connect(binding)
    }
    this.retries.set(binding, { ms, handle: this.timers.once(fire, ms) ?? true })
  }

  /** Watch the binding's Group, unless it is watched already or that is not offered; or it could not be. */
  private async watch(binding: GroupBotBinding): Promise<'started' | 'none' | 'failed'> {
    const { groupId } = binding
    if (this.stopped || !this.canWatch || this.revoked.has(binding) || this.watched.has(groupId)) return 'none'
    for (;;) {
      const before = this.known.get(groupId)
      try {
        const { channelIds } = before ?? (await this.look(groupId))
        if (this.stopped || !channelIds.length || this.watched.has(groupId)) return 'none'
        this.watched.add(groupId)
        const reply = await this.open(groupId, channelIds)
        if (this.stopped) return 'started'
        // It may have ended while the client answered.
        if (this.watched.has(groupId)) this.reach(groupId, true)
        // Those from before the break may be others now.
        if (before && this.watched.has(groupId) && (reply?.revision === undefined || reply.revision !== before.revision)) await this.widen(groupId)
        return 'started'
      } catch (error) {
        this.watched.delete(groupId)
        const code = (error as { code?: unknown } | null)?.code
        if (UNREACHABLE.has(code)) {
          this.reach(groupId, false)
          this.retry(binding)
          return 'failed'
        }
        // The Group has other channels now, or refuses: these are read once.
        this.known.delete(groupId)
        if (before && !this.stopped) continue
        this.reach(groupId, false)
        this.failed(binding)
        return 'failed'
      }
    }
  }

  private async look(groupId: string) {
    const { channels, revision } = await this.deps.groups.call('groups.info', { groupId })
    const now = { channelIds: channels.map((c) => c.channelId), revision }
    this.known.set(groupId, now)
    return now
  }

  private async open(groupId: string, channelIds: string[]): Promise<GroupWatchReply | undefined> {
    const reply = (await this.deps.groups.watch({ groupId, channelIds }, this.connection, (event) => this.heard(groupId, event))) as GroupWatchReply | undefined
    // A mention there is read when something is said in a channel that is live.
    if (reply?.notLive)
      this.deps.log?.('group bot bridge: the server of a Group needs an update to say when a bot is mentioned in all of its channels')
    // Stopped while the client answered: this runner's watch is not left behind.
    if (this.stopped) this.deps.groups.unwatch(groupId, this.connection)
    return reply
  }

  /** Has a running watch take in the channels that are new since the ones it was started with were read. */
  private async widen(groupId: string) {
    this.unsure.delete(groupId)
    if (this.stopped || !this.watched.has(groupId)) return
    const before = this.known.get(groupId)
    try {
      const { channelIds } = await this.look(groupId)
      if (this.stopped || !this.watched.has(groupId) || channelIds.every((id) => before?.channelIds.includes(id))) return
      await this.open(groupId, channelIds)
      this.pollGroup(groupId)
    } catch {
      // The watch goes on with what it has.
      if (this.watched.has(groupId)) this.unsure.add(groupId)
    }
  }

  private heard(groupId: string, event: GroupWatchEvent) {
    if (event.reason === 'message') this.pollGroup(groupId)
    if (event.reason === 'revision') {
      const known = this.known.get(groupId)
      if (known) {
        const gone = event.channelsRemoved ?? []
        const channelIds = [...new Set([...known.channelIds, ...(event.channelsAdded ?? [])])].filter((id) => !gone.includes(id))
        this.known.set(groupId, { channelIds, revision: event.revision })
      }
      // Its members or bots changed: a bot refused before may be one of them now.
      this.pollGroup(groupId, true)
    }
    if (event.reason !== 'ended') return
    this.watched.delete(groupId)
    this.unsure.delete(groupId)
    this.reach(groupId, false)
    // The bot it was started for may be gone, and others still there.
    const next = this.bound.find((b) => b.groupId === groupId && !this.revoked.has(b))
    if (!next) return
    if (ENDED_FOR_GOOD.has(event.error)) {
      this.known.delete(groupId)
      this.refused.add(next)
    } else this.retry(next)
  }

  /** Every bot of this profile in that Group: they share its one watch. */
  private pollGroup(groupId: string, onlyRefused = false) {
    for (const binding of this.bound)
      if (binding.groupId === groupId && (!onlyRefused || this.refused.has(binding))) this.poll(binding)
  }

  async start(): Promise<void> {
    this.bound = this.deps.bindings()
    if (!this.bound.length) return
    const offered = await this.deps.groups.capabilities().catch(() => undefined)
    if (this.stopped || (offered && !NEEDED.every((op) => offered.includes(op)))) return
    this.canWatch = !offered || offered.includes('groups.watch')
    for (const binding of this.bound) {
      // Read at once, so a bot just added notes where its channels stand, then again for what came before the watch.
      this.poll(binding)
      if ((await this.watch(binding)) !== 'failed') this.poll(binding)
    }
  }

  stop(): void {
    this.stopped = true
    for (const { handle } of this.retries.values()) if (handle) this.timers.clear(handle)
    this.retries.clear()
    this.refused.clear()
    for (const groupId of this.watched) this.deps.groups.unwatch(groupId, this.connection)
    this.watched.clear()
    this.unsure.clear()
  }
}
