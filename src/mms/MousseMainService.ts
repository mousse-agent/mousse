import { registerUpdateRolloutMethods } from './updates/registerRollout'
import type { DaemonEndCause } from './run/types'
import { LargeReplies } from './groups/largeReplies'
import { registerResponders } from './groups/bots/registerResponders'
import { registerAccess } from './groups/access/registerAccess'
import { registerRollups } from './groups/rollups/registerRollups'
import { registerSchedules } from './groups/schedules/registerSchedules'
import { registerHandoffs } from './groups/handoffs/registerHandoffs'
import { registerSetups } from './groups/setup/registerSetups'
import { registerCreators } from './groups/creator/registerCreators'
import { registerReporting } from './groups/reporting/registerReporting'
import { registerGroupTools } from './groups/tools/registerTools'
import { registerGroupBotNotes, registerGroupCapabilities, registerGroupMethods, registerGroupWatch, registerHostedGroupMethods } from './groups/registerMethods'
import { registerGroupComputerMethods } from './groups/registerComputerGroups'
import { groupPermissionSource } from './groups/runtime/source'
import { homedir } from 'os'
import { join } from 'path'
import { MousseConfigStore } from './config/MousseConfigStore'
import { MmsProfileServices } from './MmsProfileServices'
import { removeProjectSpare } from './worktree/spareWorktree'
import type { MmsOptions } from './MmsOptions'
import type { ProviderAuthService } from './providers/ProviderAuthService'
import { DomainHandlerRegistry } from './protocol/domainRegistry'
import { acquireMmsOwnerLease, canonicalizeHome, type MmsOwnerHandle } from './ownership/MmsOwnerLease'
import { createInstallationPaths, createProfilePaths } from './profiles/paths'
import { ProfileManager } from './profiles/ProfileManager'
import { ProfileHost } from './profiles/ProfileHost'
import { moveKeysToProfiles, profileProviders } from './profiles/profileKeys'
import { startsAtLogin } from './netEngine/loginStart'
import { startupPhase } from './startup/startupTiming'
import { refuseOldProfile } from './run/db/ProfileDatabase'
import { registerProfileDomain } from './profiles/profileDomain'
import type { ProfileId } from '../shared/profiles/ids'
import { registerEditorTunnelMethods, registerNetMethods } from './net/registerMethods'
import { registerBridgeMethods } from './bridge/registerMethods'
import { removeDevice } from './bridge/routed/deviceRuns'
import { registerExtensionMethods } from './extensions/registerMethods'
import { registerPanelMethods } from './extensions/registerPanelMethods'
import { registerAgentDefinitionMethods } from './agentDefinitions/registerMethods'
import { registerPersonalBotMethods } from './bots/registerMethods'
import { registerAutomationMethods } from './automations/registerMethods'
import { registerComputerUseMethods } from './computerUse/registerMethods'
import { registerSourceControlMethods } from './sourceControl/registerMethods'
import { GitHubAccount } from './git/GitHubAccount'
import { registerSecretMethods } from './secrets/registerMethods'
import { secretShareNote } from './secrets/secretShareNote'
import { registerBugReportMethods } from './bugReports/registerMethods'
import { registerQuickActionMethods } from './quickActions/registerMethods'
import { registerWorkflowDefinitionMethods } from './workflows/registerDefinitionMethods'
import { registerWorkflowRunMethods } from './workflows/registerRunMethods'
import { registerIntegrationMethods, type IntegrationDomainRegistration } from './integrations/registerMethods'
import { registerVoiceLearningMethods } from './voiceLearning/methods'
import { registerSpeechHostMethods } from './speech/registerSpeechHostMethods'
import { registerSpeechRemoteMethods } from './speech/registerSpeechRemoteMethods'
import { registerBrowserHostMethods } from './browser/registerBrowserHostMethods'
import { registerNetEngineMethods, registerNetEngineSshServe } from './netEngine/registerMethods'
import { SshRemote } from './netEngine/ssh/remote'

