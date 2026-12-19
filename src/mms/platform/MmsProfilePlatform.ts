import { createChatBrowserRuntime } from '../chats/resources/createChatBrowserRuntime'
import { vaultSignInSecrets } from '../secrets/signInSecrets'
import type { OwnedWorkEntry } from '../execution/OwnedWorkBarrier'
import { AgentChatService } from '../chats/AgentChatService'
import { createMmsChatResourceService } from '../chats/resources/createMmsChatResourceService'
import type { ChatResourceService } from '../chats/resources/ChatResourceService'
import { AgentDefinitionRegistry, AgentResolver, StaticAgentIntegrationLookup } from '../agentDefinitions'
import type { AgentDefinitionDomainServices } from '../agentDefinitions/registerMethods'
import type { AgentDefinitionMethod } from '../../shared/agentPlatform'
import type { AgentRuntimeKind } from '../../shared/agents/types'
import { MOUSSE_BUILTIN_TOOLS } from '../../shared/integrations'
import type { IntegrationActor } from '../../shared/integrations/actor'
import { IntegrationCatalog } from '../integrations/catalog/IntegrationCatalog'
import { SkillLifecycleService } from '../integrations/skills/SkillLifecycleService'
import { McpLifecycleService } from '../integrations/mcp/McpLifecycleService'
import { WorkflowRegistry } from '../workflows/registry/WorkflowRegistry'
import { WorkflowInvocationResolver } from '../workflows/commands/WorkflowInvocationResolver'
import type { MmsProfileServices } from '../MmsProfileServices'
import { SharedAgentModelLookup } from './SharedAgentModelLookup'
import { definitionCheckIssues } from '../agentDefinitions/definitionRuntime'
import { MmsWorkflowCoordinator } from './MmsWorkflowCoordinator'
import { MmsWorkflowChatBridge } from './MmsWorkflowChatBridge'
import { MmsWorkflowIntegrations } from './MmsWorkflowIntegrations'
import { MmsWorkflowTools } from './MmsWorkflowTools'
import { MmsWorkflowAgents } from './MmsWorkflowAgents'
import { MmsWorkflowBrowser } from './MmsWorkflowBrowser'
import { mergeWorkflowAgentPreparation } from '../../shared/workflows/agentExecutionBindings'
import { MmsAgentExecutionService } from './MmsAgentExecutionService'
import { createScheduledAgentRunner } from '../automations/scheduledAgent'
import type { ScheduledAgentRunner } from '../orchestrator/OrchestratorService'
import { join } from 'node:path'
import { BrowserArtifactService } from '../browser/BrowserArtifactService'
import { MmsBrowserService, type MmsBrowserServiceOptions } from '../browser/MmsBrowserService'
import { readSessionStates, type SessionState } from '../browser/automation/BrowserSessionManager'
import type { AttachedCommandDispatchPort } from '../browser/AttachedBrowserConnectionBackend'

export interface MmsBrowserPlatformConfig {
  installationBrowserRoot: string
  workerModulePath?: string
  admitManagedLaunch?: () => Promise<{ release(): void }>
}

/** Personal platform services live exactly as long as their owning profile runtime. */
export class MmsProfilePlatform {
  readonly agentDefinitions: AgentDefinitionRegistry
  readonly workflowDefinitions: WorkflowRegistry
  readonly integrations: IntegrationCatalog
  readonly workflowInvocation: WorkflowInvocationResolver
  readonly workflowRuns: MmsWorkflowCoordinator
  readonly workflowChat: MmsWorkflowChatBridge
  readonly workflowIntegrations: MmsWorkflowIntegrations
  readonly workflowTools: MmsWorkflowTools
  readonly workflowAgents: MmsWorkflowAgents
  readonly workflowBrowser: MmsWorkflowBrowser
  readonly chats: AgentChatService
  readonly chatResources: ChatResourceService
  readonly agentRuns: MmsAgentExecutionService
  readonly scheduledAgentRunner: ScheduledAgentRunner
  readonly browserArtifacts: BrowserArtifactService
  readonly workerArtifactRoot: string
  private browserAssembly?: MmsBrowserService
  private commandRouter?: AttachedCommandDispatchPort
  private browserConfig?: MmsBrowserPlatformConfig
  /** Callers of `whenBrowser` waiting for the browser composition to be created. */
  private readonly browserWaiters: Array<(browser: MmsBrowserService) => void> = []
  private readonly models: SharedAgentModelLookup
  private readonly disposers = new Set<() => void | Promise<void>>()
  private disposed = false
  private disposeOperation?: Promise<void>

