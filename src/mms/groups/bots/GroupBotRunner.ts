import type { GroupCalls, GroupMethod, GroupWatchEvent, GroupWatchInput } from '../../../shared/groups'
import type { GroupBotBinding, GroupBotBridge } from './GroupBotBridge'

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
/** A slow backstop poll, for a missed or unavailable watch. */
const BACKSTOP_MS = 5 * 60_000
/** The first wait after a failed read or a lost watch; it doubles up to the backstop. */
const RETRY_MS = 3_000
/** A watch that ended for good: the bot's owner lost the Group. */
const ENDED_FOR_GOOD = new Set<unknown>(['access_denied', 'trust_failed'])
const NEEDED = ['groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status']

/**
 * Runs the bot bridge for the profile's bound Group bots (issue #3287, D5): polls a binding when its Group reports a new
 * message (`groups.watch`), and every few minutes as a backstop. A read that fails (a bot just added, whose pass Plus
 * does not give yet) and a watch that ends are tried again within seconds, then less often: someone waits for the answer.
 * Starts nothing when the client lacks the bot ops.
 */
export class GroupBotRunner {
  private timer: unknown
  /** Its own watch name: a runner stopped while its watch still starts never drops its replacement's. */
  private readonly connection = `${CONNECTION}-${(runners += 1)}`
  private readonly watched = new Set<string>()
  /** The next try of each binding, and how long it waited. */
  private readonly retries = new Map<GroupBotBinding, { handle?: unknown; ms: number }>()
  private stopped = false
  private canWatch = false
  /** Bindings whose bot was removed: nothing more is asked for them. */
  private readonly revoked = new Set<GroupBotBinding>()
  /** Bindings whose bot has no key here: said once. */
  private readonly unheld = new Set<GroupBotBinding>()
  private bound: readonly GroupBotBinding[] = []

  constructor(
    private readonly deps: {
      bridge: Pick<GroupBotBridge, 'poll'>
      bindings: () => readonly GroupBotBinding[]
      groups: GroupBotRunnerClient
      timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void; once?(fn: () => void, ms: number): unknown }
      backstopMs?: number
      log?: (message: string) => void
    }
  ) {}

  private get timers() {
    return this.deps.timers ?? { set: (fn: () => void, ms: number) => setInterval(fn, ms).unref(), clear: (h: unknown) => clearInterval(h as NodeJS.Timeout) }
  }

  private poll(binding: GroupBotBinding) {
    if (this.stopped || this.revoked.has(binding)) return
    void this.deps.bridge.poll(binding).then(
      (result) => {
        if (result === 'revoked') this.revoked.add(binding)
        // Not tried again but by the backstop, which then asks the client only, never the server.
        if (result === 'unheld' && !this.unheld.has(binding)) {
          this.unheld.add(binding)
          this.deps.log?.('group bot bridge: this computer no longer has the key of a bot it answers for')
        }
        if (result === 'ok') this.unheld.delete(binding)
        if (!this.retries.get(binding)?.handle) this.retries.delete(binding)
      },
      (error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code
        this.deps.log?.(`group bot bridge: ${error instanceof Error ? error.message : 'poll failed'}${typeof code === 'string' ? ` (${code})` : ''}`)
        this.retry(binding)
      }
    )
  }

  /** Watch and read a binding again after a wait that doubles while it keeps failing. */
  private retry(binding: GroupBotBinding) {
    const last = this.retries.get(binding)
    if (this.stopped || last?.handle) return
    const ms = Math.min(last ? last.ms * 2 : RETRY_MS, this.deps.backstopMs ?? BACKSTOP_MS)
    const once = this.timers.once ?? ((fn: () => void, wait: number) => setTimeout(fn, wait).unref())
    const fire = () => {
      this.retries.set(binding, { ms })
      void this.watch(binding).then(() => this.poll(binding))
    }
    this.retries.set(binding, { ms, handle: once(fire, ms) ?? true })
  }

  /** Watch the binding's Group, unless it is watched already; whether it started one. A failure is left to the retries and the backstop. */
  private async watch(binding: GroupBotBinding): Promise<boolean> {
    const { groupId } = binding
    if (this.stopped || !this.canWatch || this.revoked.has(binding) || this.watched.has(groupId)) return false
    try {
      const info = await this.deps.groups.call('groups.info', { groupId })
      const channelIds = info.channels.map((c) => c.channelId).slice(0, 8)
      if (this.stopped || !channelIds.length || this.watched.has(groupId)) return false
      this.watched.add(groupId)
      await this.deps.groups.watch({ groupId, channelIds }, this.connection, (event) => {
        if (event.reason === 'message') this.pollGroup(groupId)
        if (event.reason !== 'ended') return
        this.watched.delete(groupId)
        if (!ENDED_FOR_GOOD.has(event.error)) this.retry(binding)
      })
      // Stopped while the client answered: this runner's watch is not left behind.
      if (this.stopped) this.deps.groups.unwatch(groupId, this.connection)
      return !this.stopped
    } catch {
      this.watched.delete(groupId)
      return false
    }
  }

  /** Every bot of this profile in that Group: they share its one watch. */
  private pollGroup(groupId: string) {
    for (const binding of this.bound) if (binding.groupId === groupId) this.poll(binding)
  }

  private pollAll() {
    for (const binding of this.bound) {
      this.poll(binding)
      if (!this.watched.has(binding.groupId)) void this.watch(binding).then((started) => started && this.poll(binding))
    }
  }

  async start(): Promise<void> {
    this.bound = this.deps.bindings()
    this.timer = this.timers.set(() => this.pollAll(), this.deps.backstopMs ?? BACKSTOP_MS)
    if (!this.bound.length) return
    const offered = await this.deps.groups.capabilities().catch(() => undefined)
    if (this.stopped || (offered && !NEEDED.every((op) => offered.includes(op)))) return
    this.canWatch = !offered || offered.includes('groups.watch')
    for (const binding of this.bound) {
      // Read at once, so a bot just added notes where its channels stand, then again for what came before the watch.
      this.poll(binding)
      await this.watch(binding)
      this.poll(binding)
    }
  }

  stop(): void {
    this.stopped = true
    this.timers.clear(this.timer)
    for (const { handle } of this.retries.values()) if (handle) clearTimeout(handle as NodeJS.Timeout)
    this.retries.clear()
    for (const groupId of this.watched) this.deps.groups.unwatch(groupId, this.connection)
    this.watched.clear()
  }
}
