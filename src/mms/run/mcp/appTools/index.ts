import { isRunningVariant, isToolAlias } from '../../../../shared/toolAliases'
import { isLocalOnlyThread, isNativeHelperThread, ownBotOf } from '../../../../shared/threadLineage'
import type { RunEngine } from '../../RunEngine'
import { familyOf, recordAddress, recordedAddress, resolveAddress, type AddressSources } from '../../addressing'
import { resolveSubagent, visibleSubagents } from '../../delegation/subagentAddress'
import { isLifecycleIdentity } from '../../../lifecycle/ResourceLifecycleStore'
import { rootedInWebhook, runEngineTreeFacts } from '../../webhookProvenance'
import type { ThreadAddresses } from './addressedCall'
import type { ThreadHomes } from './threadHomes'
import { appearanceTools } from './appearance'
import { settingsTools } from './settings'
import { voiceTools } from './voice'
import { appletTools } from './applets'
import { handedFileTools } from './handedFiles'
import { askUserTools } from './askUser'
import { botMemoryTools, type BotMemoryToolHost } from './botMemory'
import { botItemTools } from './botItems'
import { groupTargetTools, type GroupTargetsToolHost } from './groupTargets'
import { botFileTools } from './botFiles'
import { botCatalogueTools } from './botCatalogue'
import { botTools, type BotAppToolDeps } from './bots'
import { browserTools } from './browser'
import { computerTools } from './computer'
import { bugReportTools } from './bugReports'
import { delegationTools } from './delegation'
import { familyRelation, threadFamily } from './family'
import { goalTools } from './goal'
import { devGuiTools } from './devGui'
import { extensionPanelTools } from './extensions'
import type { AppToolHost, ExtensionToolHost } from './host'
import { monitorTools } from './monitors'
import { profilerTools } from './profiler'
import { projectGitTools } from './projectGit'
import { quickActionTools, runningTools } from './quickActions'
import { pullRequestWatchTools } from './pullRequestWatch'
import { REQUEST_ANSWER_KINDS, requestAnswerTool } from './requestAnswer'
import { ToolRegistry, type ToolAccessPolicy, type ToolRegistryOptions } from './registry'
import { scheduleTools } from './schedules'
import { secretTools } from './secrets'
import { automationTools } from './automations'
import { skillTools } from './skills'
import { taskTools } from './tasks'
import { terminalTools } from './terminals'
import { botThreadReach, lineageRelation, threadTools } from './thread'
import { isBotHere, ownerBotsFrom, reachableBotsOf } from './taggedBots'
import { threadCreateTool } from './threadCreate'
import { shareWakeTools, threadWakeTools } from './threadWakes'
import type { AppToolTurns } from './turns'
import { webTools } from './web'

/** The models a turn may name, a bot's or a thread's (`shareWakeTools`). */
const MODEL_LIST_TOOL = 'model_list'
/** Asking the person and taking a question back, a bot's (its owner) or a thread's (the user) (`shareWakeTools`). */
const QUESTION_TOOLS: readonly string[] = ['question_ask', 'question_withdraw']
/** The tools that answer each kind of request: `request_answer`'s variants, never listed or called by their own names. */
const ANSWER_TOOLS: readonly string[] = Object.values(REQUEST_ANSWER_KINDS).map((kind) => kind.tool)