  constructor(private readonly services: MmsProfileServices) {
    const { profileId, integrationContext: { profileRoot } } = services
    this.agentDefinitions = new AgentDefinitionRegistry({ profileId, profileRoot })
    this.workflowDefinitions = new WorkflowRegistry({ profileId, profileRoot })
    this.integrations = new IntegrationCatalog(
      services.skillsRegistry, services.mcpRegistry, services.mcpManager, services.settings,
      new SkillLifecycleService(services.skillsRegistry, services.integrationContext),
      new McpLifecycleService(services.mcpRegistry, services.mcpManager, services.integrationContext)
    )
    this.models = new SharedAgentModelLookup(() => services.harness)
    this.chats = new AgentChatService({ services, registry: this.agentDefinitions,
      resolverFor: async (runtimeKind, projectPath) => new AgentResolver({ registry: this.agentDefinitions, modelLookup: this.models,
        integrationLookup: await this.integrationLookup(runtimeKind, projectPath) }) })
    // A scheduled job whose Who is a saved agent runs it through the same resolver the chats use. The profile hands
    // it to the orchestrator once that exists.
    this.scheduledAgentRunner = createScheduledAgentRunner({ services, registry: this.agentDefinitions,
      resolverFor: async (runtimeKind, projectPath) => new AgentResolver({ registry: this.agentDefinitions, modelLookup: this.models,
        integrationLookup: await this.integrationLookup(runtimeKind, projectPath) }) })
    this.chatResources = createMmsChatResourceService(services, (groupId) => this.chats.resourceBinding(groupId))
    this.chats.setBrowserRuntime(createChatBrowserRuntime(services, (execution) => this.chats.assertBrowserExecution(execution), this.chatResources))
    this.onDispose(() => this.chats.dispose())
    this.onDispose(() => this.chatResources.dispose())
    this.agentRuns = new MmsAgentExecutionService(services)
    this.onDispose(() => this.agentRuns.dispose())
    this.workerArtifactRoot = join(profileRoot, 'browser', 'worker-artifacts')
    this.browserArtifacts = new BrowserArtifactService({ profileId, profileRoot, workerArtifactRoot: this.workerArtifactRoot })
    this.workflowInvocation = new WorkflowInvocationResolver(this.workflowDefinitions,
      async () => new Set((await this.integrations.effectiveForActor({ kind: 'main' })).skills.map((skill) => skill.name)))
    this.workflowIntegrations = new MmsWorkflowIntegrations(services, async (context) => (await this.workflowRuns.runtime.get(context.runId!, { profileId })).manifest)
    this.workflowTools = new MmsWorkflowTools(services, async (context) => (await this.workflowRuns.runtime.get(context.runId!, { profileId })).manifest)
    this.workflowAgents = new MmsWorkflowAgents(services, async (context) => (await this.workflowRuns.runtime.get(context.runId!, { profileId })).manifest)
    this.workflowBrowser = new MmsWorkflowBrowser(services, () => this.browser,
      async (context) => this.workflowRuns.runtime.get(context.runId!, { profileId }))
    this.workflowRuns = new MmsWorkflowCoordinator({ profileId, profileRoot, registry: this.workflowDefinitions,
      // A run started from the Library or the CLI is held to its thread's mode, else the profile default (#338).
      defaultPermissionMode: (threadId) => services.orchestrator.scheduledCreatorCeiling(threadId),
      incognitoThread: (threadId) => services.orchestrator.isIncognito(threadId),
      threads: services.threads, projects: services.projects,
      adapters: { agent: this.workflowAgents.agent, tool: this.workflowTools.adapter, mcp: this.workflowIntegrations.mcp, skill: this.workflowIntegrations.skill, browser: this.workflowBrowser.adapter },
      prepareExecution: async (request, record) => {
        const prepared = await this.workflowIntegrations.prepare(request, record)
        const tools = this.workflowTools.prepare(request, record, prepared.installationPolicy)
        const base = { ...prepared, installationPolicy: this.workflowBrowser.prepare(request, record, tools) }
        return mergeWorkflowAgentPreparation(base, await this.workflowAgents.prepare(request, record))
      },
      prepareChildAdmission: async (request, parent, child) => {
        const prepared = this.workflowIntegrations.prepareChildAdmission(request, parent, child)
        const agents = await this.workflowAgents.prepareInherited({ parent: parent.executionBindings?.agents ?? { requestId: parent.requestId ?? '' }, request, record: child })
        // Child preparation only adds the inherited pins. Its policy remains the
        // narrowed parent policy; helper grant unions are for top-level admission.
        return { ...prepared, executionBindings: { ...prepared.executionBindings, agents: agents.bindings } }
      },
      onError: (runId, error) => services.events.broadcast('workflow-runs:error', { profileId, runId, message: error instanceof Error ? error.message : String(error) }) })
    this.onDispose(() => this.workflowRuns.dispose())
    this.onDispose(() => this.workflowIntegrations.dispose())
    this.onDispose(() => this.workflowTools.dispose())
    this.onDispose(() => this.workflowAgents.dispose())
    this.onDispose(() => this.workflowBrowser.dispose())
    this.workflowChat = new MmsWorkflowChatBridge({ profileId, profileRoot, threads: services.threads, resolver: this.workflowInvocation, runs: this.workflowRuns,
      cancelled: (invocationId) => services.runEngine.queue.workflowCancelled(invocationId),
      skillMode: async (name) => {
        const skills = (await this.integrations.effectiveForActor({ kind: 'main' })).skills.filter((skill) => skill.name === name)
        return skills.length === 1 ? { type: 'skill', skillId: skills[0].id } : undefined
      } })
  }

