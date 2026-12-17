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
/** A slow backstop poll, for a missed or unavailable watch. */
const BACKSTOP_MS = 5 * 60_000
const NEEDED = ['groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status']

/**
 * Runs the bot bridge for the profile's bound Group bots (issue #3287, D5): polls a binding when its Group reports a new
 * message (`groups.watch`), and every few minutes as a backstop. Starts nothing when the client lacks the bot ops.
 */
export class GroupBotRunner {
  private timer: unknown
  private watched: string[] = []
  private stopped = false

  constructor(
    private readonly deps: {
      bridge: Pick<GroupBotBridge, 'poll'>
      bindings: () => readonly GroupBotBinding[]
      groups: GroupBotRunnerClient
      timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }
      backstopMs?: number
      log?: (message: string) => void
    }
  ) {}

  private get timers() {
    return this.deps.timers ?? { set: (fn: () => void, ms: number) => setInterval(fn, ms).unref(), clear: (h: unknown) => clearInterval(h as NodeJS.Timeout) }
  }

  private poll(binding: GroupBotBinding) {
    if (this.stopped) return
    void this.deps.bridge.poll(binding).catch((error: unknown) => {
      this.deps.log?.(`group bot bridge: ${error instanceof Error ? error.message : 'poll failed'}`)
    })
  }

  private pollAll() {
    for (const binding of this.deps.bindings()) this.poll(binding)
  }

  async start(): Promise<void> {
    this.timer = this.timers.set(() => this.pollAll(), this.deps.backstopMs ?? BACKSTOP_MS)
    const bindings = this.deps.bindings()
    if (!bindings.length) return
    const offered = await this.deps.groups.capabilities().catch(() => [] as readonly string[])
    if (this.stopped || !NEEDED.every((op) => offered.includes(op))) return
    for (const binding of bindings) {
      if (offered.includes('groups.watch')) {
        try {
          const info = await this.deps.groups.call('groups.info', { groupId: binding.groupId })
          const channelIds = info.channels.map((c) => c.channelId).slice(0, 8)
          if (channelIds.length) {
            await this.deps.groups.watch({ groupId: binding.groupId, channelIds }, CONNECTION, (event) => {
              if (event.reason === 'message') this.poll(binding)
            })
            this.watched.push(binding.groupId)
          }
        } catch {
          // The backstop still polls it.
        }
      }
      this.poll(binding)
    }
  }

  stop(): void {
    this.stopped = true
    this.timers.clear(this.timer)
    for (const groupId of this.watched) this.deps.groups.unwatch(groupId, CONNECTION)
    this.watched = []
  }
}