export * from './types'
export * from './refusal'
export * from './diagnostics'
export * from './registry'
export { compileTool, heldBeforeArguments, parentHolds, toolNeeds, unattendedRefusal, type CompiledTool, type ToolEffect, type ToolNeeds } from './authority'
export * from './turns'
export type { AgentAccessResult, AgentActionDetails, AgentApprovalResult, OwnerReplyResult, AgentArchiveResult, AgentArchiveOwnResult, AgentCreatedThread, AgentRemoteThreadRequest, AgentRemoteThreadResult, RemoteProjectCandidate, AgentQueueCommand, AgentQueueResult, AgentScheduleHost, AgentRunCommandResult, AgentSendResult, AgentThreadRequest, ApprovalRequestInfo, AppToolHost, QueueSnapshot, RemoteThreadsHost, ThreadSearchHit } from './host'
export { AGENT_MESSAGE_END, AGENT_MESSAGE_PREFIX, agentMessage, agentMessageText, cleanRemoteSenderTitle, BOT_MESSAGE_END, BOT_MESSAGE_PREFIX, botMessage, botMessageText, isPersonMessage } from './agentMessage'
export type { BotAppToolDeps } from './bots'
export { AUTOMATION_TOOL_NAMES, type AutomationToolHost } from './automations'
export { THEME_READ_TOOL, THEME_SET_TOOL, type AppearanceToolHost } from './appearance'
export { VOICE_CHAT_END_TOOL, VOICE_SETTINGS_READ_TOOL, VOICE_SETTINGS_SET_TOOL, VOICE_TOOL_NAMES } from './voice'
export type { SettingsToolHost } from './settings'
export type { BotMemoryToolHost } from './botMemory'
export type { GroupTargetsToolHost } from './groupTargets'
export { TERMINAL_READ_TOOL } from './terminals'
export { MONITOR_PERMISSION_KEY, MONITOR_TOOL_NAMES } from './monitors'
export { projectGitToolDefinitions, runProjectGitTool } from './projectGit'
export type { ProfilerToolHost } from './profiler'
export type { ComputerUseToolHost } from './computer'
export type { ExtensionSummonablePanel, ExtensionToolHost } from './host'
export { bindExtensionToolHost, EXTENSION_PANEL_LIST_TOOL, EXTENSION_PANEL_OPEN_TOOL, EXTENSION_TOOL_NAMES, summonPayloadProblem } from './extensions'
export {
  type DelegateTaskInput,
  type DelegationToolCall,
  type DelegationToolHost,
  type SubagentRef
} from './delegation'

/** The tool families in the order runtimes are sent them, after the delegation tools. */
export const APP_TOOL_FAMILIES = ['skills', 'questions', 'tasks', 'quickActions', 'devGui', 'web', 'browser', 'computer', 'applets', 'delegation', 'thread', 'schedules', 'bots', 'projectGit', 'profiler', 'appearance', 'terminals', 'extensions'] as const
export type AppToolFamily = (typeof APP_TOOL_FAMILIES)[number]

/** What the central check of `readsOthers` and `managesOthers` tools reads (SPEC §15.1), all of it at call time. */
function agentAccessPolicy(host: AppToolHost, engine: RunEngine): ToolAccessPolicy {
  return {
    threadExists: (threadId) => host.threadMeta?.(threadId) !== undefined,
    localOnly: (threadId) => host.threadMeta?.(threadId)?.localOnly === true,
    incognitoRoot: (threadId) => host.incognitoRootOf?.(threadId),
    relation: (caller, threadId) => {
      if (host.threadMeta?.(threadId)?.createdByThreadId === caller.threadId) return 'launched'
      const lineage = lineageRelation(engine, caller.threadId, threadId)
      return lineage === 'descendant' ? 'descendant' : lineage ? 'ancestor_or_sibling' : null
    },
    family: (caller, threadId) => familyRelation(threadFamily(host, engine), caller.threadId, threadId),
    // A personal bot: its own rule for threads; it reaches every project.
    botReach: (caller, target, options) => {
      // The bot's own running work, its child in the thread tree: a Stop or a message goes to the bots through the port.
      const work = options?.botWork && target.threadId ? engine.botWorkOn(target.threadId) : null
      if (work?.state === 'held' && work.homeThreadId === caller.threadId) return { scope: 'manage' }
      if (target.threadId !== undefined) return botThreadReach(host, engine, caller.threadId, target.threadId, options)
      return { scope: 'manage' }
    }
  }
}

/**
 * Where a thread a call names lives (`ThreadHomes`), read at call time: the threads here, and the lists the user's other
 * computers share with this one (`RemoteThreadsHost.homes`), which ask no computer anything.
 */