  /** Registration cleanup happens before MCP shutdown and before profile deletion. */
  onDispose(dispose: () => void | Promise<void>): void {
    this.assertActive()
    this.disposers.add(dispose)
  }

  /** Root injects the installation-global reverse-command router after construction. */
  setBrowserCommandRouter(router: AttachedCommandDispatchPort | undefined): void {
    this.commandRouter = router
    this.browserAssembly?.setCommandRouter(router)
  }

  /** Root injects installation-shared browser binaries / worker module. No download happens here. */
  configureBrowser(config: MmsBrowserPlatformConfig): void {
    if (!this.browserAssembly) this.browserConfig = config
  }

  /**
   * Calls `use` with the browser composition once it exists (now, when it already does), without creating it: creating
   * it ends `configureBrowser`, so the profile's own construction must not.
   */
  whenBrowser(use: (browser: MmsBrowserService) => void): void {
    if (this.browserAssembly) use(this.browserAssembly)
    else this.browserWaiters.push(use)
  }

  /**
   * Lazy per-profile browser composition. Construction does not start Chromium
   * or the managed worker. Reuses `browserArtifacts` rather than a second store.
   */
  get browser(): MmsBrowserService {
    this.assertActive()
    return this.ensureBrowser()
  }

  /** Close platform-owned run admission synchronously before profile drain awaits. */
  beginShutdown(): void {
    this.disposed = true
    this.chats.beginShutdown()
    this.chatResources.beginShutdown()
    this.agentRuns.beginShutdown()
    this.browserAssembly?.beginShutdown()
    this.browserArtifacts.beginShutdown()
  }

  getActiveCount(): number {
    return this.chatResources.getActiveCount() + this.chats.getActiveCount() + this.agentRuns.getActiveCount() + (this.browserAssembly?.getActiveCount() ?? 0) + this.browserArtifacts.getActiveCount()
  }