export type { MmsOptions } from './MmsOptions'

/** The installation's one owner, and its default profile. Profile services acquire no lease. */
export class MousseMainService extends MmsProfileServices {
  private installationLease: MmsOwnerHandle | null
  private installationStopped = false
  private installationStopOperation?: Promise<void>
  private profileHost: ProfileHost | null = null
  /** Checks give the engines of profiles an SSH add reaches their helper (a fake one, or a test build). */
  netEngineLauncher?: (engine: import('./netEngine/NetEngineService').NetEngineService) => void
  /** B's side of Add over SSH for this installation (1b §3.4). */
  private sshRemoteNow?: SshRemote
  private integrationDomains: IntegrationDomainRegistration | null = null
  private readonly domainCleanupSubscriptions: Array<() => void> = []

  private constructor(
    config: MousseConfigStore,
    options: MmsOptions | undefined,
    owner: MmsOwnerHandle,
    profileHome: string,
    providers: ProviderAuthService,
    domains: DomainHandlerRegistry,
    installationHome: string,
    profileId: string,
    isDefault: boolean
  ) {
    super(config, options, owner, profileHome, {
      providerAuth: providers,
      domains,
      installationHome,
      personal: true,
      profileId,
      inheritProcessEnvironment: isDefault,
      includeExternalCliConfigs: isDefault
    })
    this.installationLease = owner
  }

  static async create(options?: MmsOptions): Promise<MousseMainService> {
    const home = canonicalizeHome(options?.homeDir ?? process.env.MOUSSE_HOME ?? join(homedir(), '.mousse'))
    // Installation identity only. Profile bind/switch never changes this.
    process.env.MOUSSE_HOME = home
    const owner = await startupPhase('create.ownerLease', () => acquireMmsOwnerLease(home, {
      kind: options?.ownerKind ?? (options?.headless ? 'cli' : 'gui'),
      version: options?.version ?? process.env.npm_package_version,
      build: options?.build,
      token: options?.ownerToken
    }))
    let providers: ProviderAuthService | undefined
    let service: MousseMainService | undefined
    try {
      const installation = createInstallationPaths(home)
      const manager = ProfileManager.open(installation)
      if (!manager.isInitialized()) manager.initializeFresh()

      const defaultId = manager.getDefaultProfileId()
      const defaultPaths = createProfilePaths(installation, defaultId)
      refuseOldProfile(defaultPaths.root)
      startupPhase('create.profileKeys', () => moveKeysToProfiles(installation, manager.list().map((record) => record.id), defaultId))
      const providersOf = profileProviders(installation)
      providers = providersOf(defaultPaths, true)
      await startupPhase('create.providers', () => providers!.init())
      const installationConfig = MousseConfigStore.loadInstallation(home)
      const profileConfig = MousseConfigStore.loadProfile(defaultPaths.root, installationConfig)
      const domains = new DomainHandlerRegistry()

      const providerAuth = providers
      service = startupPhase('create.services', () => new MousseMainService(
        profileConfig,
        options,
        owner,
        defaultPaths.root,
        providerAuth,
        domains,
        home,
        defaultId,
        true
      ))
      const host = new ProfileHost({
        providersOf,
        domains,
        // One installation store for every profile: the default profile already reads through it.
        installationConfig,
        options: { ...options, homeDir: home },
        configureServices: (profile) => {
          // A profile's networking switch is said in `endpoints.json`, which `mousse-helper pipe` reads.
          profile.netEngine.onSwitched = () => service!.sshEndpointsChanged()
          // A project another profile still has keeps its repository's spare worktree.
          profile.projects.onRemoved = ({ path }) => { void removeProjectSpare(home, path, host.liveServices().flatMap(({ projects }) => projects.listProjects().map((project) => project.path))) }
        },
        onProfilesChanged: () => service!.sshEndpointsChanged()
      })
      host.attachDefault(service, defaultId)
      service.profileHost = host
      startupPhase('create.domains', () => { registerProfileDomain(domains, service!); service!.registerPlatformDomains() })
      await service.initialize()
      return service
    } catch (error) {
      if (service) await service.stop()
      else { providers?.stop(); owner.release() }
      throw error
    }
  }