function threadHomes(host: AppToolHost): ThreadHomes {
  return {
    self: () => host.remoteThreads?.self?.(),
    paired: () => host.remoteThreads?.paired?.() === true,
    here: (threadId) => host.threadMeta?.(threadId) !== undefined,
    // Private by itself or by its tree's first thread (an older subagent of a private thread has no flag of its own).
    localOnly: (threadId) => {
      const remote = host.remoteThreads?.localOnly?.(threadId)
      if (remote !== undefined) return remote
      const meta = host.threadMeta?.(threadId)
      return Boolean(meta && isLocalOnlyThread(meta, host.listThreads?.() ?? []))
    },
    elsewhere: (caller, id) => host.remoteThreads?.homes?.(caller, id) ?? [],
    ...(host.threadRef ? { ref: (ref) => host.threadRef!(ref) } : {})
  }
}

/**
 * What resolves the thread tools' `thread` addresses (`addressing.ts`), read at call time: the lineage and titles the
 * family reads, the helpers' mirror threads, the bots the caller may reach, and the run store's receipts, which keep what
 * a retry key resolved to across a restart.
 */
function threadAddresses(host: AppToolHost, engine: RunEngine, bots: (() => BotAppToolDeps | undefined) | undefined): ThreadAddresses {
  const titleOf = (threadId: string): string | undefined => {
    const thread = host.threadMeta?.(threadId)
    return thread ? thread.name ?? '' : undefined
  }
  const sources: AddressSources = {
    parentOf: (threadId) => threadFamily(host, engine).parentOf(threadId),
    childrenOf: (threadId) => visibleSubagents({ delegations: engine.delegations, titleOf }, threadId),
    helpersOf: (threadId) => (host.listThreads?.() ?? []).filter((thread) => isNativeHelperThread(thread) && thread.lineage?.parentThreadId === threadId).map((thread) => ({ threadId: thread.id, title: thread.name ?? '' })),
    titleOf,
    // An address may be any text ("code reviewer"); the thread store refuses to look up one that can't be an id.
    exists: (threadId) => isLifecycleIdentity(threadId) && host.threadMeta?.(threadId) !== undefined,
    // `others` (a bot turn that holds bot_send, `botReachOf`): its owner's other bots, through the bot port. `own` (any
    // other thread): the bot that started it, the bots the person tagged in that thread, and all the owner's other bots.
    botsFor: (callerThreadId, reach) => {
      const deps = bots?.()
      if (reach === 'own') {
        const own = ownBotOf(host.threadMeta?.(callerThreadId))
        const reachable = reachableBotsOf(host, engine, callerThreadId, ownerBotsFrom(deps?.host.bots && ((except) => deps.host.bots!.list(except, engine.store.starterOf(engine.getActiveRun(callerThreadId)?.runId)))), host.selfNode?.())
          .filter((bot) => !isBotHere(bot.botId, own?.botId, host.selfNode?.()))
          .map(({ botId, name, computer }) => ({ botId, name, ...(computer ? { computer } : {}) }))
        return [...(own ? [{ botId: own.botId, name: own.name }] : []), ...reachable]
      }
      const activation = deps?.host.activationOf(callerThreadId)
      return activation ? deps?.host.bots?.list(activation.botId, activation.starter).map(({ botId, name, computer }) => ({ botId, name, ...(computer ? { computer } : {}) })) ?? [] : []
    },
    botByChannel: (callerThreadId, name) => {
      const deps = bots?.()
      const activation = deps?.host.activationOf(callerThreadId)
      return activation ? deps?.host.bots?.channel?.(activation.botId, activation.activationId, name) : undefined
    }
  }
  return {
    resolve: (callerThreadId, address, options) => resolveAddress(sources, callerThreadId, address, options),
    recorded: (key) => recordedAddress(engine.store, key),
    record: (key, callerThreadId, resolved) => recordAddress(engine.store, key, callerThreadId, resolved),
    subagentOf: (callerThreadId, ref) => {
      const found = resolveSubagent({ delegations: engine.delegations, titleOf }, callerThreadId, ref)
      return found.ok ? found.childThreadId : undefined
    },
    working: (threadId) => engine.getActiveRun(threadId) !== null || engine.store.getPausedRun(threadId) !== null || engine.store.listQueuedRuns(threadId).length > 0,
    family: (callerThreadId) => {
      const { members, complete } = familyOf(sources, callerThreadId)
      return { members: [{ threadId: callerThreadId, title: titleOf(callerThreadId) ?? '', relation: 'self' }, ...members], complete }
    }
  }
}

