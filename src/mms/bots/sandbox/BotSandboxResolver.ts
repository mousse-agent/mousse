import type { BotCommandHold } from '../../../shared/bots/personal/subagentHold'
import { BOT_SANDBOX_RUNTIME_NAMES, type BotSandboxLaunch, type BotSandboxNetwork, type BotSandboxPolicy, type BotSandboxRuntime, type BotSandboxSetting, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'

/**
 * How a runtime runs a bot's commands in a sandbox on this computer (`HarnessDriver.botSandbox`, and Mousse's own runner
 * for background and secret commands): the one adapter each launcher gives the resolver.
 */
export interface BotSandboxSupport {
  runtime: BotSandboxRuntime
  /**
   * A real start of the sandbox here with `network`, through the launcher's own program, PATH and environment: undefined
   * when it started, else why not. Must not throw.
   */
  probe(network: BotSandboxNetwork): Promise<BotSandboxUnavailable | undefined>
  /**
   * Why it can't hold commands here at all, without starting anything (the OS, the runtime, the owner's settings for the
   * bot's own work: Codex's command rules): undefined when it might.
   */
  unsupported?(network: BotSandboxNetwork, bot?: BotSandboxBot): BotSandboxUnavailable | undefined
  /** How far a held command reaches here (for the subagent hold rule). */
  reach(network: BotSandboxNetwork): BotCommandHold
  /** Held commands can still read other files (Codex on Windows). */
  readsAll?: boolean
  /**
   * Codex: whether its hosted web search can be switched off for a bot's turn without the web, or is offered whatever the
   * bot holds (the subagent hold rule's web measure). Absent: the runtime has no hosted search.
   */
  hostedSearch?: 'off_without_web' | 'always'
  /** A key of what the probe depends on beyond the network (the program and PATH): a change probes again. */
  key: string
}

/** The bot a launch is resolved for, as a runtime's settings for its work depend on it. */
export interface BotSandboxBot {
  /** The folder its work runs in (its files folder): a runtime's project settings follow it (Codex's command rules). */
  folder?: string
}

/** What a launch is resolved for: a provider entry, or Mousse's own runner. */
export type BotSandboxTarget = { instanceId: string } | { runner: 'mousse' }

/**
 * The one resolver of a bot's command sandbox on the computer that runs it (docs/plans/bot-sandbox-setting.md). From the
 * owner's setting, the launcher's adapter, and the kind of launch, it gives exactly one `BotSandboxPolicy`, which About,
 * the chat card, the bot's system text and every launch read. Only a successful start is kept; a failed one is probed
 * again at the next turn, at a recheck and after the owner changes the setting, and a real start failure of a launch
 * (`startFailed`) drops what was kept and makes the policy unavailable until it starts again. No Mousse restart.
 */
export class BotSandboxResolver {
  /** Successful probes, by launcher key and network. */
  private readonly started = new Set<string>()
  /** The last failure of each launcher and network, kept until a probe starts it. */
  private readonly failed = new Map<string, BotSandboxUnavailable>()
  /** Probes under way, so a burst of launches starts one. */
  private readonly probing = new Map<string, Promise<BotSandboxUnavailable | undefined>>()

  constructor(private readonly deps: {
    setting(botId: string): BotSandboxSetting
    support(target: BotSandboxTarget): BotSandboxSupport | undefined
    /** The folder the bot's work runs in (`BotSandboxBot.folder`). */
    folder?(botId: string): string | undefined
  }) {}

  private keyOf(support: BotSandboxSupport, network: BotSandboxNetwork): string {
    return `${support.runtime}\u0000${support.key}\u0000${network.kind}`
  }

  /** The policy, probing the sandbox when it has not started here yet (or failed since). */
  async resolve(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch): Promise<BotSandboxPolicy> {
    const setting = this.deps.setting(botId)
    const support = this.deps.support(target)
    const early = this.decided(botId, setting, support, launch)
    if (early) return early
    const key = this.keyOf(support!, setting.network)
    if (!this.started.has(key)) {
      let probe = this.probing.get(key)
      if (!probe) {
        probe = support!.probe(setting.network).catch((error: unknown) => ({ reason: 'start_failed', provider: BOT_SANDBOX_RUNTIME_NAMES[support!.runtime], repair: 'none', detail: error instanceof Error ? error.message : String(error) }) as BotSandboxUnavailable)
        this.probing.set(key, probe)
        void probe.finally(() => this.probing.delete(key))
      }
      const outcome = await probe
      if (outcome) {
        this.failed.set(key, outcome)
        this.started.delete(key)
      } else {
        this.failed.delete(key)
        this.started.add(key)
      }
    }
    return this.resolveNow(botId, target, launch)
  }

  /**
   * The policy as it stands, without starting anything: a launcher that failed and was not probed since is unavailable;
   * one never probed is taken to start (its real start has the last word, `startFailed`).
   */
  resolveNow(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch): BotSandboxPolicy {
    const setting = this.deps.setting(botId)
    const support = this.deps.support(target)
    const early = this.decided(botId, setting, support, launch)
    if (early) return early
    const failure = this.failed.get(this.keyOf(support!, setting.network))
    if (failure) return { kind: 'unavailable', revision: setting.revision, ...failure }
    return { kind: 'held', revision: setting.revision, network: { ...setting.network }, ...(support!.readsAll ? { readsAll: true as const } : {}) }
  }

  /** Off, or a launcher with no sandbox here: decided without a probe. */
  private decided(botId: string, setting: BotSandboxSetting, support: BotSandboxSupport | undefined, _launch: BotSandboxLaunch): BotSandboxPolicy | undefined {
    if (setting.sandbox === 'off') return { kind: 'open', revision: setting.revision }
    if (!support) return { kind: 'unavailable', revision: setting.revision, reason: 'start_failed', provider: 'This provider', repair: 'none' }
    const folder = this.deps.folder?.(botId)
    const unsupported = support.unsupported?.(setting.network, folder !== undefined ? { folder } : {})
    return unsupported ? { kind: 'unavailable', revision: setting.revision, ...unsupported } : undefined
  }

  /**
   * A launch's sandbox failed to start for real (not a command's own failure): what was kept of it is dropped, and the
   * launcher reads as unavailable until a probe starts it again.
   */
  startFailed(botId: string, target: BotSandboxTarget, unavailable: BotSandboxUnavailable): void {
    const support = this.deps.support(target)
    if (!support) return
    // The owner's command rules for one bot's working folder (`command_rules`) are that bot's, not the launcher's: they
    // are read again at each resolve for the bot's own folder (`unsupported`), so another bot on the launcher never
    // reads them, and the bot itself reads them gone once they are.
    if (unavailable.reason === 'command_rules') return
    const key = this.keyOf(support, this.deps.setting(botId).network)
    this.started.delete(key)
    this.failed.set(key, unavailable)
  }

  /**
   * Whether the launcher's state here is known: decided without a probe (off, no sandbox here), or probed since the last
   * recheck. `resolveNow` reads an unprobed launcher as held, which only its real start may contradict; work waiting for
   * the sandbox must not take that as started (`BotEngine.wakeSandboxWaiters`).
   */
  probed(botId: string, target: BotSandboxTarget): boolean {
    const setting = this.deps.setting(botId)
    const support = this.deps.support(target)
    if (this.decided(botId, setting, support, 'work')) return true
    const key = this.keyOf(support!, setting.network)
    return this.started.has(key) || this.failed.has(key)
  }

  /** Forgets every success, so the next launch probes again (Install what's missing, a recheck). */
  recheck(): void {
    this.started.clear()
  }

  /** How far a held command of `target` reaches here, for the subagent hold rule; undefined for an unknown launcher. */
  reach(botId: string, target: BotSandboxTarget): BotCommandHold | undefined {
    return this.deps.support(target)?.reach(this.deps.setting(botId).network)
  }
}