  override getOwnerLease(): MmsOwnerHandle | null { return this.installationLease }
  override getOwnerRecord() { return this.installationLease?.owner ?? null }

  override getInstallationHost(): ProfileHost | null {
    return this.profileHost
  }

  async getProfileServices(profileId: string): Promise<MmsProfileServices> {
    const host = this.requireHost()
    if (profileId === this.profileId || profileId === host.getDefaultProfileId()) return this
    return host.getProfileServices(profileId)
  }

  override async start(): Promise<void> {
    await super.start()
    const host = this.profileHost
    if (!host) return
    for (const record of host.manager.list()) {
      if (record.status !== 'active' || record.id === this.profileId) continue
      try {
        const services = await startupPhase(`profile.${record.id.slice(0, 8)}.open`, () => host.getProfileServices(record.id))
        await startupPhase(`profile.${record.id.slice(0, 8)}.start`, () => services.start())
      } catch (error) {
        // Whatever stopped it stops only it: it is closed again, the others start, and opening it tries again.
        console.warn(`Profile ${record.id} did not start: ${error instanceof Error ? error.message : String(error)}`)
        await host.disposeProfile(record.id).catch((failed) => console.warn(`Profile ${record.id} did not close`, failed))
      }
    }
  }

  /**
   * Called once the daemon published its readiness. The start's deferred passes, and the network engines and their
   * helpers, start now, in the background: readiness never waited for them.
   */
  afterReady(): void {
    // The start's slow passes (lifecycle recovery, the restart's runtime pass, the search index's first sweep) run now.
    if (this.profileHost) this.profileHost.startAfterReadyWork()
    else this.startAfterReadyWork()
    void this.profileHost?.startNetworkedProfiles()
    void this.sshRemote()
      ?.afterReady()
      .catch((error) => console.warn('SSH add setup did not finish', error instanceof Error ? error.message : String(error)))
  }

  /** B's side of Add over SSH: profiles, their engines and the request journal of this installation. */
  sshRemote(): SshRemote | undefined {
    const host = this.profileHost
    if (!host) return undefined
    // Profiles an SSH add made start here; the others started with the daemon.
    const made = new Set<string>()
    this.sshRemoteNow ??= new SshRemote({
      home: host.manager.getInstallationPaths().homeDir,
      profiles: () =>
        host.manager.list().map((record) => ({
          id: record.id,
          label: record.displayName,
          root: host.manager.getPaths(record.id).root,
          active: record.status === 'active'
        })),
      engine: async (id) => {
        const services = await this.getProfileServices(id)
        if (made.delete(id)) await services.start()
        this.netEngineLauncher?.(services.netEngine)
        return services.netEngine
      },
      createProfile: async (label) => {
        // A label another profile has gets a slug of its own (the label stays as the other computer typed it).
        const taken = new Set(host.manager.list().map((record) => record.slug))
        const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'profile'
        let slug = base
        for (let n = 2; taken.has(slug); n++) slug = base + '-' + n
        const id = host.manager.create({ displayName: label, slug }).id
        made.add(id)
        return id
      },
      startsAtLogin: () => startsAtLogin()
    })
    return this.sshRemoteNow
  }

  /** A profile came or went, or its networking switch changed: `endpoints.json` follows, once SSH add is set up. */
  sshEndpointsChanged(): void {
    try {
      this.sshRemoteNow?.writeEndpoints()
    } catch (error) {
      console.warn('endpoints.json was not rewritten', error instanceof Error ? error.message : String(error))
    }
  }