/**
 * One registry over every app-tool module (PR 2 §2). The Mousse MCP server's is built over the
 * thread owner with the run engine (which adds the thread tools); an in-process loop builds its
 * own over its dependencies. Both register the same definitions and handlers.
 */
export function createAppToolRegistry(input: {
  host: AppToolHost
  engine?: RunEngine
  turns?: AppToolTurns
  options?: Partial<ToolRegistryOptions>
  /** The personal bots' engine side, read at call time (Bot Phase 1 §5.5, §5.6); absent: their own tools refuse. */
  bots?: () => BotAppToolDeps | undefined
  /** The bots' memory tools (WP6), read at call time (the memory store opens with `bots.db`, later); absent: not registered. */
  botMemory?: BotMemoryToolHost | (() => BotMemoryToolHost | undefined)
  /** A bot's targets while it answers in a chat Group, read at call time; absent: not registered. */
  groupTargets?: () => GroupTargetsToolHost | undefined
  /**
   * Extension panels for `extension_panel_list` / `extension_panel_open`, read at call time; absent: whatever
   * `bindExtensionToolHost` later binds to the registry, else the tools answer unavailable.
   */
  extensions?: ExtensionToolHost | (() => ExtensionToolHost | undefined)
}): { registry: ToolRegistry; families: Record<AppToolFamily, string[]> } {
  const { host, engine } = input
  const botMemory = typeof input.botMemory === 'function' ? input.botMemory : () => input.botMemory as BotMemoryToolHost | undefined
  const registry = new ToolRegistry({
    activeRunId: (threadId) => (engine ? engine.getActiveRun(threadId)?.runId ?? null : null),
    awaitLiveRun: host.awaitLiveRun ? (threadId) => host.awaitLiveRun!(threadId) : undefined,
    toolLedger: host.toolLedger ? (runId) => host.toolLedger!(runId) : undefined,
    readOnlyThread: host.readOnlyThread ? (threadId) => host.readOnlyThread!(threadId) : undefined,
    subagentThread: host.subagentThread ? (threadId) => host.subagentThread!(threadId) : undefined,
    parentThread: host.parentThread ? (threadId) => host.parentThread!(threadId) : undefined,
    reportLacks: host.reportLacks ? (report) => host.reportLacks!(report) : undefined,
    botRole: host.botRole ? (threadId) => host.botRole!(threadId) : undefined,
    permissionModeFor: host.permissionModeFor ? (runId) => host.permissionModeFor!(runId) : undefined,
    // The one provenance rule (`WEBHOOK_ROOTED_REFUSED`), read from the run engine's record of what caused each run, and
    // from the bots' for a bot's.
    rootedInWebhook: engine ? (runId) => rootedInWebhook(runEngineTreeFacts(engine, (run) => input.bots?.()?.host.webhookRun?.(run)), runId) : undefined,
    askApproval: host.askApproval ? (threadId, questions, options) => host.askApproval!(threadId, questions, options) : undefined,
    turns: input.turns,
    access: engine ? agentAccessPolicy(host, engine) : undefined,
    addresses: engine ? threadAddresses(host, engine, input.bots) : undefined,
    threadHomes: engine ? threadHomes(host) : undefined,
    botTimeZone: () => botMemory()?.memory?.zone(),
    ...input.options
  })
  const families = {} as Record<AppToolFamily, string[]>
  const add = (family: AppToolFamily, tools: ReturnType<typeof askUserTools>): void => {
    families[family] = tools.map((tool) => tool.name)
    for (const tool of tools) registry.register(tool)
  }
  // `model_list` serves a bot's turn (the models its work runs on) and any thread's (the picker's), one tool by one name.
  const allBots = botTools(input.bots)
  const allDelegation = delegationTools(host)
  const allThreads = engine ? threadTools(host, engine, input.bots) : []
  // `request_answer` answers a subagent's request, another thread's approval or, for a bot, its owner's answer to its
  // work, each by the tool that answered it before.
  const answers = requestAnswerTool({
    subagent: allDelegation.find((tool) => tool.name === REQUEST_ANSWER_KINDS.subagent.tool),
    approval: allThreads.find((tool) => tool.name === REQUEST_ANSWER_KINDS.approval.tool),
    relay: allBots.find((tool) => tool.name === REQUEST_ANSWER_KINDS.relay.tool)
  }, {
    request: (requestId) => host.approvalRequest?.(requestId),
    parentThread: (threadId) => host.parentThread?.(threadId),
    answered: (threadId, keys) => host.answeredRequest?.(threadId, keys),
    botQuestion: (threadId, requestId) => {
      const deps = input.bots?.()
      const activation = deps?.host.activationOf(threadId)
      return Boolean(activation && deps?.host.questions?.asked?.(activation.botId, requestId))
    },
    ownerReplyThread: (threadId, ownerReply) => host.ownerReplyTarget?.(threadId, ownerReply)?.threadId
  })
  const [bots, delegation, threads] = [allBots, allDelegation, allThreads].map((tools) => tools.filter((tool) => !ANSWER_TOOLS.includes(tool.name)))
  const models = shareWakeTools(bots.filter((tool) => tool.name === MODEL_LIST_TOOL), delegation.filter((tool) => tool.name === MODEL_LIST_TOOL))
  // `thread_create` starts a subagent (`delegate_task`'s declaration) or a thread (the thread family's): one tool, two
  // kinds. It is listed where `delegate_task` was, first: a runtime with a tight schema budget (Antigravity) keeps it.
  const threadCreate = threadCreateTool({ subagent: delegation.find((tool) => tool.name === 'delegate_task')!, thread: threads.find((tool) => tool.name === 'thread_create') })
  add('delegation', delegation.flatMap((tool) => (tool.name === MODEL_LIST_TOOL ? models : tool.name === 'delegate_task' ? [threadCreate] : isToolAlias(tool.name) && !isRunningVariant(tool.name) ? [] : [tool])))
  add('questions', [...shareWakeTools(bots.filter((tool) => QUESTION_TOOLS.includes(tool.name)), askUserTools(host)), answers, ...secretTools(host), ...bugReportTools(host)])
  add('tasks', [...taskTools(host), ...goalTools(host)])
  add('thread', threads.filter((tool) => tool.name !== 'thread_create'))
  add('schedules', [...(engine ? scheduleTools(host, engine) : []), ...automationTools(host, engine)])
  add('skills', skillTools(host))
  add('quickActions', [...quickActionTools(host), ...runningTools(host), ...monitorTools(host), ...pullRequestWatchTools(host)])
  add('devGui', devGuiTools(host))
  add('web', webTools(host))
  add('browser', browserTools(host))
  add('computer', computerTools(host))
  add('applets', [...appletTools(host), ...handedFileTools()])
  // `wake`, `reminder_list` and `reminder_cancel` serve a bot's turn and any thread's (`shareWakeTools`).
  add('bots', [...shareWakeTools(bots.filter((tool) => tool.name !== MODEL_LIST_TOOL && !QUESTION_TOOLS.includes(tool.name)), threadWakeTools(host)), ...botCatalogueTools(() => registry), ...botFileTools(), ...(input.botMemory ? [...botMemoryTools(input.botMemory), ...botItemTools(input.botMemory)] : []), ...(input.groupTargets ? groupTargetTools(input.groupTargets) : [])])
  add('projectGit', projectGitTools(host))
  add('profiler', profilerTools(host, engine))
  add('appearance', [...appearanceTools(host), ...voiceTools(host, input.bots), ...settingsTools(host, input.bots)])
  add('terminals', terminalTools(host))
  const extensions = typeof input.extensions === 'function' ? input.extensions : () => input.extensions as ExtensionToolHost | undefined
  add('extensions', extensionPanelTools(extensions, () => registry))
  return { registry, families }
}