  /**
   * The work `getActiveCount` counts, each with the threads it belongs to. The browser's own processes and commands are
   * counted as the profile's (`scope: null`): they are not tracked by thread.
   */
  getActiveWork(): OwnedWorkEntry[] {
    const browser = Array.from({ length: this.browserAssembly?.getActiveCount() ?? 0 }, (): OwnedWorkEntry => ({ label: 'browser', scope: null }))
    return [...this.chatResources.getActiveWork(), ...this.chats.getActiveWork(), ...this.agentRuns.getActiveWork(), ...browser, ...this.browserArtifacts.getActiveWork()]
  }

  /**
   * Browser sessions with whether each is still open and its thread. Storage cleanup leaves the captures of
   * an open session alone. It does not build the browser composition (which would end `configureBrowser`):
   * before that exists, the persisted inventory gives the same answer.
   */
  browserSessionStates(staleBefore?: number): Map<string, SessionState> {
    if (this.browserAssembly) return this.browserAssembly.sessions.sessionStates(staleBefore)
    const { profileId, integrationContext: { profileRoot } } = this.services
    return readSessionStates(profileRoot, profileId, staleBefore)
  }

  getManagedBrowserActiveCount(): number {
    return this.browserAssembly?.getManagedActiveCount() ?? 0
  }

