import type { BotCommandHold } from '../../../shared/bots/personal/subagentHold'
import { BOT_SANDBOX_RUNTIME_NAMES, botSandboxAllowanceOf, type BotSandboxGivenNetwork, type BotSandboxLaunch, type BotSandboxNetwork, type BotSandboxNetworkKind, type BotSandboxPolicy, type BotSandboxRuntime, type BotSandboxSetting, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'

/**
 * How a runtime runs a bot's commands in a sandbox on this computer (`HarnessDriver.botSandbox`, and Mousse's own runner
 * for background and secret commands): the one adapter each launcher gives the resolver.
 */
export interface BotSandboxSupport {
  runtime: BotSandboxRuntime
  /**
   * The networks it gives held commands (`gives`), and which of them a saved `open` means here (`open`). For any other
   * choice the resolver takes Mousse's runner (`stand`), or is unavailable (`network_mode`) where that can't give it
   * either; it hands the probe, `reach` and the launch only what the launcher gives.
   */
  networks: { gives: readonly BotSandboxNetworkKind[]; open: Exclude<BotSandboxNetworkKind, 'blocked'> }
  /**
   * A real start of the sandbox here with `network`, through the launcher's own program, PATH and environment: undefined
   * when it started, else why not. Must not throw.
   */
  probe(network: BotSandboxGivenNetwork): Promise<BotSandboxUnavailable | undefined>
  /**
   * Why it can't hold commands here at all, without starting anything (the OS, the runtime, the owner's settings for the
   * bot's own work: Codex's command rules): undefined when it might.
   */
  unsupported?(network: BotSandboxGivenNetwork, bot?: BotSandboxBot): BotSandboxUnavailable | undefined
  /** How far a held command reaches here (for the subagent hold rule). */
  reach(network: BotSandboxGivenNetwork): BotCommandHold
  /** Held commands can still read other files (Codex on Windows). */
  readsAll?: boolean
  /**
   * Codex: whether its hosted web search can be switched off for a bot's turn without the web, or is offered whatever the
   * bot holds (the subagent hold rule's web measure). Absent: the runtime has no hosted search.
   */
  hostedSearch?: 'off_without_web' | 'always'
  /** A key of what the probe depends on beyond the network (the program and PATH): a change probes again. */
  key: string
  /**
   * The runtime offers a bot no command tool at all (`HarnessDriver.botWithheldTools` withholds `shell`): nothing of its
   * own runs a command, so there is nothing to start, and its commands reach nothing. The bot's commands run on Mousse's
   * runner, which has its own sandbox.
   */
  noCommands?: true
}

/**
 * The sandbox of a runtime that offers a bot no command tool (OpenCode): it starts with any network, since no command of
 * its own runs in it, and nothing it runs reaches anywhere. With the sandbox on, the bot's work is never held back for it.
 */
export function noCommandsBotSandbox(runtime: BotSandboxRuntime): BotSandboxSupport {
  return {
    runtime,
    networks: { gives: ['blocked', 'public', 'direct'], open: 'direct' },
    key: 'no-commands',
    probe: async () => undefined,
    reach: () => ({ reads: 0, writes: 0, network: false }),
    noCommands: true
  }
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
 * the chat card, the bot's system text and every launch read. A provider that can't hold commands with the chosen network
 * itself has them held by Mousse's runner (`stand`), so each choice means the same on every provider. Only a successful
 * start is kept; a failed one is probed again at the next turn, at a recheck and after the owner changes the setting, and
 * a real start failure of a launch (`startFailed`) drops what was kept and makes the policy unavailable until it starts
 * again. No Mousse restart.
 */
export class BotSandboxResolver {
  /** Successful probes, by launcher key and network. */
  private readonly started = new Set<string>()
  /** The last failure of each launcher and network, kept until a probe starts it. */
  private readonly failed = new Map<string, BotSandboxUnavailable>()
  /** The launchers and networks whose last probe did not start: a provider's here is held by Mousse's runner (`stand`). */
  private readonly refused = new Set<string>()
  /** Probes under way, so a burst of launches starts one. */
  private readonly probing = new Map<string, Promise<BotSandboxUnavailable | undefined>>()

  constructor(private readonly deps: {
    setting(botId: string): BotSandboxSetting
    support(target: BotSandboxTarget): BotSandboxSupport | undefined
    /** The folder the bot's work runs in (`BotSandboxBot.folder`). */
    folder?(botId: string): string | undefined
  }) {}

  /**
   * The launcher that holds the commands of `target`: a provider entry's own sandbox where it gives the chosen network,
   * else Mousse's runner (`runner`), on the computers the runner has a sandbox for. A provider's sandbox whose probe did
   * not start here is held by the runner too, unless the runner can't start either: then it stays the provider's, with its
   * card and Repair. Decided without starting anything.
   */
  private stand(botId: string, target: BotSandboxTarget, override?: BotSandboxGivenNetwork): { support: BotSandboxSupport | undefined; runner?: true } {
    const support = this.deps.support(target)
    const setting = this.deps.setting(botId)
    if ('runner' in target || !support || setting.sandbox === 'off') return { support }
    const refused = (launcher: BotSandboxSupport) => this.refused.has(this.keyOf(launcher, override ?? givenNetwork(setting.network, launcher)))
    const cannot = this.cannotHold(botId, setting, support, override)
    if (!cannot && !refused(support)) return { support }
    const runner = this.deps.support({ runner: 'mousse' })
    if (!runner) return { support }
    const runnerCannot = this.cannotHold(botId, setting, runner, override)
    return (cannot ? runnerCannot?.reason !== 'unsupported_os' : !runnerCannot && !refused(runner)) ? { support: runner, runner: true } : { support }
  }

  /** The launcher whose sandbox `target`'s commands run in now, as its card and waiting work name it (`stand`). */
  launcher(botId: string, target: BotSandboxTarget): BotSandboxTarget {
    return this.stand(botId, target).runner ? { runner: 'mousse' } : target
  }

  private keyOf(support: BotSandboxSupport, network: BotSandboxGivenNetwork): string {
    return `${support.runtime}\u0000${support.key}\u0000${network.kind}`
  }

  /**
   * The policy, probing the sandbox when it has not started here yet (or failed since). A background command the runner
   * can't hold gets what the owner keeps allowing for that reason (`allowed`).
   */
  async resolve(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch): Promise<BotSandboxPolicy> {
    const policy = await this.resolveWith(botId, target, launch)
    const allowance = this.allowanceFor(botId, target, launch, policy)
    if (!allowance) return policy
    if (allowance.access === 'outside') return { kind: 'open', revision: policy.revision, allowance: allowance.id }
    const direct = await this.resolveWith(botId, target, launch, { kind: 'direct' })
    // The owner may have changed the setting, or removed the allowance, while it was probed: what holds now decides.
    const now = this.deps.setting(botId)
    if (now.revision !== policy.revision || !now.allowances?.some((kept) => kept.id === allowance.id)) return this.resolveNow(botId, target, launch)
    return direct.kind === 'held' ? { ...direct, allowance: allowance.id } : policy
  }

  /**
   * What the owner keeps allowing (`BotSandboxAllowance`) that covers `policy`: only a background command's on Mousse's
   * runner, while it is unavailable for the allowance's own reason; the sandbox must still be on.
   */
  private allowanceFor(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch, policy: BotSandboxPolicy) {
    if (policy.kind !== 'unavailable' || launch !== 'watcher' || !('runner' in target)) return undefined
    const support = this.deps.support(target)
    if (support?.runtime !== 'mousse') return undefined
    const setting = this.deps.setting(botId)
    if (setting.sandbox !== 'on' || setting.revision !== policy.revision) return undefined
    const allowance = botSandboxAllowanceOf(setting.allowances, policy)
    // Direct in place of a network the runner can't give, only where it gives Direct.
    if (allowance?.access === 'direct' && !support.networks.gives.includes('direct')) return undefined
    return allowance
  }

  /** `resolve` without the owner's allowances; `network` in place of the one the setting gives. */
  private async resolveWith(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch, override?: BotSandboxGivenNetwork): Promise<BotSandboxPolicy> {
    const setting = this.deps.setting(botId)
    const { support, runner } = this.stand(botId, target, override)
    const early = this.decided(botId, setting, support, override)
    if (early) return early
    const network = override ?? givenNetwork(setting.network, support!)
    const key = this.keyOf(support!, network)
    if (!this.started.has(key)) {
      let probe = this.probing.get(key)
      if (!probe) {
        probe = support!.probe(network).catch((error: unknown) => ({ reason: 'start_failed', provider: BOT_SANDBOX_RUNTIME_NAMES[support!.runtime], repair: 'none', detail: error instanceof Error ? error.message : String(error) }) as BotSandboxUnavailable)
        this.probing.set(key, probe)
        void probe.finally(() => this.probing.delete(key))
      }
      const outcome = await probe
      if (outcome) {
        this.failed.set(key, outcome)
        this.refused.add(key)
        this.started.delete(key)
        // A provider's that did not start: the runner's turn.
        if (!runner && this.stand(botId, target, override).runner) return this.resolveWith(botId, target, launch, override)
      } else {
        this.failed.delete(key)
        this.refused.delete(key)
        this.started.add(key)
      }
    }
    return this.resolveNowWith(botId, target, launch, override)
  }

  /**
   * The policy as it stands, without starting anything: a launcher that failed and was not probed since is unavailable;
   * one never probed is taken to start (its real start has the last word, `startFailed`).
   */
  resolveNow(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch): BotSandboxPolicy {
    const policy = this.resolveNowWith(botId, target, launch)
    const allowance = this.allowanceFor(botId, target, launch, policy)
    if (!allowance) return policy
    if (allowance.access === 'outside') return { kind: 'open', revision: policy.revision, allowance: allowance.id }
    const direct = this.resolveNowWith(botId, target, launch, { kind: 'direct' })
    return direct.kind === 'held' ? { ...direct, allowance: allowance.id } : policy
  }

  private resolveNowWith(botId: string, target: BotSandboxTarget, launch: BotSandboxLaunch, override?: BotSandboxGivenNetwork): BotSandboxPolicy {
    const setting = this.deps.setting(botId)
    const { support, runner } = this.stand(botId, target, override)
    const early = this.decided(botId, setting, support, override)
    if (early) return early
    const network = override ?? givenNetwork(setting.network, support!)
    const failure = this.failed.get(this.keyOf(support!, network))
    if (failure) return { kind: 'unavailable', revision: setting.revision, ...failure }
    return { kind: 'held', revision: setting.revision, network, ...(support!.readsAll ? { readsAll: true as const } : {}), ...(runner ? { runner } : {}) }
  }

  /** Off, a launcher with no sandbox here, or a network it can't give: decided without a probe. */
  private decided(botId: string, setting: BotSandboxSetting, support: BotSandboxSupport | undefined, override?: BotSandboxGivenNetwork): BotSandboxPolicy | undefined {
    if (setting.sandbox === 'off') return { kind: 'open', revision: setting.revision }
    if (!support) return { kind: 'unavailable', revision: setting.revision, reason: 'start_failed', provider: 'This provider', repair: 'none' }
    const cannot = this.cannotHold(botId, setting, support, override)
    return cannot && { kind: 'unavailable', revision: setting.revision, ...cannot }
  }

  /** Why `support` can't hold the bot's commands with the chosen network here, whatever it starts: undefined when it may. */
  private cannotHold(botId: string, setting: BotSandboxSetting, support: BotSandboxSupport, override?: BotSandboxGivenNetwork): BotSandboxUnavailable | undefined {
    const folder = this.deps.folder?.(botId)
    const network = override ?? givenNetwork(setting.network, support)
    const unsupported = support.unsupported?.(network, folder !== undefined ? { folder } : {})
    if (unsupported) return unsupported
    // Never a wider or narrower network in place of the one chosen.
    return support.networks.gives.includes(network.kind) ? undefined
      : { reason: 'network_mode', provider: BOT_SANDBOX_RUNTIME_NAMES[support.runtime], network: network.kind, repair: 'none' }
  }

  /**
   * A launch's sandbox failed to start for real (not a command's own failure): what was kept of it is dropped, and the
   * launcher reads as unavailable until a probe starts it again.
   */
  startFailed(botId: string, target: BotSandboxTarget, unavailable: BotSandboxUnavailable): void {
    const { support } = this.stand(botId, target)
    if (!support) return
    // The owner's command rules for one bot's working folder (`command_rules`) are that bot's, not the launcher's: they
    // are read again at each resolve for the bot's own folder (`unsupported`), so another bot on the launcher never
    // reads them, and the bot itself reads them gone once they are.
    if (unavailable.reason === 'command_rules') return
    const key = this.keyOf(support, givenNetwork(this.deps.setting(botId).network, support))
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
    const { support } = this.stand(botId, target)
    if (this.decided(botId, setting, support)) return true
    const key = this.keyOf(support!, givenNetwork(setting.network, support!))
    return this.started.has(key) || this.failed.has(key)
  }

  /** Forgets every success, so the next launch probes again (Install what's missing, a recheck). */
  recheck(): void {
    this.started.clear()
  }

  /** How far a held command of `target` reaches here, for the subagent hold rule; undefined for an unknown launcher. */
  reach(botId: string, target: BotSandboxTarget): BotCommandHold | undefined {
    const { support } = this.stand(botId, target)
    return support?.reach(givenNetwork(this.deps.setting(botId).network, support))
  }
}

/** The network `support` is asked to give for the owner's choice: a saved `open` is what it meant there. */
export function givenNetwork(network: BotSandboxNetwork, support: Pick<BotSandboxSupport, 'networks'>): BotSandboxGivenNetwork {
  return { kind: network.kind === 'open' ? support.networks.open : network.kind }
}