  /** Why the daemon is going down, for this profile and every other open one, before anything drains. */
  override noteStopCause(cause: DaemonEndCause): void {
    super.noteStopCause(cause)
    this.profileHost?.noteStopCause(cause)
  }

  override stop(options: { timeoutMs?: number } = {}): Promise<void> {
    this.beginShutdown()
    if (this.installationStopped) return Promise.resolve()
    if (this.installationStopOperation) return this.installationStopOperation
    const operation = (async () => {
      this.sshRemoteNow?.close()
      const results = await Promise.allSettled([this.profileHost?.stopAll(), super.stop(options)])
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason)
      // An unsuccessful drain still owns the installation. Releasing the lease
      // would allow a second daemon to write alongside unfinished personal work.
      if (errors.length) throw new AggregateError(errors, 'Failed to stop installation services')
      for (const unsubscribe of this.domainCleanupSubscriptions.splice(0)) unsubscribe()
      this.integrationDomains?.dispose()
      this.integrationDomains = null
      this.installationLease?.release()
      this.installationLease = null
      this.installationStopped = true
    })()
    this.installationStopOperation = operation
    void operation.catch(() => { if (this.installationStopOperation === operation) this.installationStopOperation = undefined })
    return operation
  }

  private registerPlatformDomains(): void {
    const registeredProfiles = new WeakSet<MmsProfileServices>()
    const profile = async (profileId: string): Promise<MmsProfileServices> => {
      const services = await this.getProfileServices(profileId)
      if (!registeredProfiles.has(services)) {
        services.platform.onDispose(() => this.integrationDomains?.disposeProfile(profileId))
        registeredProfiles.add(services)
      }
      return services
    }
    registerNetMethods(
      this.domains,
      async profileId => (await profile(profileId)).net,
      async profileId => {
        const services = await profile(profileId)
        return { peers: services.peers, nicknames: services.deviceNicknames, revoke: (node, running) => removeDevice(services, { node, running, remove: async () => services.net.request('bridge.revoke', { node }) }).then(() => ({ ok: true })), updateThere: (params) => services.updateThere(params), engine: { isEngine: (node) => services.netEngine.isEngine(node), accessThere: (node) => services.netEngine.accessThere(node) } }
      }
    )
    registerEditorTunnelMethods(this.domains, async profileId => (await profile(profileId)).net)
    registerNetEngineMethods(this.domains, async profileId => (await profile(profileId)).netEngine, async (profileId, removal) => removeDevice(await profile(profileId), removal))
    registerUpdateRolloutMethods(this.domains, async profileId => (await profile(profileId)).updateRollouts())
    registerNetEngineSshServe(this.domains, () => this.sshRemote())
    registerBridgeMethods(this.domains, async profileId => (await profile(profileId)).bridge)
    // Settings → Extensions and the marketplace: installs, registries, connections and settings of this profile.
    registerExtensionMethods(this.domains, async profileId => {
      const p = await profile(profileId)
      await p.extensions?.ready
      return p.extensions
    })
    // Extension side panels: sessions, views' leases, package files, media pieces and the panels' own tool calls.
    registerPanelMethods(this.domains, async profileId => {
      const p = await profile(profileId)
      await p.extensions?.ready
      return p.extensionPanels
    })
    this.domainCleanupSubscriptions.push(
      registerSpeechHostMethods(this.domains, async profileId => (await profile(profileId)).speechRelay),
      registerSpeechRemoteMethods(this.domains, async profileId => (await profile(profileId)).peers),
      registerBrowserHostMethods(this.domains, async profileId => (await profile(profileId)).browserHost)
    )
    registerVoiceLearningMethods(this.domains, async profileId => (await profile(profileId)).voiceLearning)
    const largeGroupReplies = new LargeReplies()
    const permissions = groupPermissionSource(async id => (await profile(id)).groups)
    registerGroupMethods(
      this.domains,
      async (profileId) => (await profile(profileId)).groups,
      async (profileId) => (await profile(profileId)).hostedGroups,
      async (profileId, groupId) => (await profile(profileId)).groupLeft(groupId),
      largeGroupReplies,
      permissions
    )
    registerGroupCapabilities(
      this.domains,
      async (profileId) => (await profile(profileId)).groups,
      async (profileId) => (await profile(profileId)).hostedGroups,
      permissions
    )
    registerGroupWatch(this.domains, async (profileId) => (await profile(profileId)).groups)
    registerResponders(this.domains, async (profileId) => (await profile(profileId)).computerResponders, largeGroupReplies)
    registerRollups(this.domains, async (profileId) => {
      const { channelRollups, channelSchedules } = await profile(profileId)
      return { rollups: channelRollups, schedules: channelSchedules }
    })
    registerCreators(this.domains, async (profileId) => (await profile(profileId)).groupCreators)
    registerSetups(this.domains, async (profileId) => (await profile(profileId)).groupSetups, largeGroupReplies)
    registerSchedules(this.domains, async (profileId) => (await profile(profileId)).channelSchedules)
    registerHandoffs(this.domains, async (profileId) => (await profile(profileId)).channelHandoffs)
    registerReporting(this.domains, async (profileId) => (await profile(profileId)).reportingLines)
    registerAccess(this.domains, async (profileId) => (await profile(profileId)).channelReads)
    registerGroupTools(this.domains, async (profileId) => (await profile(profileId)).channelTools)
    registerGroupBotNotes(this.domains, async (profileId) => {
      const services = await profile(profileId)
      return { localBot: (id) => services.isLocalBot(id), notes: () => services.keptGroupNotes() }
    }, largeGroupReplies)
    registerGroupComputerMethods(this.domains, async (profileId) => (await profile(profileId)).computerGroups)
    registerHostedGroupMethods(this.domains, async (profileId) => (await profile(profileId)).hostedGroups)
    // The Bot UI's methods (`bots.personal.v2`): the profile's bot engine answers them.
    registerPersonalBotMethods(this.domains, async (profileId) => (await profile(profileId)).personalBots?.service)
    // Settings → Computer use: whether Cua Driver is here, and its installer.
    registerComputerUseMethods(this.domains, async (profileId) => {
      const { orchestrator } = await profile(profileId)
      return { driver: orchestrator.computerUse(), setup: orchestrator.computerUseSetup() }
    })
    // Settings → Source control and New project's Clone: this computer's GitHub account, shared by every profile.
    let githubAccount: GitHubAccount | null = null
    registerSourceControlMethods(this.domains, () => (githubAccount ??= new GitHubAccount()))
    registerAutomationMethods(this.domains, async (profileId) => {
      const services = await profile(profileId)
      return {
        index: (viewer, signal) => viewer === 'window' ? services.automationIndexForWindow(signal) : viewer === 'computer' ? services.automationIndexForComputer() : services.automationIndex(),
        keep: (jobId, starter) => services.scheduled.keepJob(jobId, starter),
        resend: (jobId, occurrenceId, starter) => services.scheduled.resendWebhook(jobId, occurrenceId, starter),
        keys: services.automationKeys,
        drafts: {
          turnOn: (draftId, starter) => services.automationDrafts.turnOn(draftId, starter),
          discard: (draftId) => services.automationDrafts.discard(draftId),
          answered: (draftId) => services.automationDrafts.answered(draftId),
          setWho: (draftId, who) => services.automationDrafts.setWho(draftId, who)
        },
        inbox: {
          list: (viewer, signal) => viewer === 'window' ? services.automationInboxForWindow(signal) : viewer === 'computer' ? services.automationInboxForComputer() : services.automationInbox(),
          counts: (viewer, signal) => viewer === 'window' ? services.automationInboxCountsForWindow(signal) : viewer === 'computer' ? services.automationInboxCountsForComputer() : services.automationInboxCounts(),
          answer: (runId) => services.automationRunAnswer(runId),
          seen: (runId, forComputer) => services.automationRuns?.seen(runId, forComputer ? (run) => services.inboxRunShared(run) : undefined) ?? false,
          resolve: (runId) => services.automationRuns?.resolve(runId) ?? 0,
          calibrate: (runId, kind) => {
            if (!services.automationRuns) throw new Error('The automations inbox is not available in this profile.')
            return services.automationRuns.calibrate(runId, kind)
          },
          removeTuning: (noteId) => services.automationRuns?.removeTuning(noteId) ?? false
        }
      }
    })
    registerSecretMethods(this.domains, async (profileId) => {
      const services = await profile(profileId)
      return {
        requests: {
          list: (threadId) => services.secretRequests.list(threadId),
          answer: (threadId, requestId, value, keep) => services.secretRequests.answer(threadId, requestId, value, keep),
          useSaved: (threadId, requestId) => services.secretRequests.useSaved(threadId, requestId),
          decline: (threadId, requestId) => services.secretRequests.decline(threadId, requestId)
        },
        pasted: { vault: services.secretVault, homeFor: botId => {
          if (!services.personalBots) throw new Error('Bots are not available.')
          return services.personalBots.service.secretHome(botId)
        }, threadExists: threadId => Boolean(services.threads.getThread(threadId)) },
        shares: services.secretShares ? {
          share: (input, starter) => {
            const { usableIn, ...share } = services.secretShares!.share(input)
            const text = secretShareNote(share)
            const bot = share.botId ? services.personalBots?.service : undefined
            // A bot's chat keeps a quiet line the bot reads next turn, drawn as the chip there.
            // The values are kept already: a line that could not be written must not read as a failed save (a retry would share twice).
            if (share.botId && bot) {
              try { bot.postSecretShare(share.botId, share.shareId, text) }
              catch (error) { console.warn('the bot could not be told the names of shared secrets', { shareId: share.shareId, error: error instanceof Error ? error.message : String(error) }) }
            }
            // An agent thread shows the chip, and its agent (when it may use them) gets the names with its next turn.
            if (share.threadId !== usableIn || !share.botId) {
              services.orchestrator.recordSecretShare(share.threadId, share, share.botId ? undefined : { threadId: usableIn, text }, starter)
            }
            return share
          },
          list: (threadId) => services.secretShares!.list(threadId),
          revoke: (threadId, shareId) => services.secretShares!.revoke(threadId, shareId)
        } : undefined,
        list: () => services.secretVault.list(),
        delete: (name) => services.secretVault.delete(name)
      }
    })
    registerBugReportMethods(this.domains, async (profileId) => (await profile(profileId)).bugReports)
    registerQuickActionMethods(this.domains, async (profileId) => (await profile(profileId)).projects)
    registerAgentDefinitionMethods(this.domains, async (profileId, request) =>
      (await profile(profileId)).platform.agentDomain(request.method, request.params))
    registerWorkflowDefinitionMethods(this.domains, async (profileId) =>
      (await profile(profileId)).platform.workflowDefinitions)
    registerWorkflowRunMethods(this.domains, async (profileId) =>
      (await profile(profileId)).platform.workflowRuns)
    this.integrationDomains = registerIntegrationMethods(this.domains, async (profileId) => {
      const services = await profile(profileId)
      return {
        profileId, catalog: services.platform.integrations,
        mcpManager: services.mcpManager, projects: services.projects, settings: services.settings
      }
    })
    const integrationDomains = this.integrationDomains
    this.domainCleanupSubscriptions.push(
      this.domains.onConnectionClosed((id) => integrationDomains.disconnect(id)),
      this.domains.onProfileDisposed((id) => integrationDomains.disposeProfile(id))
    )
  }

  private requireHost(): ProfileHost {
    if (!this.profileHost) throw new Error('Profile host is not attached')
    return this.profileHost
  }
}

export function asProfileHost(services: MmsProfileServices): ProfileHost | null {
  return services.getInstallationHost()
}

export type { ProfileId }