  dispose(): Promise<void> {
    this.beginShutdown()
    if (this.disposeOperation) return this.disposeOperation
    const operation = (async () => {
      const errors: unknown[] = []
      // Backends and session work settle before the artifact owner. Failed
      // attached closes stay unproven; empty transport counts are not guest proof.
      if (this.browserAssembly) {
        try { await this.browserAssembly.dispose() }
        catch (error) { errors.push(error) }
      }
      const results = await Promise.allSettled([...this.disposers].map(async (dispose) => {
        await dispose()
        this.disposers.delete(dispose)
      }))
      errors.push(...results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason))
      if (errors.length) throw new AggregateError(errors, 'Failed to dispose profile platform services')
      await this.browserArtifacts.dispose()
    })()
    this.disposeOperation = operation
    void operation.catch(() => { if (this.disposeOperation === operation) this.disposeOperation = undefined })
    return operation
  }

  /** A run ended: the browser composition, when it exists, lets go of what the run held (`MmsBrowserService.runEnded`). */
  browserRunEnded(runId: string, threadId: string, options: { stopped?: boolean } = {}): void {
    void this.browserAssembly?.runEnded(runId, threadId, options).catch(() => undefined)
  }

  /** A run of `threadId` paused: the browser sessions it took from its parent go back (`BrowserSessionManager.releaseLoans`). */
  browserLoansEnd(threadId: string): void {
    this.browserAssembly?.sessions.releaseLoans(threadId)
  }

  private ensureBrowser(): MmsBrowserService {
    if (this.browserAssembly) return this.browserAssembly
    const { profileId, integrationContext: { profileRoot } } = this.services
    const installationBrowserRoot = this.browserConfig?.installationBrowserRoot ?? join(this.services.getHomeDir(), 'browser-binaries')
    this.browserAssembly = new MmsBrowserService({
      profileId,
      profileRoot,
      workerArtifactRoot: this.workerArtifactRoot,
      artifacts: this.browserArtifacts,
      installationBrowserRoot,
      workerModulePath: this.browserConfig?.workerModulePath,
      admitManagedLaunch: this.browserConfig?.admitManagedLaunch,
      threadExists: (threadId) => Boolean(this.services.threads.getThread(threadId)),
      isBotHomeThread: (threadId) => this.services.isBotHomeThread?.(threadId) ?? false,
      // A Mousse subagent may take its direct parent's browser session (`browser_tabs` take).
      helperParent: (threadId) => {
        const thread = this.services.threads.getThread(threadId)
        return thread?.lineage?.relationship === 'subagent' ? { parentThreadId: thread.lineage.parentThreadId, title: thread.name } : undefined
      },
      commandRouter: this.commandRouter,
      signInSecrets: vaultSignInSecrets(() => this.services.secretVault),
      ...hostBrowserPilotFromEnv(process.env)
    })
    for (const use of this.browserWaiters.splice(0)) use(this.browserAssembly)
    return this.browserAssembly
  }

  async agentDomain(method: AgentDefinitionMethod, params: Readonly<Record<string, unknown>>): Promise<AgentDefinitionDomainServices> {
    this.assertActive()
    let integrationLookup = new StaticAgentIntegrationLookup()
    // Ordinary editor CRUD never starts a configured MCP executable. Explicit
    // validate/publish/run requests resolve a fresh, immutable grant snapshot.
    // The editor's runtime check (`runtimeOnly`) starts nothing either.
    if (typeof params.id === 'string' && ['agentDefinitions.validate', 'agentDefinitions.publish', 'agentDefinitions.tryRun'].includes(method) && params.runtimeOnly !== true) {
      const record = this.agentDefinitions.get(params.id)
      const runtimeKind = typeof params.revision === 'string'
        ? this.agentDefinitions.getRevision(record.id, params.revision).runtimeKind
        : record.runtimeKind
      integrationLookup = await this.integrationLookup(runtimeKind)
    }
    this.assertActive()
    return {
      registry: this.agentDefinitions,
      resolver: new AgentResolver({ registry: this.agentDefinitions, modelLookup: this.models, integrationLookup }),
      integrationLookup,
      checkRuntime: (input) => definitionCheckIssues(this.services.orchestrator, {
        // No thread yet: the check runs at device scope, as a run on a new execution thread would.
        threadId: '',
        definition: { id: input.definitionId, revision: input.revision },
        settings: input.settings,
        grants: input.grants
      }),
      tryRun: (input) => this.agentRuns.tryRun(input),
      tryRunPending: (input) => this.agentRuns.pending(input),
      tryRunAnswer: (input) => this.agentRuns.answer(input)
    }
  }

  async integrationLookup(runtimeKind: AgentRuntimeKind, projectPath?: string): Promise<StaticAgentIntegrationLookup> {
    this.assertActive()
    const actor: IntegrationActor = { kind: 'agent', agentType: runtimeKind }
    const [effective, tools] = await Promise.all([
      this.integrations.effectiveForActor(actor, projectPath),
      this.services.mcpManager.getEnabledTools(projectPath, actor)
    ])
    this.assertActive()
    const settings = this.services.settings.get().integrations.tools
    const builtinToolIds = settings.enabled
      ? MOUSSE_BUILTIN_TOOLS.filter((tool) => tool.group !== 'devgui' && settings.enabledTools.includes(tool.id)).map((tool) => tool.id)
      : []
    return new StaticAgentIntegrationLookup({
      skills: effective.skills.map((skill) => ({ id: skill.installationId ?? skill.id, revision: skill.revision, hash: skill.contentHash, available: true })),
      mcpTools: tools.map((tool) => ({ serverId: tool.installationId ?? tool.serverId, toolName: tool.toolName, revision: tool.configRevision, hash: tool.configRevision, available: !tool.schemaError })),
      builtinToolIds
    })
  }

  private assertActive(): void {
    if (this.disposed) throw Object.assign(new Error('Profile platform services are stopped'), { code: 'profile_unavailable' })
  }
}

/**
 * The host browser tabs pilot (#3182), off unless `MOUSSE_HOST_BROWSER_PILOT_THREADS` lists thread ids (comma separated):
 * those threads (a bot's home thread for its bot) get the host-kept tab list. For disposable test threads only: pilot
 * browsers keep no sign-ins.
 */
export function hostBrowserPilotFromEnv(env: NodeJS.ProcessEnv): Pick<MmsBrowserServiceOptions, 'hostBrowserPilot'> {
  const threads = new Set((env.MOUSSE_HOST_BROWSER_PILOT_THREADS ?? '').split(',').map((id) => id.trim()).filter(Boolean))
  if (!threads.size) return {}
  return { hostBrowserPilot: { isPilotOwner: (ownerId) => threads.has(ownerId.replace(/^(thread|bot)_/, '')) } }
}
