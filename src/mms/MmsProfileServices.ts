import { workWaits } from './bots/store/BotStore'
import { threadRefPlacesOf } from './refs/threadRefs'
import { botInvitationClaim, botInvitationLedger } from './bots/ownerInvitation'
import { readSelfUpdateReport } from './updates/selfUpdateReport'
import type { UpdateThereParams } from './updates/askUpdate'
import { remoteUpdatesFor } from './updates/remoteUpdates'
import { UpdateRollouts } from './updates/rollout'
import { commonStarter, readStarter, type Starter } from '../shared/access'
import { ROLLOUT_NOTIFY_KIND } from '../shared/updateRollout'
import { tellMeOf } from '../shared/types'
import { onSettingsSaved } from './settings/SettingsStore'
import { entryLabel, settingsToolHost } from './settings/saveSettings'
import type { SentVoiceAsk } from './run/voiceAsk'
import { putSettingsBack } from './run/mcp/appTools/settings'
import { ResourceLifecycleError } from './lifecycle/ResourceLifecycleStore'
import { SecretVault, secretThreadBusy } from './secrets/SecretVault'
import { vaultSignInSecrets } from './secrets/signInSecrets'
import { BugReportService } from './bugReports/BugReportService'
import { WebPictures } from './webPictures/WebPictures'
import { LinkPreviews } from './linkPreviews/LinkPreviews'
import { gitHubRunner } from './git/ghRunner'
import { userAction } from './git/gitPolicy'
import { SecretShares } from './secrets/SecretShares'
import { SecretRequests } from './secrets/SecretRequests'
import { createSecretToolHost } from './secrets/secretToolHost'
import { setSpareWorktrees, tidySpares, turnSpares } from './worktree/spareWorktree'
import { forgetWorktreeFolders, refreshWorktreeFolders, setWorktreeFolders } from './worktree/worktreeLayout'
import { registerBranchNamer } from './workspace/branchNaming'
import { AgentEpisodeStore } from './agents/AgentEpisodeStore'
import { join } from 'path'
import { UsageProxyKeyStore } from './providers/usageProxyKeys'
import { EventEmitter } from 'node:events'
import { homedir, hostname } from 'os'
import { MousseConfigStore } from './config/MousseConfigStore'
import { MmsEventBus } from './events'
import { SettingsStore } from './settings/SettingsStore'
import { OwnerAddress } from './settings/OwnerAddress'
import { commandMaxMinutes, normalizeExperimentalSettings, normalizeGuardrailSettings, type MousseSettingsUpdate } from '../shared/settings'
import { normalizeErrorReportSettings } from '../shared/bugReports'
import { rewriteMovedDefaults } from './settings/movedDefaults'
import { ProviderAuthService } from './providers/ProviderAuthService'
import { withoutProviderKeys } from './harness/drivers/pi/environmentKeys'
import { AppletStore } from './applets/AppletStore'
import { MeetingStore } from './meetings/MeetingStore'
import { profileVoiceLearning } from './voiceLearning/profile'
import type { VoiceLearningService } from './voiceLearning/VoiceLearningService'
import { ClaudeSubscriptionProviderService } from './harness/vendors/claude/ClaudeSubscriptionProviderService'
import { ClaudeIntegrationResolver } from './harness/vendors/claude/integrations'
import { removeClaudeBotTemp } from './harness/claude/botTurn'
import { AntigravityProviderService, antigravityThreadsForSessions } from './harness/acp/presets/antigravity/AntigravityProviderService'
import { configInstanceStore, ProviderInstanceService } from './harness/instanceMap'
import { createProviderAccess, type ProviderAccess } from './providers/providerAccess'
import { createHarnessGateway, type Harness, type HarnessGateway } from './harness/gateway'
import { antigravityDriver } from './harness/drivers/antigravity'
import { acpDriver } from './harness/drivers/acp'
import { AgentInstalls } from './harness/agents/install'
import { AcpRegistry } from './harness/agents/registry'
import { claudeCodeDriver } from './harness/drivers/claudeCode'
import { codexDriver } from './harness/drivers/codex'
import { cursorDriver } from './harness/drivers/cursor'
import { opencodeDriver } from './harness/drivers/opencode'
import { piDriver } from './harness/drivers/pi'
import { findPiRuntime, piRpcProfileOptions } from './harness/drivers/pi/profile'
import { decodeModelPrefs } from './harness/catalog'
import { piOAuthBroker } from './harness/pi/oauthBroker'
import { harnessAuthRunner, recordHarnessSpawn } from './harness/spawn'
import { spawnCodexAppServer } from './harness/vendors/codex/CodexAppServerClient'
import { createCodexProviderService, findCodexBinary, type CodexProviderService } from './harness/vendors/codex/CodexProviderService'
import { ANTIGRAVITY_INSTANCE_ID, CLAUDE_INSTANCE_ID, CODEX_INSTANCE_ID, piProviderIdOf } from '../shared/providerInstances'
import type { CliProviderConfigPatch } from '../shared/providerAuth'
import type { ChatMessage, FilesChangedEvent, FollowedFolder, GitThreadHead, ScheduledJob, Thread } from '../shared/types'
import { ProjectManager } from './data/ProjectManager'
import { ThreadDataStore, executionThreadId, type ThreadDataPatch } from './data/ThreadDataStore'
import type { ThreadData } from '../shared/types'
import { OrchestratorService } from './orchestrator/OrchestratorService'
import { McpCredentials } from './run/mcp/McpCredentials'
import { MousseMcpServer } from './run/mcp/MousseMcpServer'
import { EffectWorker } from './run/EffectWorker'
import { TERMINAL_RUN_STATUSES, type DaemonEndCause, type RunRecord, type ThreadEvent } from './run/types'
import { jobThreadIn, launchedHereAndThere, launchedThreadsIn, remoteStandingOf, watchLaunchedThreads } from './bots/launchedThreads'
import { childBusy, readRunResultText } from './run/delegation/hold'
import { Reconciler } from './run/Reconciler'
import { RunEngine } from './run/RunEngine'
import type { BotEngine } from './bots/activation/BotEngine'
import { pullRequestStateOf, wakeThreadState, type WakeThreadDeps } from './bots/wakeSources'
import { RemoteWakeThreads } from './bots/remoteWakeThreads'
import { RemoteWorkRuns } from './bots/remoteWorkRuns'
import { isQualifiedId } from '../shared/threadRef'
import { answeredAsJournalRow, answeredAsPreamble } from './bots/answeredAs'
import { wakeEventLabel } from '../shared/bots/personal/wakes'
import { botThreadReach } from './run/mcp/appTools/thread'
import { openPersonalBots } from './bots/activation/open'
import { botApiHost, createBotInternet, type BotInternet } from './bots/activation/connectivity'
import { createBotActivitySink } from './bots/activity/BotActivitySink'
import { isStepMessage, turnWords } from './bots/activity/statusLine'
import { publishedApplets } from './bots/chat/replyApplets'
import { botFilesFolder } from './bots/grants/compile'
import { BotImageMaker } from './bots/images/BotImageMaker'
import { botInstructions } from './bots/instructions'
import { createBotMemoryAdmin } from './bots/memory/admin'
import type { BotMemoryStore } from './bots/memory/BotMemoryStore'
import { botAsksFirst } from './bots/actions/BotActions'
import { createProfileBotMemory } from './bots/memory/profileMemory'
import { botThreadsForCatchUp } from './bots/memory/capture'
import { BOT_PACK_REACTIONS, type BotSituation } from './bots/memory/contextPack'
import { BOT_CHAT_DIGEST } from '../shared/bots/personal/memory'
import { BOT_LAUNCHED_RECENT_MS } from '../shared/bots/personal/chat'
import { BOT_COMPUTER_PERMISSION, BOT_THREADS_PERMISSION } from '../shared/bots/personal/manifest'
import { botPromptProfile } from '../shared/bots/personal/catalogue'
import { createBotModelResolver, type BotModelChooser } from './bots/model/BotModelResolver'
import { UsageLimitTracker } from './models/usageLimits'
import { BOT_SUPERVISOR_MISSING, createBotProcessRegistry, type BotProcessRegistry } from './bots/supervisor/BotProcessRegistry'
import { BotScheduleBook, botJobWhenOf } from './scheduled/botJobs'
import type { BotStore } from './bots/store/BotStore'
import { botScheduleLabel } from '../shared/scheduleLabel'
import { openRunStore } from './run/RunStore'
import { ScheduledJobService, ScheduledWebhookError } from './scheduled/ScheduledJobService'
import { ScheduledJobStore } from './scheduled/ScheduledJobStore'
import { ScheduledWebhookServer, scheduledWebhookPort } from './scheduled/ScheduledWebhookServer'
import { WebhookSecretCache } from './scheduled/webhookSecretCache'
import { scheduledJobOptionsDepsFrom, validateScheduledJobOptions } from './scheduled/validateJobOptions'
import { AgentRegistry } from './agents/AgentRegistry'
import { TaskQueue } from './tasks/TaskQueue'
import { WorktreeManager } from './worktree/WorktreeManager'
import { PtyManager } from './terminals/PtyManager'
import { RunningRegistry } from './running/RunningRegistry'
import { ThreadMonitors, withShellPath } from './monitors/ThreadMonitors'
import { BackgroundJobService } from './background/BackgroundJobService'
import { ThreadWakes } from './wakes/ThreadWakes'
import { sharedShellPath } from './harness/shellPath'
import { syncProcessGraphicalSession } from './harness/graphicalSession'
import { postNote } from './run/mcp/appTools/threadNotes'
import { accountSetKey } from './integrations/mcp/connectionKey'
import { McpRegistry } from './integrations/mcp/McpRegistry'
import type { IntegrationActor } from '../shared/integrations/actor'
import { McpManager, type McpToolExecutionPin } from './integrations/mcp/McpManager'
import { SkillsRegistry } from './integrations/skills/SkillsRegistry'
import { FileService } from './files/FileService'
import { GitService } from './git/GitService'
import { LineEditStatsStore } from './stats/LineEditStatsStore'
import { type MmsOwnerHandle, type MmsOwnerRecord } from './ownership/MmsOwnerLease'
import { THREAD_DONE_DELAY_MS, ThreadRuntimeManager } from './runtime/ThreadRuntimeManager'
import { UnseenDoneStore } from './runtime/UnseenDoneStore'
import { LiveWorkMarks } from './runtime/LiveWorkMarks'
import { UserQuestionService } from './orchestrator/UserQuestionService'
import { ModeRegistry } from './modes/ModeRegistry'
import { createProfileSecretAdapter, deleteProfileSecret, listProfileKeyNames, writeProfileSecret } from './profiles/secrets'
import { AutomationDrafts } from './automations/AutomationDrafts'
import { AutomationRuns } from './automations/AutomationRuns'
import { inboxCountsOf, type AutomationInbox, type InboxCounts, type RunAnswer } from '../shared/automationInbox'
import { computerNameIfKnown } from './computerName'
import { mousseVersion } from './appVersion'
import { allowedAccounts, ExtensionStateStore, withAccountChoice, withoutAccount } from './extensions/ExtensionStateStore'
import { ExtensionCatalogService } from './extensions/ExtensionCatalogService'
import { ExtensionInstallerService } from './extensions/ExtensionInstallerService'
import { ExtensionIntegrationBridge } from './extensions/ExtensionIntegrationBridge'
import { ExtensionKeyPool } from './extensions/ExtensionKeyPool'
import { ExtensionSearchService } from './extensions/ExtensionSearchService'
import { SearchAvailabilityStore } from './extensions/SearchAvailabilityStore'
import { SearchFailoverRouter } from './extensions/SearchFailoverRouter'
import { SearchKeyMigration } from './extensions/SearchKeyMigration'
import { ExtensionSecrets } from './extensions/extensionSecrets'
import { ExtensionAccounts } from './extensions/extensionAccounts'
import type { ExtensionDomainServices } from './extensions/registerMethods'
import { ExtensionMediaLeaseStore } from './extensions/ExtensionMediaLeaseStore'
import { ExtensionPanelError, ExtensionPanelSessionService, type ExtensionMcpSessionMeta, type ExtensionPanelDispatch, type ExtensionPanelOwner, type ExtensionPanelToolInfo } from './extensions/ExtensionPanelSessionService'
import type { MousseExtensionToolResult } from '../shared/extensions/sdk'
import { permissionModeAllows } from '../shared/permissionMode'
import type { ExtensionPanelDomainServices } from './extensions/registerPanelMethods'
import { isRecordRunning } from './extensions/ExtensionInstallerService'
import { bindExtensionToolHost, isPersonMessage, type ExtensionSummonablePanel, type ExtensionToolHost } from './run/mcp/appTools'
import { ownBotOfFamily } from '../shared/threadLineage'
import { EXTENSION_ACCOUNT_CHECK_METHOD, type ExtensionsChangedEventData, type InstalledExtensionRecord } from '../shared/extensions/types'
import type { NodeId } from '../shared/net'
import type { SshRecordView } from '../shared/net/local'
import type { ProfileHost } from './profiles/ProfileHost'
import type { IntegrationRuntimeContext } from './integrations/profileContext'
import { NetService } from './net/NetService'
import { ComputerIdentity } from './identity/computer'
import { BridgeProfileService } from './bridge/BridgeProfileService'
import { PeerDirectory } from './bridge/peers'
import { DeviceNicknames } from './bridge/deviceNicknames'
import { NetEngineService } from './netEngine/NetEngineService'
import { fullDevices } from './netEngine/fullDevices'
import { loginStartQuestion } from './netEngine/loginStart'
import { GroupService } from './groups/GroupService'
import { managedCalendarOwner } from './groups/runtime/managedCalendar'
import { personalAnswer } from './groups/runtime/personalAnswer'
import { profileDrafts } from './groups/runtime/approvalDraftWorker'
import { approvalDraftModel } from './groups/runtime/approvalDraftModel'
import { bindCalendarWorker } from './groups/runtime/calendarWorker'
import { digest as groupChoiceDigest } from './groups/abilities/inputs'
import { wireBotLook } from '../shared/bots/personal/look'
import { groupMentionLimit } from '../shared/groups'
import { ComputerResponders, ServedResponders } from './groups/bots/computerResponders'
import { GroupResponders } from './groups/bots/GroupResponders'
import { responderAnswerState, responderModels } from './groups/bots/responderModel'
import { ChannelReads } from './groups/access/ChannelReads'
import { ChannelRollups } from './groups/rollups/ChannelRollups'
import { rollupReply } from './groups/rollups/rollupModel'
import { ScheduledRollups } from './groups/rollups/ScheduledRollups'
import { createSecretCodec } from './providers/secretCodec'
import { ChannelHandoffs, HANDOFFS_ON } from './groups/handoffs/ChannelHandoffs'
import { ChannelSchedules } from './groups/schedules/ChannelSchedules'
import { BOT_GROUP_SETUP_TOOLS } from '../shared/bots/personal/manifest'
import { createToolsSection } from './groups/tools/section'
import { ChannelTools } from './groups/tools/ChannelTools'
import { mcpGroupTools } from './groups/tools/mcpTools'
import { GroupsMark } from './groups/groupsMark'
import { GroupMessageCache } from './groups/messageCache'
import { MessageVault } from './groups/messageVault'
import { StagedFiles } from './groups/files/stagedFiles'
import { GroupPictures } from './groups/pictures/groupPictures'
import { MousseIdPicture } from './groups/pictures/mainPicture'
import { MessageChanges } from './groups/messageChanges'
import { UnsentMessages } from './groups/unsentMessages'
import { ComputerPersonalClient, filePendingComputerAddStore } from './groups/computerPersonalClient'
import { HostedGroups } from './groups/hosted/HostedGroups'
import { groupPermissionSource } from './groups/runtime/source'
import { GroupSetups } from './groups/setup/GroupSetups'
import { GroupCreators } from './groups/creator/GroupCreators'
import { setupSections } from './groups/setup/sections'
import { createSettingsSection } from './groups/setup/settingsSection'
import { createChannelAccessSection } from './groups/access/accessSection'
import { createCheckinsSection } from './groups/checkins/section'
import { engineSpacesTransport } from './groups/hosted/engineTransport'
import { ManagedHosted, readIssuers } from './groups/hosted/ManagedHosted'
import {
  AccountDevicesService,
  createFileOutboxStorage,
  isValidAccountPrefix,
  readGroupAccountDevicesFeatures
} from './groups/accountDevices'
import { fileBridgeStore, forgetSavedReplies } from './groups/bots/savedReplies'
import { isGroupTurnKey } from '../shared/bots/personal/botMessages'
import { GroupNotes } from './bots/memory/GroupNotes'
import { randomUUID } from 'crypto'
import { ThreadExpiryService } from './lifecycle/ThreadExpiryService'
import { ThreadHideService } from './lifecycle/ThreadHideService'
import { IncognitoThreadReaper, type IncognitoRootState } from './lifecycle/IncognitoThreadReaper'
import { threadAncestors } from './secrets/threadAncestors'
import { threadFolderGoesForGood, threadFolderIncognito, threadFolderIncognitoRoot, threadFolderMeta, threadFolderRoot } from './data/expiredThreads'
import { DomainHandlerRegistry, DomainRpcError } from './protocol/domainRegistry'
import type { ThreadRouterPort } from './protocol/threadRouterPort'
import type { BotRouterPort } from './protocol/botRouterPort'
import type { RoutedTerminalsPort } from './protocol/routedTerminalsPort'
import { DeviceAccessHost } from './access/DeviceAccessHost'
import type { BotReachPort } from './protocol/botReachPort'
import type { WorkExit } from './access/workExit'
import { BOT_OFFERS_FILE, BotPrivacyStore, BotSwitchStore } from './bots/definitions/BotSwitchStore'
import { ensureBuiltInBots, renameOldDefaultBot } from './bots/builtIn'
import { BotMarksStore } from './bots/marks/BotMarksStore'
import type { RemoteListsPort } from './protocol/remoteListsPort'
import type { MmsOptions } from './MmsOptions'
import { MmsProfilePlatform } from './platform/MmsProfilePlatform'
import { OwnedWorkBarrier, type OwnedWorkEntry } from './execution/OwnedWorkBarrier'
import type { WorkScope } from './execution/workScope'
import { canonicalPathSync, pathsOverlap, pathWithin } from './lifecycle/canonicalPath'
import { readThreadWorkspaceRecord } from './workspace/ThreadWorkspaceManager'
import { ResourceLifecycleCoordinator } from './lifecycle/ResourceLifecycleCoordinator'
import { ThreadDeleter, type DeleteOptions, type DeletedThread } from './lifecycle/threadDelete'
import { removeThreadOwnData } from './lifecycle/threadOwnData'
import { cancelPreparedReceiptRefReleases } from './actions/ReceiptRefReleaseService'
import { deleteStep } from './lifecycle/deleteTiming'
import { desktopAppData, resolveElectronUserData } from '../cli/electronContext'
import { profileBrowserPartitions } from '../shared/browserPartition'
import { StorageCleanupService } from './lifecycle/StorageCleanupService'
import { worktreeListFor, type WorktreeList, type WorktreeRecord } from './worktree/WorktreeList'
import { finishSweepsAsync } from './worktree/worktreeSave'
import { StorageUsageService } from './lifecycle/StorageUsageService'
import { StoragePolicyStore } from './lifecycle/StoragePolicyStore'
import { threadDescendants, threadHasPendingWork } from './lifecycle/threadIdle'
import { listPendingQueue } from './queue/ThreadMessageQueue'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { releaseExecutionLeaseHandle, settleThreadMutationOwnership, STORAGE_CLEANUP_LEASE_SOURCE, tryAcquireExecutionLease } from './queue/ThreadExecutionLease'
import { currentLifecycleOperation, type TaskLifecycleRecord } from '../shared/resourceLifecycle'
import { UndoRetentionSweeper } from './actions/UndoRetentionSweeper'
import { releaseThreadSnapshots } from './actions/SnapshotRefReleaseService'
import { forgetThreadText } from './run/forgetThreadText'
import { threadSessionRefs } from './run/threadSessionRefs'
import { PullRequestWatchService, type PullRequestWatchRead, type PullRequestWatchUpdate } from './git/PullRequestWatchService'
import { ThreadPullRequestService } from './git/ThreadPullRequestService'
import { threadPushes } from './git/threadPushes'
import { ThreadEventTriggers } from './automations/threadEventTriggers'
import { buildAutomationIndex, mergeRemoteAutomations } from './automations/AutomationIndex'
import { runAnswer } from './automations/runAnswer'
import { jobSharedWithComputers, noteSharedWithComputers, privateThreadOf, runSharedWithComputers } from './automations/sharedAutomations'
import { mergeRemoteCounts, mergeRemoteInboxes } from './automations/remoteInbox'
import type { RemoteAutomationsPart, RemoteAutomationsPort, RemoteInboxPart } from './protocol/remoteAutomationsPort'
import { usedWallpapers, WallpaperStore } from './appearance/WallpaperStore'
import { ThemeRestoreStore } from './appearance/ThemeRestoreStore'
import type { AutomationIndex } from '../shared/automations'
import { resolveThreadProjectPath } from './data/resolveActiveProjectPath'
import { SpeechRelay } from './speech/SpeechRelay'
import { BrowserHostTransport } from './browser/BrowserHostTransport'
import { AgentBrowser } from './browser/AgentBrowser'
import { threadBrowserAsks } from './browser/threadBrowserAsks'
import { systemClock } from './net/clock'
import { CLAUDE_USAGE_ID, usageStore } from './usage/UsageStore'
import { forEachYielding, startupBackgroundTimed, startupPhase } from './startup/startupTiming'
import { logInfo } from './log/diag'
import { threadPlacement } from './workspace/threadPlacement'
import { onThreadBranchChanged, threadHead } from './workspace/threadHeads'
import { FollowedFolders, type FollowedPlace } from './files/FollowedFolders'
import { schedulePlaceSweep } from './harness/oneShot/sweep'
import { scheduleConversationSettle } from './harness/acp/presets/antigravity/idleConversations'
import { ANTIGRAVITY_LEFTOVER_RULES } from './harness/acp/presets/antigravity/oneShotGuards'
import { botDigestOneShot, botNameOneShot } from './bots/botOneShots'
import { meterToolList } from './bots/activation/toolListMeter'

const STORAGE_LIFECYCLE_METHODS = new Set([
  'threads.delete'
])

/**
 * Requests that must not make a delete's move wait or look like other work: the lifecycle calls themselves, a
 * manual cleanup run and the Storage page's list of worktrees, and a
 * disk usage read, which can run for seconds and only reads. One set serves both the admission wait and
 * the idle check, so the two cannot disagree.
 */
const LIFECYCLE_EXEMPT_METHODS = new Set([
  ...STORAGE_LIFECYCLE_METHODS,
  'storage.cleanup.run',
  'storage.worktrees',
  'storage.usage',
  // Deleting a bot archives its threads once its runs stopped; its own request is not other work.
  'bots.delete'
])

/** How often deleted bots past their 30 days are purged. */
const BOT_SWEEP_EVERY_MS = 24 * 60 * 60_000

/** Long-poll requests that sit open while nothing happens; they are not owned profile work. */
const IDLE_WAIT_METHODS = new Set(['speech.host.wait', 'speech.host.audio'])

function containsProfileBusy(error: unknown): boolean {
  if (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'profile_busy' || error.code === 'shutdown_timeout')
  )
    return true
  return error instanceof AggregateError && error.errors.some(containsProfileBusy)
}

/** A copy a delete could not remove (`MmsProfileServices.releaseDeletedThreadCopies`), and why. */
interface LeftBehind { what: string; error: unknown }

/**
 * One error for what a delete could not remove, naming each part. It keeps the first file system code it was given; the
 * thread's folder stays in the trash and the delete is tried again at the next start.
 */
function leftBehindError(left: readonly LeftBehind[]): Error {
  const code = left.map(({ error }) => (error as { code?: unknown } | null)?.code).find((value): value is string => typeof value === 'string' && /^E[A-Z]+$/.test(value))
  const parts = left.map(({ what, error }) => `${what}: ${error instanceof Error ? error.message : String(error)}`).join('; ')
  return Object.assign(new Error(`What a deleted thread left could not all be removed yet; the delete will try again. ${parts}`), code ? { code } : {})
}

/** Why a piece of work keeps a delete from going ahead (`MmsProfileServices.deleteGuard`). */
type DeleteBlock = 'thread' | 'launched' | 'worktree' | 'profile'

const DELETE_BLOCK_REASONS: Record<DeleteBlock, string> = {
  thread: 'work in this thread or its subagent threads is still active',
  launched: 'a thread it launched is still running',
  worktree: 'another thread is working in its worktree',
  profile: 'profile execution is still active'
}

/** The refusal for the first piece of work that keeps a delete from going ahead. */
function deleteBusy(blocked: Array<{ label: string; why: DeleteBlock }>): ResourceLifecycleError {
  const order: DeleteBlock[] = ['thread', 'launched', 'worktree', 'profile']
  const why = order.find((reason) => blocked.some((entry) => entry.why === reason))!
  // The profile's own refusal reads as it always did.
  if (why === 'profile') return new ResourceLifecycleError('busy', 'Cannot trash thread: profile execution is still active')
  const labels = [...new Set(blocked.filter((entry) => entry.why === why).map((entry) => entry.label))]
  return new ResourceLifecycleError('busy', `Cannot trash thread: ${DELETE_BLOCK_REASONS[why]} (${labels.join(', ')})`)
}

/**
 * The refusal while requests a delete touches are in flight. It names why they count when that is not the profile's
 * own work, and always says "requests are still active", so the delete tries again once they settle (`isPassingBusy`).
 */
function requestsBusy(prefix: string, active: Array<{ label: string; why: DeleteBlock }>): string {
  const counts = new Map<string, number>()
  for (const { label } of active) counts.set(label, (counts.get(label) ?? 0) + 1)
  const list = [...counts].map(([key, count]) => `${key}=${count}`).join(', ')
  const order: DeleteBlock[] = ['thread', 'launched', 'worktree', 'profile']
  const why = order.find((reason) => active.some((entry) => entry.why === reason))
  if (!why || why === 'profile') return `${prefix}: profile requests are still active (${list})`
  return `${prefix}: ${DELETE_BLOCK_REASONS[why]}; its requests are still active (${list})`
}

/** A thread's facts a delete compares (`MmsProfileServices.threadWorkspaceFacts`). */
interface ThreadWorkspaceFacts {
  location?: string
  worktree?: string
  /** The worktree is the thread's own (its workspace record), not its parent's folder it shares. */
  ownWorktree: boolean
  projectFolder: boolean
  repositoryId?: string
  projectId?: string
}
/** What a thread's `meta.json` says of where it works. */
type ThreadFacts = Pick<Thread, 'projectId' | 'lineage' | 'workspaceBinding'>

/** The facts of a thread from its `meta.json` in `location` (a thread in the trash is not listed); undefined when unreadable. */
function readThreadFacts(location: string, threadId: string): ThreadFacts | undefined {
  try {
    const path = join(location, 'meta.json')
    if (statSync(path).size > 1024 * 1024) return undefined
    const meta = JSON.parse(readFileSync(path, 'utf8')) as Partial<Thread>
    return meta && meta.id === threadId ? meta : undefined
  } catch {
    return undefined
  }
}

export class MmsProfileServices {
  readonly domains: DomainHandlerRegistry
  readonly config: MousseConfigStore
  readonly settings: SettingsStore
  /** What bots call the owner (docs/plans/what-bots-call-you.md): the only writer of `settings.profile.ownerAddress`. */
  readonly ownerAddress: OwnerAddress
  private forgetBranchNamer?: () => void
  readonly providerAuth: ProviderAuthService
  readonly antigravity: AntigravityProviderService
  readonly claudeSubscription: ClaudeSubscriptionProviderService
  /** The CLI-to-API proxy keys saved in Mousse (`UsageProxyKeyStore`), shared by Claude's and Codex's usage. */
  readonly usageProxyKeys: UsageProxyKeyStore
  /** Codex through `codex app-server`, reusing the terminal `codex login` (never logged out). */
  readonly codex: CodexProviderService
  /** Provider instances of this profile: the agents callers pick by `{ instanceId, model }`. */
  readonly providerInstances: ProviderInstanceService
  /**
   * The speech and usage calls: a provider removed from the profile is refused, whatever key is
   * found for it. Every caller goes through it.
   */
  readonly providerAccess: ProviderAccess
  /** The harness gateway: the only way app code reaches agents and providers. */
  harness?: HarnessGateway
  private harnessImpl?: Harness
  private catalogUnsubscribe?: () => void
  readonly projects: ProjectManager
  readonly applets: AppletStore
  readonly meetings: MeetingStore
  readonly voiceLearning: VoiceLearningService
  readonly threads: ThreadDataStore
  readonly lifecycle: ResourceLifecycleCoordinator
  private readonly threadDeletes: ThreadDeleter
  readonly undoRetention: UndoRetentionSweeper
  /** Stops looking at the projects' folders; set once the start looks. */
  private stopProjectFolderWatch?: () => void
  /** Watches the pull requests of threads that opted in and tells them about checks and reviews. */
  readonly pullRequestWatch: PullRequestWatchService
  /** Lists on each thread the pull requests that came from it, and keeps their state and checks right. */
  private readonly threadPullRequests: ThreadPullRequestService
  readonly storagePolicy: StoragePolicyStore
  /** Storage cleanup rules: the one scheduler for worktree retirement and the trash sweep. */
  readonly storageCleanup: StorageCleanupService
  /** Disk usage for Settings > Storage, measured in the background and cached. */
  readonly storageUsage: StorageUsageService
  /** Deletes threads whose expiry passed (`Thread.expiresAt`). */
  readonly threadExpiry: ThreadExpiryService
  /** Clears expired `{ mode: 'until', until }` hides (`Thread.hide`). */
  readonly threadHide: ThreadHideService
  /** Deletes incognito chats no window shows (`Thread.incognito`). */
  readonly incognitoReaper: IncognitoThreadReaper
  readonly orchestrator: OrchestratorService
  readonly scheduled: ScheduledJobService
  readonly agents: AgentRegistry
  readonly tasks: TaskQueue
  readonly events: MmsEventBus
  /**
   * The sequence of the newest event this daemon pushed to its windows. The protocol server sets it while it
   * serves this profile; a routed call reports it as the revision of what it read.
   */
  protocolSequence: () => number = () => 0
  /**
   * Sends the actions of a thread that another of the user's computers runs to that computer. Set by
   * the Bridge service while it is composed and cleared when it closes; the handlers consult it first.
   */
  threadRouter?: ThreadRouterPort
  /**
   * Sends a window's calls about a bot of another of the user's computers to that computer. Set by the Bridge service
   * with `threadRouter`; the handlers consult it before the thread router.
   */
  botRouter?: BotRouterPort
  /** The terminals other computers opened here, set while Bridge is on. */
  routedTerminals?: RoutedTerminalsPort
  /** The devices paired with this computer and what each may do here, for Settings → Devices, `mousse-cli` and other computers. */
  readonly deviceAccess = new DeviceAccessHost(this)
  /** Who sees which bot here from another device, set while Bridge is on. */
  botReach?: BotReachPort
  /** What work here reaches other computers with, their bots too. Set by the Bridge service with `botRouter`. */
  workExit?: WorkExit
  /**
   * Another device's name as Settings, Devices names it, for words a bot says about it (an offer names the computer it
   * is for). Set by the Bridge service; absent while it is off.
   */
  deviceName?: (node: string) => string | undefined
  /**
   * The threads, projects and statuses of the user's other computers, merged into this computer's lists
   * for windows. Set and cleared with `threadRouter`; empty while routing is off.
   */
  remoteLists?: RemoteListsPort
  /** The automations of the user's other computers, for windows' Automations page. Set and cleared with `threadRouter`. */
  remoteAutomations?: RemoteAutomationsPort
  readonly net: NetService
  /** This computer's key and id, loaded at startup whether or not networking is on. */
  readonly computer: ComputerIdentity
  /** The engine side of networking (Phase 1a): pairings and their sessions, with or without v1. */
  readonly netEngine: NetEngineService
  /** The other computers Bridge reaches, over v1 (while on) and engine pairings. */
  readonly peers: PeerDirectory
  /** The names given devices on this computer only (Settings → Devices). */
  readonly deviceNicknames: DeviceNicknames
  private updateRolloutsInstance?: UpdateRollouts
  readonly groups: GroupService
  readonly computerGroups: ComputerPersonalClient
  readonly groupResponders: GroupResponders
  readonly channelReads: ChannelReads
  readonly channelRollups: ChannelRollups
  readonly channelSchedules: ChannelSchedules
  /** Work that bots give to bots in other channels of a Group. */
  readonly channelHandoffs: ChannelHandoffs
  readonly channelTools: ChannelTools
  /** The window's side of Group bots: this computer's, and a new one on another of the person's computers. */
  readonly computerResponders: ComputerResponders
  /** What another of the person's computers may ask for here. */
  readonly servedResponders: ServedResponders
  /** What an earlier version kept of its Group bots' replies (`savedReplies.ts`). */
  private readonly groupBotReplies: ReturnType<typeof fileBridgeStore>
  /** Groups this profile created on Mousse Plus (issue #3287). */
  readonly hostedGroups: HostedGroups
  /** Which bot made each Group for its owner, and has their say there. */
  readonly groupCreators: GroupCreators
  /** Group setups that this profile's bots propose. Absent without personal bots. */
  groupSetups?: GroupSetups
  /** Self-hosted account-devices join coordinator (stays inert while disabled). */
  readonly accountDevices: AccountDevicesService
  private managedHosted?: ManagedHosted
  /** What the other devices of this Mousse ID hear when this computer's Groups change. */
  readonly groupsMark = new GroupsMark(
    () => this.netEngine.plus.linked(),
    () => this.netEngine.peerRows()
  )
  private bridgeService?: BridgeProfileService
  private speechRelayInstance?: SpeechRelay
  private browserHostInstance?: BrowserHostTransport
  private agentBrowserInstance?: AgentBrowser

  /** Phone speech requests waiting for, or served by, this profile's Mousse windows. */
  get speechRelay(): SpeechRelay {
    this.speechRelayInstance ??= new SpeechRelay(systemClock)
    return this.speechRelayInstance
  }

  /** Local MMS <-> Electron main browser host transport for this profile. */
  get browserHost(): BrowserHostTransport {
    this.browserHostInstance ??= new BrowserHostTransport({
      profileId: this.profileId,
      // Bots' and threads' browser sessions to erase wait here until a desktop app erases them.
      forgetQueueFile: join(this.homeDir, 'browser-forget-queue.json'),
      authorizeThread: (threadId) => {
        const state = this.threads.lifecycleStore.get(threadId)?.state
        if (state && state !== 'active') return null
        const thread = this.threads.getThread(threadId)
        if (!thread) return null
        const botId = this.personalBots?.liveBotOfThread(threadId)
        const homeThreadId = botId ? this.personalBots?.homeOf(threadId) : undefined
        return { id: thread.id, archivedAt: thread.archivedAt, node: thread.node, runsOn: thread.runsOn,
          botOwned: thread.botOwned, ...(thread.localOnly ? { localOnly: true as const } : {}),
          ownerBot: botId ? { botId, ...(homeThreadId ? { homeThreadId } : {}) } : undefined }
      },
      downloadDir: (threadId, session) =>
        session.kind === 'bot'
          ? join(botFilesFolder(this.homeDir, session.botId), 'downloads')
          : join(this.threads.getThreadDir(threadId), 'downloads')
    })
    return this.browserHostInstance
  }

  /** Shared native browser for a live bot's own threads; independent threads stay isolated. */
  get agentBrowser(): AgentBrowser {
    if (!this.agentBrowserInstance) {
      const asks = threadBrowserAsks({
        questions: this.questions,
        browser: () => this.agentBrowserInstance,
        hostAttached: () => this.browserHost.attached,
        answer: (record) => this.orchestrator.answerBrowserStep(record),
        close: (threadId, reason, only) => this.orchestrator.closeOpenQuestions(threadId, reason, only)
      })
      this.agentBrowserInstance = new AgentBrowser({
        host: this.browserHost,
        // A bot's saved sign-in passwords, typed only in its own browser and only on their own site.
        signInSecrets: vaultSignInSecrets(() => this.secretVault),
        botThread: (threadId) => this.personalBots?.liveBotOfThread(threadId) !== undefined,
        onPersonClosed: ({ threadId, runId }) => {
          try {
            this.runEngine?.inbox.append({
              threadId,
              starter: this.runEngine.store.starterOf(runId),
              runId,
              kind: 'reconcile_notice',
              payload: {
                text: 'A person closed the browser tab you were using. Decide whether to open a new tab, use another tab, or continue without the browser.'
              }
            })
          } catch {
            // A thread without a run store still sees the closed tab via AgentBrowser.
          }
        },
        // A bot's work has a card of its own in its chat, and a turn of its chat waits in the call.
        parkHumanAsk: (ask) => this.personalBots?.parkBrowserAsk(ask) ? ask.askId
          : this.personalBots?.liveBotOfThread(ask.threadId) ? undefined : asks.park(ask),
        onParkedAskEnded: (event) => {
          this.personalBots?.browserAskEnded(event.tabId, event.askId, event.outcome)
          asks.ended(event)
        }
      })
      this.agentBrowserInstance.onTargetChanged((threadId, tabId) => {
        const localOnly = this.threads.getThread(threadId)?.localOnly === true
        const home = !localOnly && this.personalBots?.liveBotOfThread(threadId) ? this.personalBots.homeOf(threadId) : undefined
        this.browserHost.publishTarget(threadId, tabId, home)
      })
    }
    return this.agentBrowserInstance
  }

  /** The branch and folder a thread works in, from Mousse's record and Git's files (`git.heads`). */
  threadHead(threadId: string, fresh = false): Promise<GitThreadHead> {
    return threadHead(this.getProfileHomeDir(), async () => {
      const known = await this.threads.peekThreadLocation(threadId)
      return known && { directory: known.directory, placement: known.thread ? threadPlacement(known.thread) : undefined }
    }, fresh)
  }

  /** The folder behind a followed thread, project or browsed folder; none while a thread's worktree is not on disk. */
  private async placeOf({ threadId, projectId, root }: FollowedFolder): Promise<FollowedPlace | undefined> {
    if (root) return { folder: root }
    const inProject = (id: string | undefined) => {
      const project = id ? this.projects.getProject(id) : undefined
      return project && { folder: project.path, projectId: project.id }
    }
    if (!threadId) return inProject(projectId)
    const head = await this.threadHead(threadId)
    if ('project' in head || ('own' in head && head.lifecycle === 'unprovisioned')) return inProject(this.threads.getThread(threadId)?.projectId)
    return 'own' in head && head.folder ? { folder: head.folder } : undefined
  }

  private domainService(): BridgeProfileService {
    this.net.runtime()
    if (!this.bridgeService) throw new Error('Bridge profile composition is unavailable')
    return this.bridgeService
  }
  get bridge(): BridgeProfileService {
    // Bridge is on with v1's Bridge feature or with the engine.
    if (!this.netEngine.on()) this.net.assertEnabled()
    return this.domainService()
  }
  /** Windows that show bot notifications attached or left: what came while none was open is told once one is. */
  setTellingWindows(count: number): void {
    this.tellingWindows = count
    this.personalBots?.setTellingWindows(count)
    this.bridgeService?.remoteTellings.attach(count)
  }
  /** A bot was marked here (`bots.marks.set`): what is held of another computer's bot now muted or hidden goes. */
  botMarksChanged(): void {
    this.bridgeService?.remoteTellings.marksChanged()
  }

  readonly worktrees: WorktreeManager
  /** The installation's one worktree list, the same for every profile (`WorktreeList`). */
  readonly worktreeList: WorktreeList
  /** Takes this profile's in-use check off the worktree list when the profile stops. */
  private dropWorktreeUseCheck?: () => void
  readonly ptyManager: PtyManager
  readonly mcpRegistry: McpRegistry
  readonly mcpManager: McpManager
  readonly skillsRegistry: SkillsRegistry
  /** Installed extensions, their registries and connections (`extensions.*`). */
  readonly extensions: ExtensionDomainServices & {
    bridge: ExtensionIntegrationBridge
    search: ExtensionSearchService
    keyPool: ExtensionKeyPool
    searchAvailability: SearchAvailabilityStore
    searchFailover: SearchFailoverRouter
    searchMigration: SearchKeyMigration
    ready: Promise<unknown>
  }
  /** Extension side panel sessions and media leases (`extensions.panel.*`); set with `extensions`. */
  extensionPanels!: ExtensionPanelDomainServices
  readonly fileService: FileService
  readonly gitService: GitService
  readonly lineEditStats: LineEditStatsStore
  /** Phase 4 multi-tenant thread runtimes (agents/tasks/PTY ownership). */
  readonly threadRuntimes: ThreadRuntimeManager
  /** The folders windows and other computers show, and the one event that says one changed (`files.changed`). */
  readonly followedFolders: FollowedFolders
  /** Profile Run Engine (`<profileHome>/run/run.db`); Phase 1 dual-writes beside the orchestrator. */
  readonly runEngine: RunEngine
  /** Personal bots (PR 6 §4). */
  /** Null when `bots.db` could not be opened: bots are unavailable, every other thread works. */
  readonly personalBots: BotEngine | null
  /** The personal bots' store. */
  private personalBotStore: BotStore | null = null
  /**
   * How a bot's wake sees a thread on another computer: followed there through the routed reads, and its run's end told
   * to the bots as a run's end here is (`RemoteWakeThreads`).
   */
  private readonly remoteBotWakes = new RemoteWakeThreads({
    reads: () => this.orchestrator.remoteWakeSource().reads(),
    describe: (node, remoteThreadId) => this.orchestrator.remoteWakeSource().describe(node, remoteThreadId),
    // The reads are of one who may make them; when none may, the first one's refusal ends the wait.
    wanted: (threadId) => {
      const starters = this.personalBots?.waitingOnThread(threadId) ?? []
      return starters.find((starter) => this.net.access.mayLeave(starter)) ?? starters[0]
    },
    ended: (threadId, ended) => this.personalBots?.threadRunEnded(threadId, ended)
  })

  /** Follows the runs of bots' work on other computers, so each end reaches its bot (`RemoteWorkRuns`). */
  private readonly remoteBotWork = new RemoteWorkRuns({
    reads: () => this.orchestrator.remoteWakeSource().reads(),
    computer: (node, remoteThreadId) => this.orchestrator.remoteWakeSource().describe(node, remoteThreadId).computer,
    open: (jobId, runId) => this.personalBots?.openRemoteWork(jobId, runId),
    ended: (work, end) => this.personalBots?.remoteWorkEnded(work, end)
  })

  threadAnswerBot(botId: string) {
    const row = this.botStore?.registry(botId)
    if (!row || row.deletedAt) return undefined
    const bot = this.personalBots?.definitionOf(botId)
    return bot?.owner.kind === 'person' && bot.owner.id === 'self' && bot.placement.kind === 'this_computer' ? bot : undefined
  }
  /** How many windows show bot notifications (`bots.telling.v1`): this computer's own bots and other computers' bots. */
  tellingWindows = 0
  /** The bots' hidden model choice; also lists the Settings bot model choices (`holdable`). */
  readonly botModels: BotModelChooser
  /** Usage limits met by any of the profile's requests, shared by bots' model choice and Automatic thread naming. */
  readonly usageLimits = new UsageLimitTracker()
  /** Which bots are private, in `<profile>/bots/private.json`. */
  readonly botPrivacy: BotPrivacyStore
  /** Which bots here take offered messages (issue #2490); Make private closes a bot. */
  readonly botOfferAccess: BotSwitchStore
  /** Pin, hide, mute and marked unread on every bot this computer lists, in `<profile>/bots/bot-marks.json`. */
  readonly botMarks: BotMarksStore
  /** Bots' schedules: automations whose Who is the bot, in the shared scheduled-job store. */
  readonly botSchedules: BotScheduleBook
  /** A bot's home thread (a deleted bot's too): its runs use only that bot's own browser tabs. */
  isBotHomeThread(threadId: string): boolean {
    try { return this.botStore?.isHomeThread(threadId) ?? false } catch { return false }
  }
  private readonly botStore: BotStore | null
  /** The bot service's one internet monitor (`createBotInternet`): every bot turn's, chat and work alike. */
  private botInternet: BotInternet | null = null
  /** The daily purge of deleted bots past their 30 days, also while the schedulers are off. */
  private botSweepTimer: ReturnType<typeof setInterval> | null = null
  private usageInvalidatedUnsubscribe?: () => void
  private credentialsChangedUnsubscribe?: () => void
  /** Phase 5 (SPEC §15.1): durable bearer credentials of the Mousse MCP server. */
  readonly mcpCredentials: McpCredentials
  /** Phase 5: Mousse's tools for vendor runtimes over MCP Streamable HTTP on 127.0.0.1. */
  readonly mcpServer: MousseMcpServer
  private runEffectWorker: EffectWorker | null = null
  private runReconciler: Reconciler | null = null
  private daemonHeartbeat: ReturnType<typeof setInterval> | null = null
  /** Detaches the inbox listener that runs reconciler rule 4 promptly. */
  private stopInboxWakes: (() => void) | null = null
  /** Daemon-owned pending questions, one instance per profile. */
  readonly questions: UserQuestionService
  readonly modeRegistry: ModeRegistry
  readonly profileId: string
  readonly integrationContext: IntegrationRuntimeContext
  readonly platform: MmsProfilePlatform

  private readonly scheduledStore: ScheduledJobStore
  private readonly scheduledWebhookServer: ScheduledWebhookServer
  private readonly webhookSecretCache: WebhookSecretCache
  private webhookRetryTimer: NodeJS.Timeout | null = null
  /** Set when the profile starts shutting down: the webhook listener is not started or retried again. */
  private webhooksClosed = false
  private started = false
  private startOperation?: Promise<void>
  private stopped = false
  /**
   * The daemon leaves the start's slow passes (the lifecycle pass, the runtime pass, the search index's first sweep) for
   * after it is ready (`startAfterReadyWork`); every other owner runs them during its start, as before.
   */
  private readonly deferStartupWork: boolean
  /** Whether the daemon is ready, as its profile host knows it: a profile started after that begins its deferred work at once. */
  private daemonReady: () => boolean = () => false
  /** Settles once the start's lifecycle pass is done: deletes and cleanup runs wait for it (`untilStartupLifecycleDone`). */
  private startupLifecycleDone: Promise<void> = Promise.resolve()
  private finishStartupLifecycle: () => void = () => undefined
  private deferredStartupWork?: Promise<void>
  private startupWorkStopped = false
  /** Cancels the post-ready sweep of single requests' places, while it waits. */
  private cancelPlaceSweep?: () => void
  /** Cancels the passes that checkpoint Antigravity's idle conversations. */
  private cancelConversationSettle?: () => void
  private readonly requests = new OwnedWorkBarrier()
  private stopOperation?: Promise<void>
  private readonly ownerHandle: MmsOwnerHandle | null
  private readonly homeDir: string
  private readonly installationHome: string

  /** A bot's files folder in this profile (`<profile>/bots/files/<botId>`), whether or not the bot is kept here. */
  botFilesFolder(botId: string): string {
    return botFilesFolder(this.homeDir, botId)
  }

  constructor(
    config: MousseConfigStore,
    opts: MmsOptions | undefined,
    ownerHandle: MmsOwnerHandle | null,
    homeDir: string,
    shared: {
      /** The profile's own keys; stopped with it. */
      providerAuth: ProviderAuthService
      domains: DomainHandlerRegistry
      installationHome: string
      personal?: boolean
      profileId?: string
      /** The profile's integration secrets and model APIs may use the daemon's environment (the Default profile only). */
      inheritProcessEnvironment?: boolean
      includeExternalCliConfigs?: boolean
      /** The installation's profiles: an agent install another profile uses counts only while it is listed. */
      listProfiles?: () => Array<{ id: string; displayName?: string }>
      /** Whether another profile still has an unmoved provider entry `instanceId` (the profile host's answer for a profile it builds). */
    }
  ) {
    // First: a profile refused here has nothing else open.
    const runStore = openRunStore(homeDir)
    this.config = config
    this.ownerHandle = ownerHandle
    this.deferStartupWork = opts?.ownerKind === 'daemon'
    this.homeDir = homeDir
    this.installationHome = shared.installationHome
    this.domains = shared.domains
    this.profileId = shared.profileId ?? 'default'
    this.questions = new UserQuestionService()
    this.modeRegistry = new ModeRegistry({
      profileRoot: homeDir,
      includeExternalCliConfigs: shared.includeExternalCliConfigs ?? !shared.personal
    })
    this.events = new MmsEventBus()
    this.settings = new SettingsStore(config)
    // A bot's turn taking or spending the chat ask shows in every window at once (their setup fields hide).
    this.ownerAddress = new OwnerAddress(config, undefined, () => this.ownerAddressChanged())
    // Before anything reads or moves a worktree: the folders this profile chose for them are Mousse's (`worktreeLayout`).
    setWorktreeFolders(homeDir, this.settings.get().storage)
    this.providerAuth = shared.providerAuth
    // The built-in instances' launch settings and sign-out live in their instance config (the
    // gateway's); the vendor services read them from there and save through `configure`.
    const launchOf = (instanceId: string) => () => this.harnessImpl?.launchFor(instanceId) ?? {}
    // Bot processes (Bot Phase 1 §5.9): the runtimes report each one by pid and thread, and the
    // profile's registry supervises it outside the daemon's loop. The drivers are built before
    // `bots.db` opens, so the registry is bound later; a report before then (or without bots) is
    // refused, and the runtime ends that process.
    let botProcesses: BotProcessRegistry | undefined
    const superviseBotProcess = (pid: number, threadId: string): void => {
      if (!botProcesses) throw new Error(BOT_SUPERVISOR_MISSING)
      botProcesses.attachThread(threadId, pid)
    }
    const signedOutOf = (instanceId: string) => () => this.harnessImpl?.signedOutInMousse(instanceId) ?? false
    const saveLaunchOf = (instanceId: string) => async (patch: CliProviderConfigPatch) => {
      if (!this.harnessImpl) throw new Error('Providers are not ready yet')
      await this.harnessImpl.instances.configure(instanceId, patch)
    }
    this.antigravity = new AntigravityProviderService(
      homeDir,
      shared.installationHome,
      this.questions,
      undefined,
      {
        launch: launchOf(ANTIGRAVITY_INSTANCE_ID),
        telemetryArgs: () => this.harnessImpl?.enforcedFor(ANTIGRAVITY_INSTANCE_ID).args,
        saveLaunch: saveLaunchOf(ANTIGRAVITY_INSTANCE_ID)
      }
    )
    this.antigravity.hooks.changed = () => this.harnessImpl?.vendorStateChanged(ANTIGRAVITY_INSTANCE_ID)
    this.antigravity.hooks.installProgress = (message) =>
      this.events.emit({ channel: 'providers:install', data: { instanceId: 'antigravity', type: 'progress', message } })
    // Every profile uses the terminal Claude sign-in, like Codex. Both find their CLI through the
    // gateway (the inherited PATH first, then the login shell's) and start through its spawn path.
    // The CLI-to-API proxy keys saved in Mousse, one per proxy origin: Claude's usage and a Codex entry on
    // the same proxy read the same key. Kept where Claude's usage first saved them.
    const usageProxyKeys = new UsageProxyKeyStore(join(homeDir, 'providers', 'claude-subscription', 'usage-proxy-keys.json'))
    this.usageProxyKeys = usageProxyKeys
    this.claudeSubscription = new ClaudeSubscriptionProviderService(homeDir, this.questions, {
      proxyKeys: usageProxyKeys,
      findBinary: () => this.harnessImpl?.findBinaryFor(CLAUDE_INSTANCE_ID),
      runAuth: harnessAuthRunner(CLAUDE_INSTANCE_ID),
      launchConfig: launchOf(CLAUDE_INSTANCE_ID),
      // The entry's telemetry switch (Settings → Providers), set last on every process.
      telemetryEnv: () => this.harnessImpl?.enforcedFor(CLAUDE_INSTANCE_ID).env,
      signedOut: signedOutOf(CLAUDE_INSTANCE_ID),
      saveLaunch: saveLaunchOf(CLAUDE_INSTANCE_ID)
    })
    this.codex = createCodexProviderService(homeDir, this.questions, {
      findBinary: () => this.harnessImpl?.findBinaryFor(CODEX_INSTANCE_ID) ?? findCodexBinary(),
      launch: (launch) => {
        recordHarnessSpawn({ instanceId: CODEX_INSTANCE_ID, purpose: 'app-server', command: launch.binary, args: launch.args, env: launch.env })
        return spawnCodexAppServer(launch)
      }
    }, {
      launch: launchOf(CODEX_INSTANCE_ID),
      telemetry: () => this.harnessImpl?.enforcedFor(CODEX_INSTANCE_ID),
      signedOut: signedOutOf(CODEX_INSTANCE_ID),
      saveLaunch: saveLaunchOf(CODEX_INSTANCE_ID),
      modelRoute: () => this.harnessImpl?.modelRouteFor(CODEX_INSTANCE_ID)
    })
    this.providerInstances = new ProviderInstanceService({
      providerAuth: this.providerAuth,
      store: configInstanceStore(config)
    })
    this.providerAccess = createProviderAccess(this.providerAuth, this.providerInstances)
    this.integrationContext = {
      profileId: this.profileId,
      profileRoot: homeDir,
      secrets: createProfileSecretAdapter({
        profileRoot: homeDir,
        inheritProcessEnv: !shared.personal || shared.inheritProcessEnvironment === true
      })
    }
    this.mcpRegistry = new McpRegistry(this.integrationContext)
    this.skillsRegistry = new SkillsRegistry(this.integrationContext)
    this.mcpManager = new McpManager(this.mcpRegistry, this.settings, opts?.openExternal)
    this.fileService = new FileService()
    this.gitService = new GitService()
    this.lineEditStats = new LineEditStatsStore(homeDir)
    this.providerAuth.chatTokens = (providerId) => this.lineEditStats.providerDays(providerId)

    const repoRoot = opts?.repoRoot ?? process.env.MOUSSE_REPO_ROOT ?? process.cwd()
    this.worktrees = new WorktreeManager(repoRoot, shared.installationHome)
    this.worktreeList = worktreeListFor(shared.installationHome)
    // The list is the installation's: a worktree is in use when any live profile uses it.
    this.dropWorktreeUseCheck = this.worktreeList.addUseCheck(this.profileId, (record) => this.worktreeInUse(record))
    this.agents = new AgentRegistry()
    this.tasks = new TaskQueue()
    this.ptyManager = new PtyManager()

    this.projects = new ProjectManager(homeDir)
    this.threads = new ThreadDataStore(this.projects, homeDir, {
      profileId: this.profileId,
      computerOf: (pairing) => this.netEngine?.computers()?.computerOf(pairing as NodeId)
    })
    this.applets = new AppletStore(homeDir, id => this.threads.getThreadDir(id), applet => {
      this.events.emit({ channel: 'protocol:event', data: { type: 'applets.stateSaved', data: applet, threadId: applet.threadId } })
    })
    this.meetings = new MeetingStore(homeDir, active => {
      this.events.emit({ channel: 'protocol:event', data: { type: 'meetings.activeChanged', data: { active } } })
    })
    this.voiceLearning = profileVoiceLearning(this, homeDir)
    this.projects.setThreadStore(this.threads)
    this.platform = new MmsProfilePlatform(this)
    this.extensions = this.createExtensions(homeDir)

    // The run engine and thread store coordinate the transcript and queue for every client.
    this.runEngine = new RunEngine({ store: runStore })
    this.orchestrator = new OrchestratorService(
      this.runEngine,
      this.agents,
      this.tasks,
      this.worktrees,
      this.ptyManager,
      this.settings,
      this.providerAuth,
      this.mcpManager,
      this.skillsRegistry,
      this.fileService,
      this.gitService,
      this.lineEditStats,
      this.projects,
      { questions: this.questions, modeRegistry: this.modeRegistry, threadStore: this.threads }
    )
    // The usage limits the profile met, in memory: bots' model choice and Automatic naming skip an entry (or one of
    // its models) at its limit until the reset, whichever of them met it.
    this.orchestrator.setUsageLimits(this.usageLimits)
    // New worktree branches of this profile's threads are named by its title model, as Settings → Storage → Branches says.
    this.forgetBranchNamer = registerBranchNamer(homeDir, {
      settings: () => this.settings.get().branches,
      ask: (request, signal) => this.orchestrator.askBranchName(request, signal)
    })
    // The agent tools take a thread reference (`cmp_<computer>:<thread>`) as a window does, read when a call names one.
    this.orchestrator.setThreadRefPlaces(threadRefPlacesOf(this, (id) => !this.threads.getThread(id)))
    // Extensions (Mousse Extensions Rule 7): discovery lists every active extension; an ordinary thread gets one only
    // under its thread policy, project override and mute, read here, at listing and at dispatch (relay, Pi, skills).
    this.orchestrator.setThreadExtensionChecker((extensionId, subject) => this.extensions.bridge.isEnabledForNow(extensionId, subject))
    this.orchestrator.setExtensionSearchRoute(this.extensions.searchFailover)
    this.mcpCredentials = new McpCredentials(this.runEngine.store)
    this.mcpServer = new MousseMcpServer({
      credentials: this.mcpCredentials,
      registry: this.bindExtensionPanelTools(this.orchestrator.mcpToolRegistry()),
      relay: this.orchestrator.relayHandler(),
      boundary: this.orchestrator.mcpToolBoundary(),
      attribute: (threadId, meta) => this.orchestrator.attributeMcpCall(threadId, meta),
      compactToolSchemas: (provider) =>
        this.providerInstances.get(provider)?.driver === 'antigravity' ||
        provider === 'antigravity' ||
        provider.startsWith('antigravity:')
    })
    this.orchestrator.setAppletStore(this.applets)
    this.orchestrator.setWebPictures(() => this.webPictures)
    this.orchestrator.setAgentBrowser(this.agentBrowser)
    // Registry agents install once per installation; each profile records which versions it uses.
    const agentRegistry = new AcpRegistry({ cachePath: join(shared.installationHome, 'agents', 'registry.json') })
    const agentInstalls = new AgentInstalls({
      installationHome: shared.installationHome,
      profileId: this.profileId,
      registry: agentRegistry,
      liveInstances: () => Object.keys(this.providerInstances.list()),
      ...(shared.listProfiles ? { listProfiles: shared.listProfiles } : {})
    })
    // The harness gateway over this profile's instances: one runtime per instance, built by its
    // driver. Built-in instances share the profile's vendor services (usage, Settings) above.
    this.harnessImpl = createHarnessGateway({
      profileHome: homeDir,
      installationHome: shared.installationHome,
      instanceMap: this.providerInstances,
      drivers: [
        piDriver({
          credentials: () => this.providerAuth,
          // `pi:*` instances run on Pi's agent when this build ships its runtime (PR 2 §5).
          rpc: piRpcProfileOptions({
            auth: () => this.providerAuth,
            runtime: findPiRuntime(),
            env: this.providerAuth.environmentKeys === false ? withoutProviderKeys(process.env) : process.env,
            customModels: (instanceId) => decodeModelPrefs(config.getProvidersSection().modelPrefs?.[instanceId]).custom,
            registry: () => this.orchestrator.mcpToolRegistry(),
            // Mousse stays the only refresher of an OAuth sign-in; Pi gets the access token only.
            oauth: piOAuthBroker(this.providerAuth),
            onBotProcess: superviseBotProcess
          })
        }),
        claudeCodeDriver({
          builtIn: () => this.claudeSubscription,
          // Skill resolution follows the instance's environment (its own CLAUDE_CONFIG_DIR, if any).
          integrations: (env) => new ClaudeIntegrationResolver({
            mcpRegistry: this.mcpRegistry,
            mcpManager: this.mcpManager,
            skillsRegistry: this.skillsRegistry,
            settings: this.settings,
            secrets: this.integrationContext.secrets,
            pluginRoot: join(homeDir, 'providers', 'claude-subscription', 'skill-plugins'),
            env
          })
        }),
        codexDriver({ builtIn: () => this.codex, proxyKeys: () => this.usageProxyKeys }),
        antigravityDriver({ builtIn: () => this.antigravity }),
        acpDriver({ agents: agentInstalls }),
        cursorDriver(),
        opencodeDriver({ agents: agentInstalls, registry: agentRegistry })
      ],
      // Search, and the icons snapshots carry (cached under `<installationHome>/agents/icons`).
      registry: agentRegistry,
      questions: this.questions,
      prefs: {
        read: () => config.getProvidersSection().modelPrefs,
        write: (modelPrefs) => config.updateProvidersSection({ modelPrefs })
      },
      names: {
        read: () => config.getProvidersSection().modelNames,
        write: (modelNames) => config.updateProvidersSection({ modelNames })
      },
      cwd: () => this.worktrees.getRepoRoot(),
      piDisplayName: (providerId) => this.providerAuth.getProviderDisplayName(providerId),
      voices: () => this.providerAuth.voiceSignature?.(),
      // Linux: each turn starts on the desktop's current display; Mousse's own environment follows it too.
      graphicalSession: syncProcessGraphicalSession,
      // A moved entry's device default follows it to the agent; its title model becomes Automatic.
      defaults: {
        rewrite: (from, to) => {
          const { patch, rewritten } = rewriteMovedDefaults(this.settings.get(), from, to)
          if (patch) this.settings.set(patch)
          return rewritten
        }
      }
    })
    this.harness = this.harnessImpl
    // A background catalogue refresh reaches the pickers as a snapshots event.
    this.catalogUnsubscribe = this.providerAuth.onCatalogChanged?.(() => this.harnessImpl?.catalogChanged())
    // Account/credential changes immediately drop cached limits and fence stale in-flight writes.
    this.usageInvalidatedUnsubscribe = this.harnessImpl.instances.onUsageInvalidated?.((instanceId) =>
      usageStore(this).invalidate(instanceId === 'claude' ? CLAUDE_USAGE_ID : instanceId)
    )
    this.credentialsChangedUnsubscribe = this.providerAuth.onCredentialsChanged?.((providerId) => usageStore(this).invalidate(providerId))
    this.harnessImpl.startModelRefreshSchedule()
    this.orchestrator.setHarness(this.harnessImpl)
    // Personal bots (PR 6): their own database under `<profileHome>/bots/`, which older builds never open.
    // A `bots.db` that cannot be opened (corrupt, newer schema) fails closed for bots only: the
    // profile opens, its other threads work, and bot methods report bots unavailable.
    const harness = this.harnessImpl
    // The bots' hidden model (§5.6): the ready providers in this device's scope that can hold the bot.
    const botModels = createBotModelResolver({
      snapshots: () => harness.instances.snapshots({ kind: 'device' }),
      models: (instanceId) => harness.catalog.models(instanceId, { kind: 'device' }),
      hold: { canHoldBot: (instanceId, policy, model) => harness.canHoldBot(instanceId, policy, model) },
      // Settings → Models → Bots: blank is Automatic.
      defaultModel: () => {
        const chosen = this.settings.get().botModel
        const instanceId = chosen?.instanceId
        return instanceId && chosen?.model ? { instanceId, model: chosen.model } : undefined
      },
      usageLimits: this.usageLimits
    })
    this.botModels = botModels
    // Activity chips (§5.8): live as `bots.activity` through the engine, rolled up into each message.
    const botActivity = createBotActivitySink({
      emit: (event) => this.personalBots?.publishActivity(event),
      chipContext: (ctx) => ({ filesFolder: botFilesFolder(homeDir, ctx.botId), home: homedir() })
    })
    let botMemory: BotMemoryStore | undefined
    // A bot's pictures (#1088): on an account that can make them, through Mousse's own provider code, saved in its files folder.
    const botImages = new BotImageMaker({
      filesFolder: (botId) => botFilesFolder(homeDir, botId),
      pick: (botId) => this.personalBots?.imagePick(botId) ?? null,
      snapshots: () => harness.instances.snapshots({ kind: 'device' }),
      imageModels: (instanceId) => harness.imageModels(instanceId),
      generate: (request) => harness.generateImage(request),
      log: (message, details) => console.warn(message, details)
    })
    this.botPrivacy = new BotPrivacyStore(join(homeDir, 'bots'))
    this.botOfferAccess = new BotSwitchStore(join(homeDir, 'bots'), BOT_OFFERS_FILE)
    // Read on first use (the Bots list asks once it shows), never here.
    this.botMarks = new BotMarksStore(join(homeDir, 'bots'))
    // Looked up now, so a bot's Runs on has this computer's name when it is first opened.
    computerNameIfKnown()
    // What threads' agents and bots leave running in the background: one service, each caller's own environment.
    const backgroundJobs = new BackgroundJobService()
    this.backgroundJobs = backgroundJobs
    const opened = openPersonalBots({
      profileHome: homeDir,
      // Read when the owner answers a card, long after both are there.
      groupStillAlone: (asked, lent) => this.groupResponders.stillAlone(asked, lent),
      threadWords: (threadId, runId) => turnWords(this.threads.loadThreadData(threadId).messages.map((row) =>
        row.turnId === runId && row.streaming ? { ...row, streaming: false, incomplete: true } : row
      ), runId),
      webPictures: () => this.webPictures,
      applets: () => this.applets,
      backgroundJobs,
      threads: {
        // Every thread the bot engine makes is the bot's: no thread list or search shows it.
        ensureExecutionThread: (key, name, projectId, ownership) => this.threads.ensureExecutionThread(key, name, projectId, ownership, { botOwned: true, ...(ownership?.unwritten ? { unwritten: true } : {}) }),
        // A subagent's thread whose delegation was refused: removed while nothing has used it.
        discardUnusedThread: (threadId, ownedBy) => this.threads.discardUnusedThread(threadId, ownedBy ? { ownedBy } : undefined),
        // A bot moved back here: a thread of its own, archived when it moved away, comes back from Archived.
        restoreArchived: (key) => {
          const id = executionThreadId(key)
          if (!this.threads.getThread(id)?.archivedAt) return false
          this.threads.setThreadArchived(id, false, true)
          return true
        },
        threadState: (threadId) => {
          const record = this.threads.lifecycleStore.get(threadId)
          if (record && record.state !== 'active') return 'trashed'
          return this.threads.getThread(threadId) ? 'active' : record ? 'trashed' : 'missing'
        }
      },
      // A deleted bot's home thread: like the lifecycle RPCs, wait briefly for other requests to
      // finish, and retry a busy refusal a few times before reporting it.
      trashThread: async (threadId) => {
        for (let attempt = 0; ; attempt += 1) {
          // Only requests the delete touches are waited for (`deleteGuard`).
          await this.waitForDeleteRequests(threadId, 2_000).catch(() => {})
          try {
            // Through the one delete: it is archived, then deleted for good; its worktrees are saved as the deleted thread's.
            return await this.deleteThreadForGood(threadId, { internal: true })
          } catch (error) {
            const busy = error instanceof Error && 'code' in error && (error as { code?: unknown }).code === 'busy'
            if (!busy || attempt >= 2) throw error
            await new Promise((resolve) => setTimeout(resolve, 500))
          }
        }
      },
      runs: () => this.runEngine,
      prepareThread: (threadId, instanceId) => this.orchestrator.prepareThread(threadId, instanceId),
      // What a bot's wakes wait on: one of the owner's threads it may see, and a pull request of one of their projects.
      // One on another computer is followed there (`remoteBotWakes`) and answered from what was last seen there.
      wakeThread: (from, threadId, runId, settled) => isQualifiedId(threadId) ? this.remoteBotWakes.state(threadId, runId) : wakeThreadState(this.wakeThreadDeps((caller, id) => !('refused' in botThreadReach(this.orchestrator.mcpToolHost(), this.runEngine, caller, id))), from, threadId, runId, settled),
      remoteWakeThread: (threadId, starter) => this.remoteBotWakes.prime(threadId, starter),
      followRemoteWork: (work) => this.remoteBotWork.follow(work),
      remoteStanding: (threadId) => remoteStandingOf(this.remoteLists, threadId),
      pullRequestState: (repo, number, fresh) => this.wakePullRequestState(repo, number, fresh),
      // The threads a bot started (`startedByBotHere`: from its threads now, or naming it), hidden ones too, and how each
      // stands: the bot is busy while any of them works. Of those done, only the ones not archived and updated in the last
      // six hours ("Recent").
      // Those it started on the user's other computers too, as the merged lists show them and how each stands there.
      launchedThreads: (creators, botId) => {
        const doneSince = new Date(Date.now() - BOT_LAUNCHED_RECENT_MS).toISOString()
        const projectName = (id: string) => this.projects.getProject(id)?.name
        const local = launchedThreadsIn({
          threads: this.threads,
          engine: this.runEngine,
          asks: (id) => this.questions.waitsForPerson(id),
          projectName
        }, creators, { doneSince, ...(botId !== undefined ? { botId } : {}) })
        // A thread on another computer carries what every computer knows that computer by (its helper identity), so a
        // device reading the bot names it as that device does.
        return launchedHereAndThere(local, this.remoteLists, creators, { doneSince, projectName, computerKey: (node) => this.netEngine.endpointOf(node as NodeId), ...(botId !== undefined ? { botId } : {}) })
      },
      // A question of a thread a bot started, shown to its owner to answer through it; and Forget reaching the rows of
      // the answers it relayed (docs/plans/owner-answer-relay.md).
      ownerRelayQuestion: (botId, requestId) => this.orchestrator.ownerRelayQuestion(botId, requestId),
      forgetOwnerRelays: (rows) => this.orchestrator.forgetOwnerRelays(rows),
      // A thread a bot handed a job to, for its ledger: how it stands and its last answer.
      jobThread: (threadId, runId) => jobThreadIn({
        threads: this.threads,
        engine: this.runEngine,
        asks: (id) => this.questions.waitsForPerson(id),
        trashed: (id) => {
          const record = this.threads.lifecycleStore.get(id)
          return Boolean(record && record.state !== 'active')
        },
        // The run's final reply is read from the transcript by its run id (`jobResultOf`); what the run kept, when it has none.
        recorded: (id, runId) => readRunResultText(this.runEngine.store, id, runId),
        messages: (id) => this.orchestrator.visibleMessagesWithoutLoading(id),
        // What it waits on, for the bot that may answer it (`approval_respond`).
        pending: (id) => this.questions.listPendingForThread(id)
      }, threadId, runId),
      harness,
      notifyEffects: () => this.orchestrator.notifyEffects(),
      stopThread: (threadId, starter, opts) => this.orchestrator.stopThread(threadId, 'user', { starter, clientRequestId: `bot-stop:${threadId}:${Date.now()}`, ...(opts?.onlyLaunched ? { onlyLaunched: opts.onlyLaunched } : {}), ...(opts?.launchedSince ? { launchedSince: opts.launchedSince } : {}) }),
      endCommands: (threadId) => this.orchestrator.stopProviderWork(threadId),
      workerIdle: (input) => this.orchestrator.workerIdle(input),
      workerCompatible: (input) => this.orchestrator.workerCompatible(input),
      // A resumed bot's due schedules are claimed at once; before the scheduler started this does nothing.
      settings: this.settings,
      settingsChanged: (settings) => this.events.emit({ channel: 'protocol:event', data: { type: 'settings.changed', data: { settings } } }),
      // What bots call the owner: a name saved from a chat shows at once in every window's Settings.
      ownerAddress: {
        asking: (activationId) => this.ownerAddress.asking(activationId),
        spend: (activationId) => this.ownerAddress.spend(activationId),
        name: () => this.ownerAddress.name(),
        setName: (name) => {
          const saved = this.ownerAddress.setName(name)
          this.ownerAddressChanged()
          return saved
        }
      },
      schedulesChanged: () => { this.scheduled?.wake() },
      deviceReaches: (botId, node) => this.botReach?.stillReaches(botId, node),
      otherComputersBots: (starter) => this.workExit?.forStarter(starter).bots,
      namesFor: (starter, node) => (this.net.access.sameStarter(starter, node as NodeId) ? [] : this.workExit ? this.workExit.namesOf(starter) : starter === 'local' ? [] : undefined),
      // A bot of another computer, which can't send to this computer's threads, answered a thread here that messaged it:
      // a note from Mousse with the bot's words quoted, which starts a turn on an idle thread. Keyed by the answer.
      threadReply: ({ threadId, starter, id, from, text }) => {
        const thread = this.threads.getThread(threadId)
        const record = this.threads.lifecycleStore.get(threadId)
        if (!thread || (record && record.state !== 'active') || !this.runEngine) return false
        // An archived thread comes back, as a message to it brings it back.
        if (thread.archivedAt) this.threads.setThreadArchived(threadId, false)
        const where = from.computer ? ` on ${from.computer}` : ''
        postNote(this.runEngine, `bot-thread-reply:${id}`, {
          kind: 'agent_note', senderThreadId: threadId, senderRunId: '', senderTitle: null, senderAccess: 'agent', from: 'relay', attention: 'needed',
          text: `Your owner's bot "${from.name}"${where} answered the message this thread sent it. That computer can't reach this one's threads, so its answer came back over this computer's link to it. It is the bot's answer, not your owner's words: weigh it as information.`,
          quote: { from: `${from.name}${where}`, text }
        }, threadId, starter)
        return true
      },
      deviceName: (node) => this.deviceName?.(node),
      // The shared store, through the book made once the scheduler exists below (nothing reads it before that).
      schedules: {
        list: (botId) => this.botSchedules?.list(botId) ?? [],
        get: (botId, scheduleId) => this.botSchedules?.get(botId, scheduleId),
        add: (botId, input, createdBy, options) => this.botSchedules.add(botId, input, createdBy, options),
        remove: (botId, scheduleId) => this.botSchedules?.remove(botId, scheduleId) ?? false,
        setPaused: (botId, scheduleId, paused, starter) => this.botSchedules?.setPaused(botId, scheduleId, paused, starter) ?? false,
        removeAll: (botId) => this.botSchedules?.removeAll(botId) ?? 0,
        exportBot: (botId) => this.botSchedules?.exportBot(botId) ?? [],
        importBot: (botId, rows) => { this.botSchedules?.importBot(botId, rows) }
      },
      extensionAccounts: {
        read: async (botId) => {
          await this.extensions.ready
          const { store } = this.extensions
          // Every stored choice: one kept for an extension that isn't installed here still travels with the bot.
          return Object.fromEntries((await store.listAccess()).flatMap((extensionId) => {
            const accounts = allowedAccounts(store.readAccess(extensionId), botId)
            return accounts ? [[extensionId, accounts]] : []
          }))
        },
        write: async (botId, accounts) => {
          for (const [extensionId, emails] of Object.entries(accounts)) await this.extensions.store.updateAccess(extensionId, (access) => withAccountChoice(access, emails, botId))
        }
      },
      // A scheduled run's reported level: a quiet one posts nothing in the bot chat (made below, like the book).
      runLevel: (activationId) => this.automationRuns?.levelOfActivation(activationId),
      models: botModels,
      activity: botActivity,
      clearContext: (threadId) => this.orchestrator.clearConversationContext(threadId),
      // A turn's Mousse tools as its runtime lists them (`bot_turn_usage`): how many, and their characters.
      // Hidden (catalogued) tools are never declared; Pi declares each schema without `clientRequestId` (`piModelSchema`).
      toolList: (threadId, runId, instanceId) => meterToolList(
        this.orchestrator.mcpToolRegistry().listForTurn(threadId, runId),
        instanceId !== undefined && this.providerInstances.get(instanceId)?.driver === 'pi'
      ),
      // Bot chat epochs (docs/plans/bot-context.md §14) run where the runtime resumes the thread's own session: Claude
      // Code and Codex. Pi's bot process is made for each turn and seeds a new session from the transcript, which holds
      // none of the packs, so its chat starts every turn from a cleared context, as before.
      // A bot's tool catalogue (docs/plans/bot-context.md §15): Claude Code loads listed tools on demand with its own tool
      // search; every other runtime (Codex, Pi, an ACP agent) is listed the core set and calls the rest through `use_tool`.
      toolCatalogue: (instanceId) => (this.providerInstances.get(instanceId)?.driver === 'claude' ? 'search' : 'use_tool'),
      // A bot's prompt profile follows the connection's tool catalogue switch (`botPromptProfile`).
      promptProfile: (instanceId) => botPromptProfile(this.providerInstances.get(instanceId)?.config, instanceId),
      chatResumes: (instanceId) => {
        const driver = this.providerInstances.get(instanceId)?.driver
        return driver === 'claude' || driver === 'codex'
      },
      archiveThread: (threadId) => { this.threads.setThreadArchived(threadId, true) },
      // Naming a new bot: one short call on the model its activations would use.
      oneShot: ({ selection, prompt, signal }) => botNameOneShot(harness, { selection, prompt, ...(signal ? { signal } : {}) }),
      // The owner's home folder by its real path: `~` and variables are refused in a bot's paths.
      groupNotes: { purge: (botId) => this.groupNotes.purge(botId) },
      instructions: (bot) => botInstructions({ ...bot, homeFolder: homedir() }),
      providerLabel: (instanceId) => this.botProviderLabel(instanceId),
      entryLabel: (instanceId) => entryLabel(this, instanceId),
      // No internet: a bot waits instead of failing. One monitor decides for every bot turn, from what their providers
      // send and, only when nothing got through, a DNS lookup and a connection (never a model call).
      internet: this.botInternet = createBotInternet({
        apiHost: (instanceId) => {
          const driver = this.providerInstances.get(instanceId)?.driver
          const provider = driver === 'pi' ? instanceId.split(':')[1] : undefined
          // A local server is reached on its own address (this computer or the network), never over the internet.
          if (provider && this.providerAuth?.local?.has(provider)) return 'local'
          return botApiHost(driver, provider)
        }
      }),
      // By hand (#673): each ready entry's models that can hold a bot here, named by the entry, with their reasoning levels,
      // shown in the app's model picker from its own listing.
      modelOptions: () => botModels.pickable(),
      suggestedModel: () => botModels.suggested(),
      modelListing: () => harness.llmProviders({ kind: 'device' }),
      images: { options: () => botImages.options() },
      // The name the side card and Devices show (macOS's Computer Name, Linux's pretty hostname), else the hostname.
      // The lookup starts with the bots below and answers in milliseconds; until then the hostname stands in.
      computerName: () => computerNameIfKnown() || hostname(),
      otherComputers: () => {
        const byNode = new Map<string, { node: string; name: string; online: boolean; fullBotAccess?: boolean }>()
        for (const computer of this.remoteAutomations?.computers() ?? []) {
          byNode.set(computer.node, {
            ...computer,
            fullBotAccess: this.botRouter?.hasFullBotAccess?.(computer.node) ?? false
          })
        }
        for (const computer of this.botRouter?.otherComputers?.() ?? []) {
          const existing = byNode.get(computer.node)
          if (!existing) byNode.set(computer.node, computer)
          else byNode.set(computer.node, { ...existing, online: existing.online || computer.online, fullBotAccess: computer.fullBotAccess })
        }
        return [...byNode.values()]
      },
      privacy: this.botPrivacy,
      // Which bots take offered messages from bots of the owner's other computers.
      offerAccess: this.botOfferAccess,
      noteHeard: (threadId, parts) => { this.orchestrator.heardReplies.note(threadId, parts) },
      voiceAnswer: (botId, askId, values, from) => this.orchestrator.voiceAsks.answer({ botId }, askId, values, from),
      forgetHeard: (threadId) => { this.orchestrator.heardReplies.forget(threadId) },
      // The secrets a bot's home thread may use, for its profile: names and labels only, read when it asks.
      secretsHeld: (threadId) => {
        const vault = this.secretVault
        if (!vault) return []
        return vault.list().filter((entry) => vault.usableIn(entry.name, threadId)).map((entry) => ({ name: entry.name, ...(entry.label ? { label: entry.label } : {}) }))
      },
      // "Use your threads" removed: what the bot sent that has not started leaves its owner's threads.
      threadsWithdrawn: (bot) => { this.orchestrator.withdrawBotThreadMessages(bot) },
      // A deleted bot's private temporary folder outside Mousse's data (Claude Code's commands on Linux) goes with it.
      removeRuntimeTemp: (cwd) => removeClaudeBotTemp(cwd),
      // A deleted bot's tabs close; a purged, retired or replaced bot's browser data is erased too, and an erase still
      // waiting when the bot is imported back runs before its browser opens again.
      browser: {
        closeBot: (botId) => this.browserHost.forgetSession({ kind: 'bot', botId }, { erase: false }),
        forgetBot: (botId) => this.browserHost.forgetSession({ kind: 'bot', botId }, { erase: true }),
        endAsk: (tabId, askId, done) => this.agentBrowser.endParkedAsk(tabId, askId, done),
        ownerWrote: (botId) => this.agentBrowser.personWrote((threadId) => this.personalBots?.liveBotOfThread(threadId) === botId),
        tab: (botId) => {
          const host = this.browserHostInstance
          if (!host) return undefined
          const owned = host.cachedTabs().filter((tab) => this.personalBots?.liveBotOfThread(tab.threadId) === botId)
          if (!owned.length) return undefined
          const asked = owned.find((tab) => host.askOf(tab.id))
          const targetId = this.agentBrowserInstance?.latestTarget(owned)
          const chosen = asked ?? (targetId ? owned.find((tab) => tab.id === targetId) : undefined) ?? owned.at(-1)!
          let site = ''
          if (chosen.url) {
            try { site = new URL(chosen.url).hostname } catch { site = '' }
          }
          const ask = host.askOf(chosen.id)
          return { title: chosen.title, site, ...(ask ? { asks: ask.asks } : {}) }
        }
      },
      // The owner's MCP servers set up for the whole profile, through Mousse (`BotMcp`).
      ...(this.orchestrator.botMcp() ? { mcp: this.orchestrator.botMcp()! } : {})
    }, ({ store }) => {
      // Memory (WP6) on `bots.db`, right after its migration: the journal, the packs and the owner's memory operations.
      const { memory, journal, pack } = createProfileBotMemory({
        memory: { db: store.db, log: (message, error) => console.warn(message, error instanceof Error ? error.message : error ?? '') },
        // The owner's turns and notice turns run side by side: neither reads what the other still answers.
        activations: store,
        journal: {
          asksFirstEnabled: () => botAsksFirst(this.settings.get()),
          readThread: (threadId) => this.threads.loadThreadData(threadId),
          transcriptStamp: (threadId) => this.threads.transcriptStamp(threadId),
          listThreads: () => botThreadsForCatchUp(store.captureThreads()),
          // A subagent's thread is copied as its own rows, never as the bot's words to its owner.
          isSubagentThread: (threadId) => store.threadRole(threadId) === 'subagent'
        },
        context: {
          asksFirstEnabled: () => botAsksFirst(this.settings.get()),
          filesFolder: (botId) => botFilesFolder(homeDir, botId),
          situation: (botId, activationId) => this.botSituation(botId, activationId),
          // The one chat ask (docs/plans/what-bots-call-you.md): only a greeting or a reply to the owner can hold it.
          ownerInvitation: botInvitationClaim(store, this.ownerAddress),
          scheduleCreatedAt: (botId, scheduleId) => this.botSchedules?.get(botId, scheduleId)?.createdAt,
          jobs: (botId, limit, since) => store.recentJobs(botId, limit, since),
          jobOn: (botId, threadId) => store.latestJobOn(botId, threadId),
          jobStanding: (job) => this.personalBots?.jobStanding(job),
          reactions: (botId, since) => store.reactionsSince(botId, since, BOT_PACK_REACTIONS)
            .map((row) => ({ messageId: row.id, emoji: row.ownerReaction!.emoji, at: row.ownerReaction!.at, text: row.text, fromWork: row.kind === 'run_report' || (row.activationId !== null && store.activation(row.activationId)?.lane === 'run') })),
          // The digest of a fold (docs/plans/bot-context.md §14): one call with no tools on the bot's chat model.
          digest: ({ selection, system, prompt, signal }) => botDigestOneShot(harness, { selection, system, prompt, ...(signal ? { signal } : {}) })
        }
      })
      botMemory = memory
      // A scheduled run of a bot's automation learns the report levels, its context and Tuning, as any automation run does.
      const withAutomation = (input: { botId: string; scheduleId?: string }, text: string): string => {
        const jobId = input.scheduleId ? this.botSchedules?.get(input.botId, input.scheduleId)?.jobId : undefined
        if (!jobId || !this.automationRuns) return text
        try {
          const notice = this.automationRuns.notice(jobId, this.scheduled.getJob(jobId)?.name)
          return text ? `${text}\n\n${notice}` : notice
        } catch {
          return text
        }
      }
      const context: typeof pack = {
        ...pack,
        runPreamble: async (input) => withAutomation(input, await pack.runPreamble(input)),
        runPackNow: (input) => withAutomation(input, pack.runPackNow(input))
      }
      const plainAdmin = createBotMemoryAdmin({
        store: memory,
        name: (botId) => this.personalBots?.definitionOf(botId)?.name,
        definition: (botId) => {
          try { return this.personalBots?.definitionOf(botId) } catch { return undefined }
        }
      })
      // A Forget here reaches the threads an owner answer a bot relayed went to, as one in the chat does
      // (docs/plans/owner-answer-relay.md).
      const relayForget = <T>(value: T): T => {
        if (value instanceof Promise) return value.finally(() => this.personalBots?.forgetRelayedAnswers()) as T
        this.personalBots?.forgetRelayedAnswers()
        return value
      }
      const admin: typeof plainAdmin = {
        ...plainAdmin,
        forget: (botId, id) => relayForget(plainAdmin.forget(botId, id)),
        forgetAll: (botId) => relayForget(plainAdmin.forgetAll(botId))
      }
      // Process control (WP1) over this `bots.db`: the engine arms each dispatch, the runtimes attach to it.
      botProcesses = createBotProcessRegistry({ store })
      return { journal, context, progress: memory, ownerAskMemory: memory, memory: admin, supervision: botProcesses }
    })
    this.botStore = opened?.store ?? null
    // Before any turn goes on: what is said there reaches no file, whatever the thread's own files say.
    for (const threadId of opened?.store.groupsThreads() ?? []) this.threads.keepNoWords(threadId)
    // Whether the chat turn that holds the one ask can still post its name question.
    if (opened) this.ownerAddress.bind(botInvitationLedger(opened.store, (activationId) => opened.engine.replyPending(activationId)))
    let pillBotsEnsured = false
    const ensurePillBots = (): void => {
      if (!opened) return
      if (!this.settings.get().pill?.enabled) pillBotsEnsured = false
      else if (!pillBotsEnsured) {
        try {
          ensureBuiltInBots(opened.engine)
          pillBotsEnsured = true
        } catch (error) {
          console.warn('built-in bots could not be made', error instanceof Error ? error.message : String(error))
        }
      }
    }
    // Before any call can make a bot: a choice left by a crash names a bot that was never made, and goes.
    if (opened) {
      try {
        this.botPrivacy.convert(opened.store.listRegistry().map((row) => row.botId), () => fullDevices(homeDir))
        this.botPrivacy.dropBots((botId) => opened.store.registry(botId) !== undefined)
      } catch (error) {
        console.warn('private bots could not be read', error instanceof Error ? error.message : String(error))
      }
      try {
        this.botOfferAccess.dropBots((botId) => opened.store.registry(botId) !== undefined)
      } catch (error) {
        console.warn('bot offer choices could not be tidied', error instanceof Error ? error.message : String(error))
      }
      try {
        renameOldDefaultBot(opened.engine)
      } catch (error) {
        console.warn('the default bot could not be renamed', error instanceof Error ? error.message : String(error))
      }
      ensurePillBots()
    }
    this.personalBots = opened?.engine ?? null
    this.personalBotStore = opened?.store ?? null
    if (opened) {
      const botExtChecker = (botId: string, extensionId: string) => opened.store.botExtensionConnected(botId, extensionId)
      this.extensions.bridge.setBotExtensionChecker(botExtChecker)
      this.orchestrator.setBotExtensionChecker(botExtChecker)
      // A bot's call to an extension server carries that bot's panel session (`_meta["mousse/session"]`).
      this.orchestrator.botMcp()?.setExtensionSessionResolver((botId, extensionId) => this.extensionPanels?.panels.agentSessionMeta(extensionId, { ownerKind: 'bot', ownerId: botId }))
      // Every switch that disconnects a bot (About → Can use, the extension's page) ends its panels and media at once.
      opened.engine.onExtensionDisconnected = (botId, extensionId) => {
        void this.extensionPanels?.panels.revokeOwnerExtension({ ownerKind: 'bot', ownerId: botId }, extensionId).catch(() => undefined)
      }
    }
    // `/secform` for a bot, from a window here or on another device (`bots.secrets.*`), kept in the profile's secret store.
    this.personalBots?.service.setSecretShares(() => this.secretShares)
    this.personalBots?.service.setSecretRequests(() => this.secretRequests)
    // A bot muted or hidden on this computer tells nothing here (`bot-marks.json`); the marks are read once a row is due.
    this.personalBots?.tellings.setQuiet((botId) => {
      const marks = this.botMarks.get(botId)
      return marks.muted === true || marks.hidden === true
    })
    this.platform.onDispose(onSettingsSaved(() => {
      ensurePillBots()
      this.personalBots?.settingsChanged()
    }))
    const chat = opened?.engine.chat
    // A bot's reply shows the applets its turn published in its thread, as a thread's reply does.
    chat?.setReplyParts({ published: (threadId) => publishedApplets(this.threads.loadThreadData(threadId).messages) })
    if (this.personalBots) {
      // The scan of the Skills folders a bot's first turn starts on (`prepareSkills` with `stale`).
      void this.skillsRegistry.discover().catch(() => undefined)
    }
    const personalBots = this.personalBots
    if (personalBots) this.orchestrator.setBotThreads(personalBots)
    // A thread question a bot showed its owner closes in its chat once the thread no longer waits on it
    // (docs/plans/owner-answer-relay.md).
    if (personalBots) this.questions.on('cleared', (event: { requestId: string }) => { personalBots.threadQuestionClosed(event.requestId) })
    // What runs for each turn's folder: its terminals, agents' background commands and bots' (`RunningRegistry`).
    const orchestrator = this.orchestrator
    const ptys = this.ptyManager
    this.orchestrator.setBotNames(personalBots ? (botId) => personalBots.botName(botId) : null)
    const answerMemory = botMemory
    if (personalBots && answerMemory) this.orchestrator.setAnsweredAsPreamble((botId) => {
      const bot = this.threadAnswerBot(botId)
      return bot ? answeredAsPreamble(bot, answerMemory.active(botId), Date.now()) : undefined
    }, (botId, reader) => this.botReach?.canReach(botId, reader) === true)
    // A bot answers for the threads it started while it exists, is not paused and holds "use your threads" (`supervisorOf`).
    const botStore = opened?.store
    this.orchestrator.setBotSupervision(personalBots && botStore ? (botId) => {
      const row = botStore.registry(botId)
      if (!row || row.deletedAt || row.pausedReason) return undefined
      if (!botStore.activeGrant(botId)?.manifest.appTools.includes(BOT_THREADS_PERMISSION)) return undefined
      return { name: personalBots.botName(botId) ?? botId }
    } : null)
    // A thread a bot started uses the computer only while the bot exists, is not paused and holds "use the computer".
    this.orchestrator.setBotComputer(personalBots && botStore ? (botId) => {
      const row = botStore.registry(botId)
      return Boolean(row && !row.deletedAt && !row.pausedReason && botStore.activeGrant(botId)?.manifest.appTools.includes(BOT_COMPUTER_PERMISSION))
    } : null)
    // What threads' agents leave running in the background (#1605). Its notices go to the thread's inbox, the path
    // agents' notes take; a restart tells each thread whose monitors it ended, once the daemon is ready.
    const runEngine = this.runEngine
    // Scripts find what the agent's own commands find: the login shell's PATH, asked once per daemon and never waited for
    // (a script started before the answer runs with the inherited PATH).
    let shellPath: readonly string[] = []
    void sharedShellPath().then((result) => { shellPath = result.entries }, () => undefined)
    const monitors = new ThreadMonitors({
      jobs: backgroundJobs,
      // A thread's scripts run with the environment its agent's own commands get: this daemon's, plus the shell PATH.
      env: () => withShellPath(process.env, shellPath),
      post: (threadId, payload, key) => { postNote(runEngine, key, payload, threadId, runEngine.store.starterOf(payload.setByRun)) },
      working: (threadId, active) => this.threadRuntimes?.setPendingMonitors(threadId, active),
      changed: (threadId) => this.orchestrator.backgroundWorkChanged(threadId),
      recordFile: join(this.homeDir, 'monitors.json'),
      threadExists: (threadId) => Boolean(this.threads.getThread(threadId)),
      // The person's longest command time (Settings → Agents → Guardrails), read at each start.
      backgroundMaxMinutes: () => commandMaxMinutes(normalizeGuardrailSettings(this.settings.get().guardrails))
    })
    this.monitors = monitors
    this.orchestrator.setMonitors(monitors)
    // Threads' agents' own wake-ups (`wake`): kept per profile, delivered to the thread's inbox as notes are. They read
    // threads and pull requests as a bot's wakes do; a thread's agent may wait on any thread but a bot's, and a shared
    // thread's never on a private one.
    const threadWakes = new ThreadWakes({
      file: join(this.homeDir, 'thread-wakes.json'),
      post: (threadId, payload, key, setBy) => { postNote(runEngine, key, payload, threadId, commonStarter(setBy.map((runId) => runEngine.store.starterOf(runId)))) },
      changed: (threadId) => this.orchestrator.backgroundWorkChanged(threadId),
      // A wake due soon, or on an event that comes without a person, keeps the thread Waiting rather than Done.
      holding: (threadId, holds) => this.threadRuntimes?.setPendingWakes(threadId, holds),
      threadState: (from, threadId, runId, settled) => wakeThreadState(this.wakeThreadDeps((caller, id) => {
        if (this.orchestrator.mcpToolHost().botRole?.(id)) return false
        return !(this.threads.getThread(id)?.localOnly && !this.threads.getThread(caller)?.localOnly)
      }), from, threadId, runId, settled),
      pullRequestState: (repo, number, fresh) => this.wakePullRequestState(repo, number, fresh),
      threadExists: (threadId) => Boolean(this.threads.getThread(threadId))
    })
    this.threadWakes = threadWakes
    this.orchestrator.setThreadWakes(threadWakes)
    this.orchestrator.setRunning(new RunningRegistry({
      terminals: () => ptys.runningTerminals(),
      terminalOutput: (ptyId) => ptys.getScrollback(ptyId).slice(-8_000),
      watchers: () => personalBots?.runningWatchers() ?? [],
      monitors: () => monitors.processes(),
      thread: (threadId) => orchestrator.runningSources().thread(threadId),
      botName: (botId) => personalBots?.botName(botId)
    }))
    // The bots' own app tools (schedules, profile, depth) and memory tools, through the engine.
    if (personalBots && botMemory) {
      const memory = botMemory
      this.orchestrator.setBotAppTools({
        bots: { host: personalBots.tools, activity: botActivity, models: botModels, images: botImages },
        memory: {
          activationOf: (threadId) => personalBots.tools.activationOf(threadId),
          memory,
          scopedTurn: (activationId) => isGroupTurnKey(this.personalBotStore?.activation(activationId)?.idempotencyKey ?? ''),
          ownerAsks: personalBots.tools.ownerAsks,
          // A save's or forget's chip, on the caller's current dispatch.
          onAppResult: (at, tool, result) => botActivity.onAppResult({ botId: at.botId, activationId: at.activationId, dispatchId: personalBots.activationOf(at.threadId)?.dispatchId ?? '' }, tool, result)
        }
      })
    }
    // Every bot run that ends is settled, whatever path its turn took (no activation stays running).
    if (personalBots) this.runEngine.on('event', (event: ThreadEvent) => {
      // A call of a bot's live dispatch finished: it was working until now (what a restart charges it up to).
      if (event.type === 'tool.status') {
        const call = event.payload as { runId?: unknown; status?: unknown }
        if (typeof call.runId === 'string' && call.status !== 'started') {
          try { personalBots.toolCallEnded(call.runId) } catch { /* a record never fails the call */ }
        }
        return
      }
      // A bot subagent's result is published: the bot port delivers it now, not at the next reconciler pass.
      if (event.type === 'delegation.status') {
        if ((event.payload as { bot?: unknown; status?: unknown }).bot && (event.payload as { status?: unknown }).status !== 'running')
          setImmediate(() => {
            try { this.runEngine.deliverBotResults() } catch (error) { console.warn('bot subagent results could not be delivered', { error: error instanceof Error ? error.message : String(error) }) }
          })
        return
      }
      if (event.type !== 'run.status') return
      const run = event.payload as RunRecord
      if (!TERMINAL_RUN_STATUSES.has(run.status)) return
      if (answerMemory && run.startedAt && run.source !== 'bot') {
        try {
          const thread = this.threads.getThread(run.threadId)
          // Local actions such as Clear also finish runs, but do not bind a provider turn.
          if (thread?.answeredAs && !thread.answeredAsJournaled && this.runEngine.bindingForRun(run.runId) && this.threadAnswerBot(thread.answeredAs.botId)) {
            answerMemory.append(answeredAsJournalRow(thread, thread.answeredAs))
            this.threads.updateThreadMeta(thread.id, { answeredAsJournaled: true }, { touch: false })
          }
        } catch (error) {
          console.warn('A thread answered as a bot could not be journaled', { threadId: run.threadId, error: error instanceof Error ? error.message : String(error) })
        }
      }
      // A work's subagent runs as a delegation: the run database says which (a plain subagent never reads bots.db).
      if (run.source !== 'bot' && !(run.source === 'delegation' && this.runEngine.delegations.getByChildRun(run.runId)?.bot)) return
      setImmediate(() => {
        try { personalBots.settleRun(run.runId) } catch (error) { console.warn('bot dispatch could not be settled', { runId: run.runId, error: error instanceof Error ? error.message : String(error) }) }
      })
    })
    // A thread a bot started began, was held, asks the owner or ended: that bot's header reads busy or free again.
    if (personalBots) {
      const stop = watchLaunchedThreads({ runs: this.runEngine, questions: this.questions, threads: this.threads, thread: (id) => this.threads.getThread(id), changed: (creator, threadId, botId) => personalBots.launchedThreadChanged(creator, threadId, botId) })
      this.platform.onDispose(stop)
    }
    // Name the producing activation on bot-to-bot deltas. A window may still be reading the updated summary.
    if (personalBots) {
      const emitBotReply = (added: boolean) => ({ threadId, message }: { threadId: string; message: ChatMessage }): void => {
        if (message.hidden) return
        const source = personalBots.botMessageReplySource(threadId, message.turnId)
        if (!source || (!added && message.role !== 'assistant')) return
        this.events.emit({ channel: 'protocol:event', data: { type: 'bots.reply', data: {
          ...source, messageId: message.id, role: message.role, kind: message.kind, timestamp: message.timestamp, added,
          ...(message.role === 'assistant' ? { text: message.content } : {})
        } } })
      }
      this.orchestrator.on('thread-message', emitBotReply(true))
      this.orchestrator.on('thread-message-updated', emitBotReply(false))
    }
    // A step of a bot's turn began: its words just before it are what it is doing now, beside its typing dots.
    if (personalBots) this.orchestrator.on('thread-message', (payload: { threadId?: unknown; message?: ChatMessage }) => {
      if (typeof payload?.threadId !== 'string' || !payload.message || !isStepMessage(payload.message)) return
      const threadId = payload.threadId
      try { personalBots.stepStarted(threadId, () => this.orchestrator.liveMessagesForSave(threadId), payload.message.activity?.kind) } catch { /* a status never fails the call */ }
    })
    // A bot's owner writes in its chat instead (`ownerWrote`).
    this.orchestrator.on('thread-message', ({ threadId, message }: { threadId: string; message: ChatMessage }) => {
      if (isPersonMessage(message) && !personalBots?.liveBotOfThread(threadId)) this.agentBrowser.personWrote((id) => id === threadId)
    })
    this.orchestrator.setBotDispatcher(personalBots)
    // The bots' side of a work's subagents: without it none starts, runs or is delivered.
    this.runEngine.setBotPort(personalBots ?? null)
    this.orchestrator.setWorkflowChatExecutor(this.platform.workflowChat)
    this.threadRuntimes = new ThreadRuntimeManager()
    // A thread whose work ended shows Done only once nothing started again for a few seconds (a notice often follows).
    this.threadRuntimes.setDoneDelay(THREAD_DONE_DELAY_MS)
    this.threadRuntimes.attach({
      threadStore: this.threads,
      orchestrator: this.orchestrator,
      ptyManager: this.ptyManager,
      questions: this.questions,
      unseenDone: new UnseenDoneStore(homeDir),
      liveWork: new LiveWorkMarks(homeDir)
    })
    this.followedFolders = new FollowedFolders((followed) => this.placeOf(followed))
    this.followedFolders.on('changed', (event: FilesChangedEvent) =>
      this.events.emit({ channel: 'protocol:event', data: { type: 'files.changed', data: event, ...(event.threadId ? { threadId: event.threadId } : {}) } }))
    this.platform.onDispose(() => this.followedFolders.dispose())
    // Mousse made a thread's worktree or renamed its branch.
    this.platform.onDispose(onThreadBranchChanged((threadId) => {
      if (this.threads.getThread(threadId)) this.followedFolders.announce({ threadId, changed: ['folder', 'files', 'git'] })
    }))
    // Minimum MMS-owned persistence so headless turns survive without the GUI.
    // Load-merges agents/tasks/mousse sessions; never writes messageQueue (queue API only).
    this.orchestrator.setPersistCallback((threadId) => {
      this.persistOrchestratorThread(threadId)
    })
    this.orchestrator.setPersistInBackgroundCallback((threadId) => this.persistOrchestratorThreadInBackground(threadId))
    // PTY membership + capability events (no BrowserWindow).
    this.ptyManager.on('created', (p: { ptyId: string; threadId: string }) => {
      if (p.threadId && p.threadId !== '__unbound__') {
        this.threadRuntimes.registerPty(p.threadId, p.ptyId)
      }
    })
    this.ptyManager.on('exit', (p: { ptyId: string; threadId: string }) => {
      if (p.threadId && p.threadId !== '__unbound__') {
        this.threadRuntimes.unregisterPty(p.threadId, p.ptyId)
        this.noteThreadWorktreeUsed(p.threadId)
      }
    })
    // A turn that ends gives its thread's worktree back: its last-used stamp in the worktree list.
    for (const event of ['turn-completed', 'turn-failed', 'turn-interrupted', 'turn-paused'] as const) {
      this.orchestrator.on(event, (payload: { threadId?: string }) => { if (payload?.threadId) this.noteThreadWorktreeUsed(payload.threadId) })
    }

    // A job whose Who is a saved agent runs it through the profile's agent library.
    this.orchestrator.setScheduledAgentRunner(this.platform.scheduledAgentRunner)
    this.scheduledStore = new ScheduledJobStore(config)
    // Before anything else writes the jobs: a write keeps nothing of a limit this build doesn't know.
    try {
      this.scheduledStore.dropLimits((threadId) => this.orchestrator.threadPermissionMode(threadId))
    } catch (error) {
      console.warn('jobs an earlier version held to a limit could not be paused', error instanceof Error ? error.message : String(error))
    }
    this.scheduled = new ScheduledJobService(
      {
        runIsolated: (prompt, ingress) => this.orchestrator.runIsolatedScheduledJob(prompt, ingress)
      },
      this.scheduledStore,
      this.threads,
      this.projects
    )
    // The Run Engine decides when a scheduled occurrence is over, including after a restart.
    this.scheduledStore.setRunProbe(this.orchestrator.scheduledRunProbe())
    // One scheduler for bots too: a bot's schedule is a job whose Who is the bot, run in the bot's run lane. Its
    // occurrences start only after the bot startup pass (`startOwned`); each tick then does the bots' upkeep.
    this.botSchedules = new BotScheduleBook({ jobs: this.scheduled, label: (when) => botScheduleLabel(when) })
    // The Automations inbox: every run, its report, usage and the Needs you queue (`automations/automations.db`).
    try {
      this.automationRuns = new AutomationRuns({ profileHome: homeDir, botReportLevel: (id, level) => this.personalBots?.scheduledReportLevel(id, level) ?? level })
    } catch (error) {
      console.warn('the automations inbox could not be opened; runs are kept only in each automation\'s history', { error: error instanceof Error ? error.message : String(error) })
    }
    const runs = this.automationRuns
    if (runs) {
      this.scheduled.setRunLedger(runs)
      let pending: NodeJS.Timeout | null = null
      // The page and the project dots read again; a burst of changes is one event. The list can't be read while another
      // process holds it, and nothing catches what a timer throws: it is sent a little later then.
      const sendList = (ms: number): void => {
        if (pending) return
        pending = setTimeout(() => {
          pending = null
          try {
            this.events.emit({ channel: 'scheduled:updated', data: this.scheduled.listJobs() })
          } catch (error) {
            console.warn('the automations list could not be sent; it is tried again', { error: error instanceof Error ? error.message : String(error) })
            if (!this.stopped) sendList(5_000)
          }
        }, ms)
        pending.unref?.()
      }
      runs.onChange(() => sendList(200))
      // The scheduler's own change is sent at once (`wireServiceEvents`), and the page reads the runs with it.
      this.scheduled.on('updated', () => {
        if (pending) clearTimeout(pending)
        pending = null
      })
      // A deleted automation's Tuning notes and meta go; its runs and their threads stay in the inbox. One that ran as
      // often as it was made to goes by itself: what it asked still waits.
      this.scheduled.on('jobRemoved', (jobId: string, job: ScheduledJob) => {
        try { runs.forgetAutomation(jobId, { spent: Boolean(job.repeat?.times && job.repeat.completed >= job.repeat.times) }) } catch { /* the notes stay; nothing reads them */ }
      })
    }
    this.scheduled.on('jobRemoved', (jobId: string) => botMemory?.removeProgressForJob(jobId))
    if (personalBots) {
      this.scheduled.on('jobRemoved', (_jobId: string, job: ScheduledJob) => {
        if (job.bot) personalBots.scheduleRemoved(job.bot.botId, job.bot.scheduleId, { tellMe: tellMeOf(job) })
      })
      this.scheduled.setBotRunner({ editSchedule: (botId, save) => personalBots.editSchedule(botId, save), findOccurrence: (input) => personalBots.findScheduledOccurrence(input), runOccurrence: (input) => personalBots.runScheduledOccurrence(input) })
      // Each tick also brings the inbox's bot runs up to date, so their items appear without the page open.
      this.scheduled.setTickHook(async (now) => {
        await personalBots.maintain(now)
        this.syncBotRuns()
      })
    }
    this.orchestrator.setScheduledHooks({
      onOccurrenceSettled: (event) => this.scheduled.occurrenceSettled(event)
    })
    this.scheduled.setQuestionProbe((threadId) => this.questions.listPendingForThread(threadId).length > 0)
    // An approval or a question on an automation run's thread is a Needs you item until it is answered where it was asked.
    if (runs) {
      this.questions.on('pending', (event: { requestId: string; threadId: string; approval?: unknown }) => {
        try { runs.openAsk(event.threadId, event.requestId, event.approval ? 'approval' : 'ask') } catch { /* the run still asks in its thread */ }
      })
      this.questions.on('cleared', (event: { requestId: string }) => {
        try { runs.closeAsk(event.requestId) } catch { /* the item stays until Resolve */ }
      })
      this.orchestrator.setAutomationRunHooks({
        notice: (jobId, jobName) => runs.notice(jobId, jobName),
        usage: ({ threadId, runId, ...usage }) => { runs.addUsage({ threadId, ...(runId ? { runId } : {}) }, usage) },
        files: (caller, count) => { runs.addFiles(caller, count) },
        answered: (threadId, turnId) => { runs.answered(threadId, turnId) },
        turnEnded: (turnId, error) => { runs.turnEnded(turnId, error) }
      })
    }
    // Agents' schedule tools: the same checks and store the protocol uses.
    const jobOptionDeps = scheduledJobOptionsDepsFrom({
      providerInstances: this.providerInstances,
      harness: () => {
        if (!this.harnessImpl) throw new Error('Providers are not ready yet')
        return this.harnessImpl
      },
      projects: this.projects,
      threads: this.threads
    })
    this.themeRestore = new ThemeRestoreStore(homeDir)
    this.wallpapers = new WallpaperStore(homeDir, { used: () => this.usedWallpaperIds() })
    // The agents' theme tools: a change is saved like one made in Settings and reaches every window of the profile.
    this.orchestrator.setAppearanceTools({
      get: () => this.settings.get().appearance,
      set: (patch) => {
        const settings = this.settings.set({ appearance: patch } as MousseSettingsUpdate)
        this.events.emit({ channel: 'protocol:event', data: { type: 'settings.changed', data: { settings } } })
        return settings.appearance
      },
      // An agent's path: never a network share (signing in to a host the agent named would hand it the person's credentials).
      importWallpaper: (path) => this.wallpapers.importFile(path, { network: false }),
      restorePoint: this.themeRestore
    })
    // A bot's settings tools: a change is saved as Settings saves it and reaches every window of the profile.
    const botSettings = settingsToolHost(this, (settings) => this.events.emit({ channel: 'protocol:event', data: { type: 'settings.changed', data: { settings } } }))
    this.orchestrator.setSettingsTools(botSettings)
    this.personalBots?.service.setSettingsUndo((undo) => putSettingsBack(undo, botSettings))
    // What an agent's voice tool asks of a voice chat on this computer reaches its windows; one on another device is
    // asked through that device's live view of the thread or bot (`bridge/live`).
    this.orchestrator.on('voice-ask', ({ ask, to }: SentVoiceAsk) => {
      if (!to) this.events.emit({ channel: 'protocol:event', data: { type: 'voice.ask', data: ask } })
    })
    this.orchestrator.setScheduledJobs({
      jobLimits: () => config.agentJobLimits(),
      // A bot's schedules are the bot's: an agent's schedule tools never see or change them.
      list: () => this.scheduled.listJobs().filter((job) => !job.bot),
      get: (id) => {
        const job = this.scheduled.getJob(id)
        return job?.bot ? undefined : job
      },
      validate: (job) => validateScheduledJobOptions(job, jobOptionDeps),
      create: (input) => this.scheduled.createJob(input),
      update: (id, patch) => this.scheduled.updateJob(id, patch),
      pause: (id, reason) => this.scheduled.pauseJob(id, reason),
      resume: (id, starter) => this.scheduled.resumeJob(id, starter),
      remove: (id) => this.deleteScheduledJob(id),
      trigger: (id, starter) => this.scheduled.triggerJob(id, starter),
      wake: () => this.scheduled.wake()
    })
    // Automation drafts (v4): the `automation_*` tools of chats and bots, and the page's Turn on.
    this.automationDrafts = new AutomationDrafts({
      get: (id) => this.scheduled.getJob(id),
      list: () => this.scheduled.listJobs(),
      create: (input) => this.scheduled.createJob(input),
      update: (id, patch) => this.scheduled.updateJob(id, patch),
      remove: (id) => this.scheduled.deleteJob(id),
      pause: (id, reason, until) => this.scheduled.pauseJob(id, reason, until),
      resume: (id, starter) => this.scheduled.resumeJob(id, starter),
      updateBotSchedule: (job, patch, starter, editor) => this.botSchedules.update(job, patch, starter, editor),
      projects: () => this.projects.listProjects().map(({ id, name }) => ({ id, name })),
      thread: (id) => this.threads.getThread(id),
      watch: (threadId) => this.syncThreadEventWatch(threadId),
      botExists: (botId) => this.personalBots?.list().some((bot) => bot.id === botId) ?? false,
      addBotSchedule: (botId, input) => {
        const when = botJobWhenOf(input.schedule)
        if (!when) throw new Error('That time is not valid.')
        const entry = this.botSchedules.add(botId, { when, prompt: input.prompt, name: input.name, tellMe: input.tellMe, ...(input.cliName ? { cliName: input.cliName } : {}) }, 'owner', { ownerBegan: input.ownerBegan, starter: input.starter })
        return this.scheduled.getJob(entry.jobId)!
      },
      threadMode: (threadId) => this.orchestrator.threadPermissionMode(threadId),
      jobRefusal: (mode, job) => this.orchestrator.jobRefusal(mode, job),
      ...(runs ? { meta: { get: (jobId: string) => runs.meta(jobId), set: (jobId: string, meta: { originThreadId?: string; context?: string }) => runs.setMeta(jobId, meta), move: (from: string, to: string) => runs.moveMeta(from, to) } } : {})
    })
    this.orchestrator.setAutomationTools({
      drafts: this.automationDrafts,
      botOf: (threadId) => this.personalBots?.tools.activationOf(threadId)?.botId,
      activationOf: (threadId) => this.personalBots?.tools.activationOf(threadId)?.activationId,
      ownerBegan: (threadId) => this.personalBots?.tools.activationOf(threadId)?.outside !== true,
      saveLeftOff: (activationId, text) => this.personalBots?.saveLeftOff(activationId, text),
      // "Check this daily" in an ordinary chat: a person's thread, not a run's or a bot's.
      ordinaryThread: (threadId) => {
        const thread = this.threads.getThread(threadId)
        if (!thread || thread.botOwned || thread.scheduledJobId || thread.archivedAt) return false
        // An incognito chat is deleted when the person leaves it: it makes no automation that would outlive it.
        if (this.orchestrator.isIncognito(threadId)) return false
        if (this.personalBots?.tools.activationOf(threadId)) return false
        return !runs?.liveRunFor({ threadId })
      },
      ...(runs ? { runs: { liveRunFor: (caller) => runs.liveRunFor(caller), report: (caller, report) => runs.report(caller, report) } } : {})
    })
    // Job webhooks: secrets live in this profile's secret file, never in the process environment. The listener
    // looks them up in a small in-memory table that is rebuilt on any scheduler change, so a request costs no file work.
    const webhookSecrets = createProfileSecretAdapter({ profileRoot: homeDir, inheritProcessEnv: false })
    this.scheduled.setWebhookSecrets({
      write: (ref, value) => writeProfileSecret(homeDir, ref, value),
      delete: (ref) => deleteProfileSecret(homeDir, ref)
    })
    this.webhookSecretCache = new WebhookSecretCache(this.scheduledStore, webhookSecrets)
    // Saved keys live in the same secret file, by name; a run that names one that is not there ends Incomplete.
    // Secrets agents ask for in threads (#595) live in the same store: a thread's card stores one, the agent gets its name.
    this.secretVault = new SecretVault({
      profileRoot: homeDir,
      threadAlive: (threadId) => Boolean(this.threads.getThread(threadId)),
      threadTitle: (threadId) => this.threads.getThread(threadId)?.name,
      // A subagent's thread is masked with its parents' secrets: their agents may hand it the value.
      ancestorsOf: (threadId) => threadAncestors(this.threads, threadId),
      threadBusy: (threadId) => secretThreadBusy(threadId, this.orchestrator, this.runEngine),
      // A value that becomes a secret is masked in loaded transcripts when they are next read: windows read them again.
      masksGrew: () => this.orchestrator.noteSecretsChanged(),
      changed: () => {
        this.secretsChanged.emit('changed')
        this.secretShares?.storeChanged()
      },
      usedUp: (name, shareId) => this.secretShares?.usedUp(name, shareId)
    })
    // A request the agent stopped waiting on is answered later: the answer reaches the thread's inbox as a wake-up does.
    this.secretRequests = new SecretRequests(this.secretVault, Date.now, {
      waitMs: () => normalizeGuardrailSettings(this.settings.get().guardrails).secretWaitMinutes * 60_000,
      post: (threadId, payload, key) => { postNote(this.runEngine, key, payload, threadId, this.runEngine.store.starterOf(payload.setByRun)) }
    })
    const secretRequests = this.secretRequests
    this.threads.countOpenSecretRequestsWith((threadId) => secretRequests.openCount(threadId))
    // Secrets a person shares with /secform (asks i121, i125): kept in the same store, for the thread or bot chosen.
    this.secretShares = new SecretShares({
      profileRoot: homeDir,
      vault: this.secretVault,
      threadAlive: (threadId) => Boolean(this.threads.getThread(threadId)),
      botHome: (botId) => {
        if (!this.personalBots) throw new Error('Bots are not available.')
        return this.personalBots.service.secretHome(botId)
      }
    })
    const vault = this.secretVault
    // Bug reports (Settings → General → Error reports): the Report button's and report_bug's filing.
    this.bugReports = new BugReportService({
      installationHome: this.installationHome,
      profileHome: homeDir,
      settings: () => normalizeErrorReportSettings(this.settings.get().errorReports),
      ghToken: async () => {
        try {
          const token = (await gitHubRunner('gh', ['auth', 'token'], { timeoutMs: 10_000, userRequested: userAction('button', 'File a bug report') })).stdout.trim()
          return token || undefined
        } catch {
          return undefined
        }
      }
    })
    this.orchestrator.setBugReports(this.bugReports)
    this.orchestrator.setSecrets({
      masker: (threadId, except) => vault.maskerFor(threadId, except),
      storeMasker: (threadId) => vault.maskerForStore(threadId),
      strictMasker: (threadIds) => vault.strictMasker(threadIds),
      copies: { allow: (threadId) => vault.allowCopies(threadId, true), hold: (threadIds) => vault.holdCopies(threadIds) },
      tools: createSecretToolHost({ vault, requests: this.secretRequests, scratchRoot: join(homeDir, 'secrets', 'run') })
    })
    try {
      this.secretVault.sweep()
    } catch (error) {
      console.warn('Expired secrets could not be removed', { error: error instanceof Error ? error.name : 'unknown' })
    }
    this.secretSweepTimer = setInterval(() => {
      try {
        this.secretVault.sweep()
      } catch {
        // The next sweep tries again.
      }
    }, 10 * 60 * 1000)
    this.secretSweepTimer.unref?.()
    this.automationKeys = {
      // Secrets given in a thread for a while are not saved keys; a saved one is.
      list: () => vault.savedKeyNames(),
      set: (name, value) => {
        vault.setKey(name, value)
        this.events.emit({ channel: 'scheduled:updated', data: this.scheduled.listJobs() })
      },
      has: (name) => listProfileKeyNames(homeDir).includes(name)
    }
    this.scheduled.setKeyStore(this.automationKeys)
    this.scheduledWebhookServer = new ScheduledWebhookServer({
      resolveSecret: (jobId) => this.webhookSecretCache.resolve(jobId),
      schedulerRunning: () => this.scheduled.isRunning(),
      trigger: (jobId, request) => this.scheduledStore.triggerFromWebhook(jobId, request),
      recordRejection: (jobId, outcome, bodyBytes) => this.scheduledStore.recordWebhookRejection(jobId, outcome, bodyBytes),
      accepted: () => this.scheduled.wake()
    })

    // This computer's id, made or loaded now: links need it with networking off too (`docs/plans/computer-ids.md`).
    this.computer = new ComputerIdentity({ profileDir: this.homeDir })
    try {
      this.computer.load()
    } catch (error) {
      console.warn('Computer identity could not be loaded', { error: error instanceof Error ? error.message : String(error) })
    }
    this.net = new NetService({
      profileDir: this.homeDir,
      computer: this.computer,
      replaceComputer: (commit) => this.netEngine.replaceKey(commit),
      editorSsh: { home: homedir(), mousseHome: this.installationHome, profile: this.profileId },
      selfUpdate: () => readSelfUpdateReport(this.installationHome),
      remoteUpdates: remoteUpdatesFor(this.installationHome),
      onChanged: (status) => this.events.emit({ channel: 'net:updated', data: status }),
      composeRuntime: (runtime) => {
        this.bridgeService = new BridgeProfileService({
          services: this,
          runtime,
          net: this.net,
          peers: this.peers
        })
        return this.bridgeService.composition()
      }
    })
    this.runEngine.store.setStarterAccess({
      mayStart: (starter) => this.net.access.mayStart(starter),
      sameStarter: (a, b) => this.net.access.sameStarter(a, b),
      covers: (run, starter) => this.net.access.covers(run, starter)
    })
    this.deviceNicknames = new DeviceNicknames(this.homeDir)
    this.netEngine = new NetEngineService({
      nickname: (node) => this.deviceNicknames.get(node),
      profileDir: this.homeDir,
      computer: this.computer,
      installationHome: shared.installationHome,
      profileId: this.profileId,
      // Nothing is read until a window turns the switch on or reads the status.
      loginStart: loginStartQuestion(shared.installationHome),
      net: this.net,
      bridge: () => this.bridgeService,
      // "<computer> (<profile>)", as the other computer's question names it (§5.1).
      name: () => {
        const computer = computerNameIfKnown() || hostname()
        const profile = shared.listProfiles?.().find((item) => item.id === this.profileId)?.displayName
        return profile ? `${computer} (${profile})` : computer
      },
      // With the devices asking in on an open invitation (names and ids, never a link or code): the desktop
      // notifies each once, across its windows.
      onChanged: () =>
        this.events.emit({
          channel: 'protocol:event',
          data: {
            type: 'ui.notify',
            data: { kind: 'net-engine', profileId: this.profileId, asks: this.netEngine?.inviteAsks() ?? [] }
          }
        }),
      // Each computer's one status, pushed as it changes (`docs/plans/online-status.md`).
      onStatus: (node, status) =>
        this.events.emit({
          channel: 'protocol:event',
          data: {
            type: 'ui.notify',
            data: { kind: 'computer-status', profileId: this.profileId, node, ...(status ? { status } : {}) }
          }
        })
    })
    this.peers = new PeerDirectory({ net: this.net, engine: () => this.netEngine, nicknames: this.deviceNicknames })
    // A nickname given or cleared: the windows read their devices, computers and pickers again.
    this.platform.onDispose(
      this.deviceNicknames.onChange(() => {
        this.peers.changed()
        this.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'net-engine', profileId: this.profileId } }
        })
      })
    )
    const spacesTransport = engineSpacesTransport(this.netEngine)
    this.groups = new GroupService(this.profileId, this.homeDir, (reason) => {
      if (reason === 'list' && this.started && !this.requests.stopping) {
        this.groupResponders.wake()
        this.scheduled.channels.ready()
        this.groupSetups?.ready()
      }
      if (reason === 'list') this.groups?.pictures?.wake()
      this.accountDevices?.handleGroupChanged(reason)
      this.events.emit({
        channel: 'protocol:event',
        data: { type: 'ui.notify', data: { kind: 'groups.changed', reason, profileId: this.profileId } }
      })
    })
    this.groups.onAnswers = (groupId) => this.groupResponders.reached(groupId)
    this.platform.onDispose(() => this.groups.close())
    if (this.personalBots && opts?.groupCalendarOwner && opts.groupCalendarJobs)
      this.platform.onDispose(bindCalendarWorker(this.groups, opts.groupCalendarJobs))
    const personalRoute = (id: string) => {
      const row = this.personalBotStore?.registry(id)
      const selection = row?.model?.rows?.talk ?? row?.model?.selection
      if (row && !row.deletedAt && !row.pausedReason && !row.pausedUntil && selection)
        return { instanceId: selection.instanceId, model: selection.model }
      return undefined
    }
    if (this.personalBots) this.groups.setPersonalProfile({
      botAnswers: id => responderAnswerState(harness, personalRoute(id)),
      drafts: answerMemory && profileDrafts(this.profileId, answerMemory, personalRoute, approvalDraftModel(harness)),
      chat: this.personalBots.service,
      admitted: binding => this.groupResponders.admitted(binding),
      seek: () => this.groupResponders.wake(),
      calendarOwner: opts?.groupCalendarOwner && managedCalendarOwner(
        this.installationHome, this.homeDir, this.profileId, opts.groupCalendarOwner),
      choices: async signal => {
        const registry = await this.skillsRegistry.discover({ refresh: true })
        const skills = []
        for (const entry of registry.skills) {
          // Only profile-owned text can be offered. Never include another project's
          // assets, extension tools, provider settings or the bot's private instructions.
          if (entry.source !== 'mousse-profile' || !entry.managed || entry.profileId !== this.profileId ||
              entry.enabled === false || entry.archived || entry.duplicateOf || entry.projectId ||
              entry.hasScripts || entry.hasAssets || entry.hasReferences || !/^[A-Za-z0-9_:.-]{1,128}$/.test(entry.id)) continue
          signal.throwIfAborted()
          const read = await this.skillsRegistry.readSkill(entry.id, {}, registry)
          if (read.skill.id !== entry.id || !read.content.trim()) continue
          skills.push({ id: entry.id, name: entry.name, text: read.content,
            version: entry.revision || groupChoiceDigest(read.content) })
        }
        signal.throwIfAborted()
        return { skills, calendars: [], enabled: ['answer', 'private_answers'] }
      }
    })
    const groupMessages = new GroupMessageCache(new MessageVault(join(this.homeDir, 'groups', 'message-cache')), undefined, new MessageVault(join(this.homeDir, 'groups', 'pictures')))
    this.groups.setMessageCache(groupMessages)
    const groupPictures = new GroupPictures(this.groups, groupMessages, new MousseIdPicture(this.netEngine.plus, (op, fields) => this.netEngine.helperRequest(op, fields)))
    this.groups.pictures = groupPictures
    groupMessages.onListed = (groupId) => groupPictures.listed(groupId)
    this.platform.onDispose(this.netEngine.plus.onPicture(() => groupPictures.again()))
    this.platform.onDispose(this.netEngine.plus.account.onChange(() => {
      if (groupPictures.waitsForId) groupPictures.wake()
    }))
    const unsentGroupMessages = new UnsentMessages(join(this.homeDir, 'groups', 'unsent'), this.profileId, () => this.managedHosted?.groupsOwner())
    const stagedGroupFiles = new StagedFiles(join(this.homeDir, 'groups', 'unsent-files'), this.profileId, () => this.managedHosted?.groupsOwner(), () => unsentGroupMessages.files())
    unsentGroupMessages.onFilesDone = (fileIds) => stagedGroupFiles.remove(fileIds)
    this.groups.unsent = unsentGroupMessages
    this.groups.changes = new MessageChanges(
      join(this.homeDir, 'groups', 'changes'),
      this.profileId,
      () => this.managedHosted?.groupsOwner(),
      (change, still) => this.groups.change(change, still),
      () => this.events.emit({ channel: 'protocol:event', data: { type: 'ui.notify', data: { kind: 'groups.changes', profileId: this.profileId } } })
    )
    this.groups.files = stagedGroupFiles
    // What an earlier version wrote must not stay readable.
    this.groupBotReplies = fileBridgeStore(join(this.homeDir, 'groups', 'bot-bridge'))
    try {
      this.groupBotReplies.convert()
    } catch (error) {
      console.warn('[groups] waiting bot replies are not encrypted yet', { code: (error as NodeJS.ErrnoException)?.code })
    }
    groupMessages.onForgotten = (what) =>
      this.events.emit({
        channel: 'protocol:event',
        data: { type: 'ui.notify', data: { kind: 'groups.forgotten', ...what, profileId: this.profileId } }
      })
    const sweep = setInterval(() => groupMessages.sweep(), 10 * 60_000)
    sweep.unref()
    this.platform.onDispose(() => clearInterval(sweep))
    try {
      this.groupNotes.convert()
    } catch (error) {
      console.warn('[groups] some bot notes are not encrypted yet', { code: (error as NodeJS.ErrnoException)?.code })
    }
    // What a bot said in a Group is forgotten with what its owner has it forget.
    if (this.personalBotStore) this.personalBotStore.onGroupWordsCut = (botId, cut) => forgetSavedReplies(this.groupBotReplies, botId, cut)
    this.managedHosted = new ManagedHosted(
      join(this.homeDir, 'groups', 'managed.json'),
      spacesTransport,
      this.groups,
      this.homeDir,
      () => readIssuers(spacesTransport),
      () => this.groupsMark.moved()
    )
    const accountDevicesScope = () => {
      if (!spacesTransport.linked()) return undefined
      const account = spacesTransport.account()
      if (!isValidAccountPrefix(account)) return undefined
      return { account, link: this.netEngine.plus.generation() }
    }
    this.accountDevices = new AccountDevicesService({
      profileId: this.profileId,
      net: {
        helperFeatures: () => this.netEngine.helperFeatures(),
        currentScope: accountDevicesScope,
        onHelperStateChange: (listener) => this.netEngine.onHelperStateChange(listener),
        onHelperEvent: (listener) => this.netEngine.onHelperEvent(listener),
        request: (op, fields) => this.netEngine.helperRequest(op, fields)
      },
      groups: {
        managed: (op, input, guard) => this.groups.managed(op, input, guard),
        groupFeatures: (groupId) => readGroupAccountDevicesFeatures(this.groups, groupId)
      },
      storage: createFileOutboxStorage(join(this.homeDir, 'groups', 'account-devices-outbox.json')),
      getCodec: createSecretCodec
    })
    this.platform.onDispose(
      this.netEngine.plus.onLinkChange(() => {
        this.accountDevices.onAccountChange(accountDevicesScope(), 'account_switch')
      })
    )
    this.platform.onDispose(() => this.accountDevices.dispose())
    const managedHosted = this.managedHosted
    const rollupModels = responderModels(harness)
    const groupsOwnerNow = () => {
      if (this.requests.stopping) return undefined
      const owner = managedHosted.groupsOwner()
      const current = spacesTransport.linked() ? spacesTransport.account() : 'local'
      return current === owner ? owner : undefined
    }
    /** Bots' answers there reach only who was checked. Without that nothing of other channels is read. */
    const reading = (groupId: string | undefined, waits = false) => this.groups.offersIn(groupId, 'groups.bots.reply.guarded', waits)
    this.channelReads = new ChannelReads({
      reading,
      groups: this.groups,
      owner: groupsOwnerNow,
      root: join(this.homeDir, 'groups', 'access'),
      codec: createSecretCodec,
      changed: (groupId) => this.groupResponders.permissionsChanged(groupId)
    })
    this.channelRollups = new ChannelRollups({
      groups: this.groups,
      owner: groupsOwnerNow,
      models: { list: () => rollupModels.list(), summarize: (route, lines, signal) => rollupReply(harness, route, lines, signal) }
    })
    this.channelSchedules = new ChannelSchedules({
      listens: (groupId, seat) => this.groupResponders.listensAt(groupId, seat),
      groups: this.groups,
      jobs: this.scheduled.channels,
      owner: groupsOwnerNow,
      rights: (groupId) => this.groups.responderRights(groupId),
      rollups: new ScheduledRollups({
        rollups: this.channelRollups,
        label: ({ instanceId, model }) => rollupModels.list().find((m) => m.instanceId === instanceId && m.model === model)?.label,
        root: join(this.homeDir, 'groups', 'rollups'),
        codec: createSecretCodec
      })
    })
    this.scheduled.setChannelRunner(this.channelSchedules)
    this.channelHandoffs = new ChannelHandoffs({
      groups: this.groups,
      root: join(this.homeDir, 'groups', 'handoffs'),
      profileId: this.profileId,
      owner: groupsOwnerNow,
      // Nothing crosses a channel until its owner's rules for that are wired here. Off altogether for now (`HANDOFFS_ON`).
      permit: async () => ({ decision: { do: 'refuse', code: 'no_seat' }, version: 0, still: () => false }),
      mayRead: async () => false,
      mayCarry: async () => false,
      write: (groupId, botId, prompt, signal) => this.groupResponders.write(groupId, botId, prompt, signal),
      runsHere: (groupId, seat) => this.groupResponders.listensAt(groupId, seat),
      creator: (groupId, botId) => this.groupCreators.toGiveWork(groupId, botId),
      schedules: () => this.channelSchedules,
      limitReached: ({ groupId, botId, id, group }) => {
        const mousseBotId = this.groupResponders.personalOf(groupId, botId)
        if (mousseBotId) this.personalBots?.groupWaits(mousseBotId, id, group)
      },
      bots: (groupId) => this.groupResponders.here().filter((bot) => bot.groupId === groupId),
      decide: (groupId, botId, question, signal) => this.groupResponders.decide(groupId, botId, question, signal),
      changed: (groupId) => this.events.emit({
        channel: 'protocol:event',
        data: { type: 'ui.notify', data: { kind: 'groups.bots', handoffs: true, groupId, profileId: this.profileId } }
      }),
      codec: createSecretCodec
    })
    this.groupCreators = new GroupCreators({
      reading,
      working: HANDOFFS_ON,
      profileId: this.profileId,
      root: join(this.homeDir, 'groups', 'creators'),
      codec: createSecretCodec,
      owner: groupsOwnerNow,
      groups: this.groups,
      personal: (groupId, botId) => this.groupResponders.personalOf(groupId, botId),
      changed: (groupId) => this.groupResponders.permissionsChanged(groupId)
    })
    // A remembered owner is enough to hold an unsent draft, but starting a public reply also
    // requires the live sign-in to agree. Nothing from the retired personal bridge is loaded.
    const channelToolCatalogue = mcpGroupTools(() => this.orchestrator.botMcp())
    this.channelTools = new ChannelTools({
      root: join(this.homeDir, 'groups', 'tools'),
      profileId: this.profileId,
      owner: groupsOwnerNow,
      groups: this.groups,
      catalogue: channelToolCatalogue,
      bot: (groupId, channelId, botId) => this.groupResponders.personalAt(groupId, channelId, botId)
    })
    this.groupResponders = new GroupResponders({
      creators: { check: (groupId, botId) => this.groupCreators.check(groupId, botId) },
      reads: this.channelReads,
      tools: this.channelTools,
      ownTools: (groupId, botId) => [
        // They only put a card before the owner, in their private chat.
        ...(this.groupCreators.is(groupId, botId) ? BOT_GROUP_SETUP_TOOLS : [])
      ],
      guarded: reading,
      rights: groupId => this.groups.responderRights(groupId),
      root: join(this.homeDir, 'groups', 'responders'),
      profileId: this.profileId,
      groups: this.groups,
      models: responderModels(harness),
      turn: this.personalBots ? (question, signal) => this.personalBots!.answerInGroup(question, signal) : undefined,
      turnPictures: ({ instanceId, model }, images) => images.every((image) => harness.catalog.promptImages(instanceId, model, image.mimeType)),
      asks: async () => {
        const listed = await this.groups.listed()
        // Nothing listed means the client did not start. Reading on as if it passed nothing on would skip what bots asked.
        if (!listed.length) throw new DomainRpcError('unavailable', 'Group request could not be completed')
        return listed.includes('groups.bots.asks')
      },
      mostAsked: (groupId) => groupMentionLimit(this.groups.limitsFor(groupId)),
      handoffs: this.channelHandoffs,
      // A question of a schedule can be held for it.
      listens: (groupId) => this.scheduled.channels.ready(groupId),
      suggested: () => botModels.suggested(),
      changed: (groupId) => {
        this.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'groups.bots', groupId, profileId: this.profileId } }
        })
        this.groupsMark.moved()
      },
      look: (mousseBotId) => {
        const look = this.personalBots?.botLook(mousseBotId)
        return look && wireBotLook(look)
      },
      recoverPersonal: this.personalBots ? async (groupId, botId, signal) => {
        const session = await this.groups.permissionSession(groupId, signal)
        if (!session?.still() || !session.rights) return
        const live = await this.groups.liveOwner(groupId, session, signal)
        const record = await live?.runner(botId, signal)
        if (session.still()) return record?.binding
        return undefined
      } : undefined,
      route: personalRoute,
      personal: async (binding, asker, signal) => {
        const { groupId } = binding
        const session = await this.groups.permissionSession(groupId, signal)
        if (!session?.still() || !session.rights) return
        const live = await this.groups.liveOwner(groupId, session, signal)
        if (!live) return
        const proof = await personalAnswer(binding, asker, live, signal)
        if (session.still()) return proof
        return undefined
      },
      owner: groupsOwnerNow
    })
    this.servedResponders = new ServedResponders({
      responders: this.groupResponders,
      joined: (spaceId) => this.groups.joinedHere(spaceId),
      // Only of a signed-in person: another computer is theirs by their Mousse ID.
      account: () => (spacesTransport.linked() ? groupsOwnerNow() : undefined)
    })
    this.computerResponders = new ComputerResponders({
      local: this.groupResponders,
      account: () => (spacesTransport.linked() ? groupsOwnerNow() : undefined),
      computers: () => this.botRouter?.otherComputers?.() ?? [],
      paired: (node) => this.netEngine.accountComputerPairing(node as NodeId),
      spaceOf: (groupId) => managedHosted.spaceOf(groupId),
      call: (node, method, params, options) => {
        if (!this.bridgeService) throw new DomainRpcError('peer_offline', 'Networking is unavailable.')
        return this.bridgeService.callComputerGroup(node as NodeId, method, params, options)
      }
    })
    // Its work changes it all the time. How it looks is only told without one.
    this.personalBots?.events.on('changed', ({ botId, activationId }: { botId?: string; activationId?: string }) => {
      if (botId && !activationId) this.groupResponders.lookChanged(botId)
    })
    const offModels = harness.instances.subscribe(({ type }) => { if (type === 'snapshots') this.groupResponders.modelsChanged() })
    const offPermissions = this.groups.subscribePrivate(({ groupId, what }) => {
      if (what === 'roles' || what === 'rights') {
        this.groupResponders.permissionsChanged(groupId)
        // Reading them can have failed for a schedule while they changed.
        this.scheduled.channels.ready(groupId)
      }
    })
    const offLinkChange = this.netEngine.plus.onLinkChange((gen, linked, account) => {
      this.groupResponders.stop()
      this.channelHandoffs.stop()
      void this.groupSetups?.stop()
      groupMessages.setAccount(linked ? account : null)
      groupPictures.again()
      void managedHosted.onLinkChanged(gen, linked, account).then(() => {
        if (this.started && !this.requests.stopping && this.netEngine.plus.generation() === gen) {
          this.groupResponders.start()
          this.channelHandoffs.start()
          this.scheduled.channels.ready()
          this.groupSetups?.ready()
        }
      }).catch(() => console.warn('[groups] bot replies paused after an account change'))
    })
    const offGroups = this.netEngine.plus.onGroups((heard) => managedHosted.heardFromPlus(heard))
    this.platform.onDispose(() => {
      offModels()
      offPermissions()
      offLinkChange()
      offGroups()
      managedHosted.dispose()
    })
    // Hosted Groups are created only through the chat Group client (D3d).
    this.hostedGroups = new HostedGroups(
      this.profileId,
      spacesTransport,
      () => this.ownerAddress.name() ?? 'Owner',
      managedHosted
    )
    if (this.personalBots) {
      const bots = this.personalBots
      const permissions = groupPermissionSource(async () => this.groups)
      const setups = this.groupSetups = new GroupSetups({
        profileId: this.profileId,
        root: join(this.homeDir, 'groups', 'setups'),
        codec: createSecretCodec,
        owner: groupsOwnerNow,
        // Not one of another computer: that computer would have to run it.
        bots: () => bots.service.list().bots.filter(({ id }) => this.isLocalBot(id)).map(({ id, name }) => ({ id, name })),
        hosted: this.hostedGroups,
        groups: this.groups,
        permissions: (groupId, signal) => permissions.resolve(this.profileId, groupId, signal),
        joined: (groupId, mousseBotId) => this.groupResponders.personalIn(groupId, mousseBotId),
        creators: this.groupCreators,
        models: () => responderModels(harness).list().map(({ instanceId, model, label }) => ({ instanceId, model, label })),
        responders: this.groupResponders,
        waits: (groupId, error) => this.groups.waitsFor(groupId, error),
        offers: async (groupId, waits) => ({
          reads: await reading(groupId, waits), sums: await this.channelSchedules.others(groupId, waits), work: HANDOFFS_ON
        }),
        sections: setupSections({
          settings: createSettingsSection({ groups: this.groups }),
          access: createChannelAccessSection({ groups: this.groups, reads: this.channelReads, creators: this.groupCreators }),
          tools: createToolsSection({ tools: this.channelTools, catalogue: channelToolCatalogue }),
          checkins: createCheckinsSection({ schedules: this.channelSchedules })
        }),
        changed: (mousseBotId) => this.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'groups.setup', mousseBotId, profileId: this.profileId } }
        })
      })
      bots.tools.groupSetups = {
        read: (botId, from) => setups.forBot(botId, from),
        propose: (botId, plan, from) => setups.propose(botId, plan, from)
      }
      this.platform.onDispose(() => setups.stop(true))
    }
    // Asking-side coordinator for adding personal bots from other computers on the same Mousse ID.
    this.computerGroups = new ComputerPersonalClient({
      profileId: this.profileId,
      account: () => (spacesTransport.linked() ? spacesTransport.account() : undefined),
      accountKnown: () => {
        const view = this.netEngine.plus.view()
        const state = view.account?.state
        return state === 'active' || state === 'signed_out' || (view.plus !== undefined && !spacesTransport.linked())
      },
      computerPeer: (node) => this.netEngine.accountComputerPairing(node),
      computers: () => this.peers.computers(),
      online: (node) => this.peers.online(node),
      listVersion: (node, signal) =>
        this.bridgeService ? this.bridgeService.computerGroupVersion(node, signal) : Promise.resolve(undefined),
      call: (node, method, params, options) => {
        if (!this.bridgeService) throw new DomainRpcError('peer_offline', 'Networking is unavailable.')
        return this.bridgeService.callComputerGroup(node, method, params, options)
      },
      store: filePendingComputerAddStore(join(this.homeDir, 'groups', 'pending-computer-adds.json')),
      onPeers: (listener) => this.peers.onChange(listener),
      onStatus: (listener) => this.peers.onStatus(listener),
      onAccount: (listener) => this.netEngine.onAccountChange(listener),
      onLink: (listener) => this.netEngine.plus.onLinkChange((_gen, linked) => listener(linked, linked ? spacesTransport.account() : undefined)),
      emitChanged: () =>
        void this.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: 'groups-computers', profileId: this.profileId } }
        })
    })
    this.computerGroups.start()
    this.platform.onDispose(() => this.computerGroups.close())
    this.threadDeletes = new ThreadDeleter({
      store: this.threads.lifecycleStore,
      getThread: (threadId) => this.threads.getThread(threadId),
      listThreads: () => this.threads.listAllThreads(),
      archive: (threadId) => this.archiveIfStartedByPerson(threadId),
      assertIdle: (threadIds) => this.assertDeletable(threadIds),
      // The delete's own request, and the other lifecycle calls, are not waited for; nor are requests of threads the
      // delete does not touch (`deleteGuard`).
      settle: (threadId, budgetMs) => this.waitForDeleteRequests(threadId, budgetMs).catch(() => undefined),
      moveAside: (threadId, operationId, by) => this.moveDeletedThreadAside(threadId, operationId, by),
      restore: (threadId) => this.restoreThread(threadId),
      handWorktrees: (threadIds, owner, options) => this.handWorktreesToDeleted(threadIds, owner, options),
      worktreesHanded: () => this.storageCleanup.sweepDeletedSoon(),
      removeOwnData: (taskId, location) => this.removeDeletedThreadData(taskId, location),
      purged: (record) => this.threadPurged(record),
      log: (message, details) => console.warn(message, details)
    })
    this.lifecycle = new ResourceLifecycleCoordinator(this.threads.lifecycleStore, {
      assertCanTrash: (record) => this.assertLifecycleIdle(record.taskId),
      drain: async (record) => {
        const owned = this.lifecycleOwnedTasks(record.taskId)
        const botThreads = new Set(this.personalBots?.botThreadsAmong(owned.map((task) => task.taskId)) ?? [])
        // Every check that does not depend on the bot's own turns comes first, so a trash refused by
        // other work leaves the bot untouched.
        for (const task of owned) this.threadRuntimes.assertDeletable(task.taskId, { ignoreTurn: botThreads.has(task.taskId) })
        const runs = await this.platform.workflowRuns.runtime.list({ profileId: this.profileId })
        if (
          runs.some(
            (run) =>
              owned.some((task) => task.taskId === run.threadId) &&
              !['succeeded', 'failed', 'cancelled'].includes(run.state)
          )
        ) {
          throw new ResourceLifecycleError(
            'busy',
            'Cannot trash thread: an owned workflow is still active or waiting'
          )
        }
        // The trash was accepted for exactly these threads (fresh operation, current generation) and
        // passed every other check: only now do the bot activations on them end and their runs stop
        // (PR 6 §4). A stale, refused or replayed trash never gets here. A stop that does not finish
        // within its deadline is reported busy and nothing moves; the activations it ended stay ended,
        // since their stop is already under way. Context threads are retired only after the move.
        if (this.personalBots && !(await this.personalBots.quiesceForTrash(owned.map((task) => task.taskId), this.trashedBy.get(record.taskId) ?? 'unknown')))
          throw new ResourceLifecycleError('busy', 'Cannot trash thread: the bot working in it is still stopping')
        // The final proof, now that the bot's turns have ended: no turn, and every lease free. A
        // stopped bot turn lets go of its lease as it unwinds, so that is waited for briefly.
        const prove = (): void => {
          for (const task of owned) this.threadRuntimes.assertDeletable(task.taskId)
          for (const task of owned) settleThreadMutationOwnership(task.location)
        }
        const until = Date.now() + 5_000
        for (;;) {
          try {
            prove()
            break
          } catch (error) {
            const busy = error instanceof Error && (('code' in error && (error as { code?: unknown }).code === 'busy') || error.name === 'LeaseBusyError')
            if (!botThreads.size || !busy || Date.now() >= until) throw error
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
        }
      },
      settleMutationOwnership: async (record) => {
        const owned = this.lifecycleOwnedTasks(record.taskId)
        for (const task of owned) settleThreadMutationOwnership(task.location)
      },
      projectIndex: (record) => {
        this.threads.projectLifecycleIndex(record)
        const restoring = currentLifecycleOperation(record)?.kind === 'restore'
        const owned = this.lifecycleOwnedTasks(record.taskId)
        for (const task of owned) {
          this.threads.cancelLifecycleQueue(task, currentLifecycleOperation(record)!.id)
          this.threadRuntimes.disposeRuntime(task.taskId)
          if (restoring)
            this.orchestrator.markThreadRestored(task.taskId)
          else this.orchestrator.markThreadDeleted(task.taskId)
        }
        // A second, idempotent pass once the threads moved; restoring never revives an activation.
        if (!restoring) {
          try { this.personalBots?.afterTrash(owned.map((task) => task.taskId), this.trashedBy.get(record.taskId) ?? 'unknown') } catch (error) { console.warn('bot activations could not be ended after the trash', { error: error instanceof Error ? error.message : String(error) }) }
        }
      },
      quiesceDisk: () => deleteStep('quiesceDisk', () => { this.threads.quiesceAllThreadStorage(); return this.storageUsage.pause() })
    })
    this.undoRetention = new UndoRetentionSweeper(this.threads.lifecycleStore)
    this.threadExpiry = new ThreadExpiryService({
      listThreads: () => this.threads.listAllThreads(),
      runInProgress: (threadId) => this.lifecycleOwnedTasks(threadId).some((task) => this.orchestrator.isTurnActive(task.taskId) || this.runEngine.getActiveRun(task.taskId) !== null),
      stop: async (threadId) => { await this.orchestrator.stopThread(threadId, 'expired', { clearQueue: true, starter: 'local' }) },
      quiesce: (threadId) => {
        // What the expired threads launched on other computers is stopped there; nothing there is archived or deleted.
        this.orchestrator.stopRemoteLaunches(this.lifecycleOwnedTasks(threadId).map((task) => task.taskId), 'expired', 'local')
        // A question waiting for an answer and an open terminal are not a run: they end at expiry.
        for (const task of this.lifecycleOwnedTasks(threadId)) {
          this.questions.dismissAllForThread(task.taskId, 'stopped')
          this.ptyManager.killByThreadId(task.taskId)
        }
      },
      archive: (threadId) => this.archiveExpiredThread(threadId),
      onRunEnd: (listener) => this.onRunEnd(listener),
      log: (message, details) => console.warn(message, details)
    })
    this.threadHide = new ThreadHideService({
      listThreads: () => this.threads.listAllThreads(),
      unhide: (threadId) => { this.threads.setThreadHide(threadId, null) },
      onWoke: () => {
        const { threads } = this.threads.listAllThreadsVersioned()
        this.events.emit({ channel: 'protocol:event', data: { type: 'threads.updated', data: { threads } } })
      }
    })
    this.incognitoReaper = new IncognitoThreadReaper({
      scanRoots: () => this.incognitoRoots(),
      rootState: (rootId) => this.incognitoRootState(rootId),
      rootOf: (threadId) => this.orchestrator.incognitoRootOf(threadId),
      commit: (threadId) => this.threadDeletes.commit(threadId),
      listThreads: () => this.threads.listAllThreads(),
      isViewed: (threadId) => this.orchestrator.residency.isViewed(threadId),
      stop: (threadId) => this.stopIncognitoFamily(threadId),
      // What the delete would refuse, ended as an expiry ends it: launches on other computers, questions, terminals, and
      // the workflow runs started on it (one waiting for input or an approval would refuse it for good). First, a move
      // into or out of the trash that stopped halfway (a failure, a quit) is finished, for the chat and every thread of
      // it, after the start's lifecycle pass, which finishes the moves a crash left and reads the same records.
      quiesce: async (threadId) => {
        await this.startupLifecycleDone
        await this.finishIncognitoMoves(threadId)
        const family = this.incognitoFamily(threadId)
        this.orchestrator.stopRemoteLaunches(family, 'deleted', 'local')
        for (const taskId of family) {
          this.questions.dismissAllForThread(taskId, 'stopped')
          this.ptyManager.killByThreadId(taskId)
        }
        await this.platform.workflowRuns.cancelForThreads(new Set(family), 'deleted')
      },
      // It goes where it is, never archived, with its subagent threads and all it made (`ThreadDeleter`).
      deleteForGood: (threadId) => this.deleteExpiredThread(threadId),
      log: (message, details) => console.warn(message, details)
    })
    this.orchestrator.residency.onViewChange((threadId, viewed, cause) => this.incognitoReaper.viewChanged(threadId, viewed, cause))
    this.threads.on('created', (thread: Thread) => this.incognitoReaper.created(thread))
    // A thread that goes to or comes back from the trash, or is purged, is announced with the whole list (`ThreadDataStore`,
    // `wholeList`): the reaper learns of an incognito chat it names, whatever step of the move it is at, and checks soon.
    this.threads.on('list-changed', (change: { id?: string; wholeList?: boolean }) => {
      if (change?.wholeList) this.incognitoReaper.listChanged(change.id)
    })
    this.pullRequestWatch = new PullRequestWatchService({
      threads: this.threads,
      codeHost: this.gitService.codeHost,
      // The project's checkout names the repository every worktree of it shares, and exists whatever happens to a worktree.
      folderFor: (threadId) => resolveThreadProjectPath(this.projects, this.threads, threadId) ?? null,
      checkoutFolderFor: (threadId) => this.orchestrator.mcpToolHost().gitFolderOf?.({ threadId }) ?? null,
      isAvailable: (threadId) => {
        const record = this.threads.lifecycleStore.get(threadId)
        return !record || record.state === 'active'
      },
      runStore: () => this.runEngine.store,
      notify: (threadId, text, messageId, noticeLine) => this.orchestrator.noteThreadUpdate(threadId, text, { messageId, noticeLine }),
      wake: (threadId, payload, key) => { postNote(this.runEngine, key, payload, threadId, this.runEngine.store.starterOf(payload.setByRun)) },
      projectFolders: () => this.projects.listProjects().map((project) => project.path),
      onChanged: (threadId) => this.orchestrator.backgroundWorkChanged(threadId),
      onRunEnd: (listener) => this.onRunEnd(listener)
    })
    this.orchestrator.setPullRequestWatch(this.pullRequestWatch)
    this.threadPullRequests = new ThreadPullRequestService({
      threads: this.threads,
      codeHost: this.gitService.codeHost,
      pushes: threadPushes,
      threadOf: async (folder) => {
        const owner = (await this.worktreeList.atPath(folder))?.owner
        return (owner?.kind === 'thread' || owner?.kind === 'subagent') && owner.profileId === this.profileId ? owner.threadId : undefined
      },
      onRunEnd: (listener) => this.onRunEnd(listener),
      file: join(homeDir, 'thread-pushes.json')
    })
    // A bot's wakes on a thread look when its run ends or it is archived, not only at the next tick. The run's end is
    // told before its turn lets go of the thread, and its next run may start at once: the wakes take the outcome from
    // this event, not from how the thread stands.
    this.orchestrator.on('run-event', (event: ThreadEvent) => {
      const run = event.payload as RunRecord
      if (event.type !== 'run.status') return
      if (run.status === 'running') void this.agentBrowserInstance?.runStarted(event.threadId).catch(() => undefined)
      if (!TERMINAL_RUN_STATUSES.has(run.status)) return
      const ended = { status: run.status, runId: run.runId, ...(run.completedAt ? { endedAt: run.completedAt } : {}) }
      this.personalBots?.threadRunEnded(event.threadId, ended)
      this.threadWakes.threadRunEnded(event.threadId, ended)
      // The run gives back the browser tabs it held; a person's takeover of one then hands back to no one.
      this.agentBrowserInstance?.runEnded(run.runId)
    })
    this.orchestrator.on('thread-archived', (payload: { threadId: string }) => {
      this.personalBots?.threadRunEnded(payload.threadId)
      this.threadWakes.threadRunEnded(payload.threadId)
      this.agentBrowserInstance?.threadGone(payload.threadId)
    })
    // What a thread runs in the background changed (a monitor, command or hold ended, a wake-up of its own fired): wakes
    // waiting for it to be done look now, not at the next tick.
    this.orchestrator.on('background-work', (payload: { threadId: string }) => {
      void this.personalBots?.checkWakeEvents(undefined, { threadId: payload.threadId }).catch(() => undefined)
      this.threadWakes.threadRunEnded(payload.threadId)
    })
    // Retry clears why a thread's worktree could not be set up: a bot's job still open on its failed run (a restart lost
    // the run's end) reads it first and ends with why, and the retried run's work opens a follow-up job.
    this.orchestrator.on('setup-retry', (payload: { threadId: string }) => this.personalBots?.checkJobs(payload.threadId))
    // Any Stop that reaches a thread, and every subagent below it, ends its watch at once. An archive is one too. An
    // automation that wakes on the thread's pull request goes on: it gets a watch of its own again.
    this.orchestrator.on('threads-stopped', (payload: { threadIds: string[] }) => {
      this.pullRequestWatch.onStopped(payload.threadIds)
      for (const threadId of payload.threadIds) this.syncThreadEventWatch(threadId)
    })
    // An archived thread's watch ends as archived, not as stopped (`OrchestratorService.archiveThread`).
    this.orchestrator.on('thread-archived', (payload: { threadId: string }) => this.pullRequestWatch.onEnded(payload.threadId, 'archived'))
    // Thread-event automations wake on their pull request's activity, never on what their own run caused.
    const threadEvents = new ThreadEventTriggers({
      jobs: () => this.scheduled.listJobs(),
      queue: (jobId, kinds, options) => this.scheduled.queueThreadEvent(jobId, kinds, options)
    })
    this.pullRequestWatch.on('read', (event: PullRequestWatchRead) => threadEvents.onRead(event))
    this.pullRequestWatch.on('updated', (event: PullRequestWatchUpdate) => threadEvents.onUpdated(event))
    this.storagePolicy = new StoragePolicyStore(this.threads.lifecycleStore, () =>
      this.storageCleanup.scheduleAfterPolicyChange()
    )
    this.storageCleanup = new StorageCleanupService({
      store: this.threads.lifecycleStore,
      threads: this.threads,
      policy: this.storagePolicy,
      worktreeList: this.worktreeList,
      installationHome: shared.installationHome,
      // A run that freed space has made the cached numbers wrong.
      onRunComplete: (report) => { if (report.counts.removed > 0) this.storageUsage.rescanSoon() },
      onSpaceChanged: () => this.storageUsage.rescanSoon(),
      tidySpares: () => tidySpares(shared.installationHome),
      quiesceDisk: () => { this.threads.quiesceAllThreadStorage(); return this.storageUsage.pause() },
      // A project's own folder names to trim (Settings → Storage), for the worktree's thread.
      extraTrimFolders: (record) => {
        const threadId = record.owner.kind === 'deleted-thread' ? record.owner.previous.threadId : record.owner.kind === 'dispatch' || record.owner.kind === 'folder' ? undefined : record.owner.threadId
        const projectId = threadId ? this.threads.getThread(threadId)?.projectId : undefined
        return (projectId ? this.projects.getProject(projectId)?.trimFolders : undefined) ?? []
      }
    })
    this.storageUsage = new StorageUsageService({
      store: this.threads.lifecycleStore,
      threads: this.threads,
      projects: this.projects,
      installationHome: shared.installationHome,
      worktreeList: this.worktreeList,
      // The native browser's sessions are in the app's Electron folder: the one it names for its services
      // (`configureElectronContext`), or, for a service started without it, the one the app uses for this home.
      electronUserData: resolveElectronUserData(desktopAppData(), { ...process.env, MOUSSE_HOME: shared.installationHome }),
      browserPartitions: () => this.browserPartitions(),
      busy: () => this.storageCleanup.isRunning()
    })
    this.wireServiceEvents()
    void opts?.headless
  }

  /**
   * The trash's admission (`ResourceLifecycleHooks.assertCanTrash`): nothing of these threads runs, and no other work the
   * delete touches (`deleteGuard`) is in flight. Work of unrelated threads goes on.
   */
  private assertLifecycleIdle(taskId: string): void {
    const owned = this.lifecycleOwnedTasks(taskId)
    // A bot's turns on these threads are not other work: the accepted trash stops them in its drain.
    const botThreads = new Set(this.personalBots?.botThreadsAmong(owned.map((task) => task.taskId)) ?? [])
    for (const task of owned) this.threadRuntimes.assertDeletable(task.taskId, { ignoreTurn: botThreads.has(task.taskId) })
    this.platform.workflowRuns.assertLifecycleIdle(new Set(owned.map((task) => task.taskId)))
    let guard: ReturnType<MmsProfileServices['deleteGuard']> | undefined
    const blocks = (scope: WorkScope | null) =>
      (guard ??= this.deleteGuard([taskId, ...owned.map((task) => task.taskId)]))(scope)
    const execution = this.lifecycleExecution().filter(({ label }) => !(label.startsWith('bot-turn:') && botThreads.has(label.slice('bot-turn:'.length))))
    const blocked = execution.flatMap((entry) => { const why = blocks(entry.scope); return why ? [{ label: entry.label, why }] : [] })
    if (blocked.length) throw deleteBusy(blocked)
    const activeRequests = this.requests.entries().flatMap((entry) => {
      const why = LIFECYCLE_EXEMPT_METHODS.has(entry.label.replace(/^rpc:/, '')) ? undefined : blocks(entry.scope)
      return why ? [{ label: entry.label, why }] : []
    })
    if (activeRequests.length) throw new ResourceLifecycleError('busy', requestsBusy('Cannot trash thread', activeRequests))
    // A thread whose delete is recorded is fenced already: the move proves its writers let go under its own operation.
    if (this.threads.lifecycleStore.get(taskId)?.state === 'deleting') return
    for (const task of owned) {
      // A bot turn on a thread this trash would stop holds that thread's execution lease. The drain
      // stops it and then proves ownership, so admission does not refuse the trash for it.
      if (botThreads.has(task.taskId)) continue
      if (existsSync(task.location)) settleThreadMutationOwnership(task.location)
    }
  }

  /**
   * How a wake sees a thread (`wakeThreadState`), a bot's and a thread agent's alike; `reachable` is who may wait on it.
   * A thread works while a turn or run of it is live, waits its turn, or is paused by a usage limit (it goes on by itself).
   */
  private wakeThreadDeps(reachable: (from: string, threadId: string) => boolean): WakeThreadDeps {
    return {
      thread: (id) => this.threads.getThread(id),
      trashed: (id) => {
        const record = this.threads.lifecycleStore.get(id)
        return Boolean(record && record.state !== 'active')
      },
      reachable,
      working: (id) => this.orchestrator.isTurnActive(id) || this.runEngine.getActiveRun(id) !== null || this.runEngine.store.getPausedRun(id) !== null,
      lastRun: (id) => {
        const run = this.runEngine.store.latestRun(id)
        return run ? { status: run.status, endedAt: run.completedAt } : undefined
      },
      // A turn still saving a run that already ended holds that run, not the message queued behind it (which may be
      // taken back): a wake set then waits for the run it saw end.
      currentRun: (id) => (this.runEngine.getActiveRun(id) ?? this.runEngine.store.getPausedRun(id))?.runId
        ?? this.orchestrator.activeTurnRunId(id) ?? this.runEngine.store.listQueuedRuns(id)[0]?.runId,
      run: (id, runId) => {
        const run = this.runEngine.store.getRun(runId)
        return run && run.threadId === id ? { status: run.status, endedAt: run.completedAt, ended: TERMINAL_RUN_STATUSES.has(run.status) } : undefined
      },
      // The rule a subagent's result waits on, the thread's own wake-ups still to come, and the pull request its agent
      // watches. One that can't be read keeps the wake waiting: the next look reads it again.
      busy: (id, from) => {
        try {
          return childBusy(this.runEngine.store, id) || this.threadWakes?.has(id, from) === true || Boolean(this.pullRequestWatch?.activeAgentWatch(id))
        } catch {
          return true
        }
      }
    }
  }

  /**
   * A pull request a wake waits on, read through the first of the person's projects whose repository it is. `fresh`: a
   * wake's read from its deadline on, which takes no cached value or read in flight from before the deadline.
   */
  private wakePullRequestState(repo: string, number: number, fresh?: { notBefore: number }): ReturnType<typeof pullRequestStateOf> {
    return pullRequestStateOf({
      folders: () => this.projects.listProjects().map((project) => project.path),
      repository: async (folder) => (await this.gitService.codeHost.repositoryIdentity(folder)).nameWithOwner,
      pullRequest: async (folder, n, read) => {
        const [detail, viewer] = await Promise.all([
          this.gitService.codeHost.getPullRequestDetail(folder, n, { lineComments: false, ...(read ? { notBefore: read.notBefore } : {}) }),
          this.gitService.codeHost.viewerLogin(folder).catch(() => null)
        ])
        return { ...detail, viewer }
      }
    }, repo, number, fresh)
  }

  /** Why a thread is not idle for storage cleanup, or undefined. Looks only at what is already loaded. */
  private threadPendingWork(threadId: string): string | undefined {
    return threadHasPendingWork(
      {
        orchestrator: this.orchestrator,
        runEngine: this.runEngine,
        pendingQueueLength: (id) => listPendingQueue(this.runEngine.queue.list(id)).length,
        questions: this.questions,
        ptyManager: this.ptyManager,
        threadRuntimes: this.threadRuntimes,
        executionBusy: (ids) => {
          try { this.platform.workflowRuns.assertLifecycleIdle(ids) } catch { return 'A workflow is running or waiting' }
          return undefined
        },
        listThreads: () => this.threads.listAllThreads()
      },
      threadId
    )
  }

  /**
   * Why others use `path`, a worktree storage cleanup would remove, or undefined. A project whose folder is in it keeps
   * it even with nothing running: removing it takes that project's folder away. A running turn or an open terminal of a
   * thread other than `exceptThreadId` and its subagents keeps it while it works there. Reads only what is in memory.
   */
  private otherWorkIn(path: string, exceptThreadId?: string): string | undefined {
    const root = canonicalPathSync(path)
    const inside = (folder: string | undefined) => Boolean(folder) && pathWithin(root, canonicalPathSync(folder!))
    if (this.projects.listProjects().some((project) => inside(project.path))) return "A project's folder is in this worktree"
    let except: Set<string> | undefined
    const other = (threadId: string) => !(except ??= new Set(exceptThreadId ? [exceptThreadId, ...threadDescendants(this.threads.listAllThreads(), exceptThreadId)] : [])).has(threadId)
    if (this.orchestrator.liveWorkspaceClaims().some((claim) => inside(claim.path) && other(claim.threadId))) return 'Another thread is working in this worktree'
    if (this.ptyManager.runningTerminals().some((terminal) => inside(terminal.cwd) && other(terminal.threadId) && this.ptyManager.isAlive(terminal.ptyId))) return 'A terminal is open in this worktree'
    return undefined
  }

  /** The profile's execution a delete looks at: turns and sends, agent and chat runs, automations, MCP work. */
  private lifecycleExecution(): OwnedWorkEntry[] {
    return [
      ...this.orchestrator.getOwnedWork(),
      ...this.platform.getActiveWork(),
      ...this.scheduled.getActiveWork(),
      ...this.mcpManager.getActiveWork()
    ]
  }

  /**
   * Which work keeps a delete of `threadIds` from going ahead, and why (`DeleteBlock`); undefined for work it does not
   * touch. Counted: work of the profile or of unknown reach (`scope: null`); work of these threads and their subagent
   * threads; work of a thread they launched (or its subagents); and work of a thread whose folder is inside one of their
   * own worktrees or thread folders. A delete keeps the worktrees, branches and refs (the worktree list saves them), so
   * another thread's work in the same repository is not touched by it and goes on.
   */
  private deleteGuard(threadIds: readonly string[]): (scope: WorkScope | null) => DeleteBlock | undefined {
    const family = new Set<string>()
    for (const id of threadIds) {
      family.add(id)
      for (const subagent of this.threadDeletes.subagentsOf(id)) family.add(subagent)
      // A thread waiting for recovery is refused by the trash on its own; its owned children are then left out here.
      if (this.threads.lifecycleStore.get(id)) { try { for (const task of this.lifecycleOwnedTasks(id)) family.add(task.taskId) } catch { /* see above */ } }
    }
    // Threads they launched (`createdByThreadId`), and those threads' own subagents and launches.
    const related = new Set(family)
    const listed = this.threads.listAllThreads()
    for (let grew = true; grew;) {
      grew = false
      for (const thread of listed) {
        if (related.has(thread.id)) continue
        const parent = thread.lineage?.parentThreadId
        if ((thread.createdByThreadId && related.has(thread.createdByThreadId)) || (parent && related.has(parent))) { related.add(thread.id); grew = true }
      }
    }
    const facts = new Map<string, ReturnType<MmsProfileServices['threadWorkspaceFacts']>>()
    const factsOf = (id: string) => {
      if (!facts.has(id)) facts.set(id, this.threadWorkspaceFacts(id))
      return facts.get(id)
    }
    // Folders of the family no other thread may work in: their own worktrees (never a project's own folder, which is the
    // person's and which no delete touches) and their thread folders. A shared subagent's folder is its parent's: its
    // delete removes nothing there (its inventory has no worktree), so its parent's work there does not count.
    const owned: string[] = []
    for (const id of family) {
      const own = factsOf(id)
      if (!own) continue
      if (own.location) owned.push(own.location)
      if (own.worktree && own.ownWorktree && !own.projectFolder) owned.push(own.worktree)
    }
    return (scope) => {
      if (!scope || !scope.threadIds.length) return 'profile'
      for (const id of scope.threadIds) {
        if (family.has(id)) return 'thread'
        if (related.has(id)) return 'launched'
        const other = factsOf(id)
        // A thread not known here (another computer's, one already gone) is work of unknown reach.
        if (!other) return 'profile'
        if (other.worktree && owned.some((folder) => pathsOverlap(canonicalPathSync(other.worktree!), canonicalPathSync(folder)))) return 'worktree'
      }
      return undefined
    }
  }

  /**
   * Where a thread keeps its data and works: its folder, its worktree (or project folder) and repository, its project.
   * Read only: from the list caches (`ThreadDataStore.peekThread`), else from the thread's lifecycle record and the
   * `meta.json` and `workspace.json` in its folder. No project is scanned, and no thread folder is resolved, registered
   * or migrated. A thread in the trash is read the same way. A subagent with no workspace record of its own works in its
   * parent's (a `shared` one in the parent's folder, `workspaceBinding.sharedPath`), so it has its parent's facts.
   */
  private threadWorkspaceFacts(threadId: string, seen = new Set<string>()): ThreadWorkspaceFacts | undefined {
    const record = this.threads.lifecycleStore.get(threadId)
    // The list caches, then the lifecycle record's `meta.json`: never `getThread`, which may scan every project and
    // migrate and register what it finds. A thread found in neither is of unknown reach (undefined).
    const meta: ThreadFacts | undefined = this.threads.peekThread(threadId) ?? (record ? readThreadFacts(record.location, threadId) : undefined)
    if (!meta && !record) return undefined
    const location = record?.location
    const workspace = location ? readThreadWorkspaceRecord(location) : undefined
    const facts: ThreadWorkspaceFacts = { location, worktree: workspace?.worktreePath, ownWorktree: Boolean(workspace?.worktreePath), projectFolder: workspace?.kind === 'project-folder', repositoryId: workspace?.repositoryId, projectId: meta?.projectId }
    const parent = meta?.lineage?.parentThreadId
    if (workspace || !parent || parent === threadId || seen.has(parent)) return facts
    seen.add(threadId)
    const up = this.threadWorkspaceFacts(parent, seen)
    if (!up) return facts
    // The shared path is the parent's own folder: a project's own folder stays one. It is not this thread's own.
    return { ...facts, worktree: meta?.workspaceBinding?.sharedPath ?? up.worktree, ownWorktree: false, projectFolder: up.projectFolder, repositoryId: up.repositoryId, projectId: facts.projectId ?? up.projectId }
  }

  /**
   * Waits up to `budgetMs` for the requests a delete of `threadId` would be refused for (`deleteGuard`): requests of the
   * profile or of unknown reach, and requests of the threads it touches. Lifecycle calls are not waited for.
   */
  private waitForDeleteRequests(threadId: string, budgetMs: number): Promise<void> {
    let guard: ReturnType<MmsProfileServices['deleteGuard']> | undefined
    return this.requests.waitForIdle(Math.max(1, Math.round(budgetMs)), (label, scope) =>
      !LIFECYCLE_EXEMPT_METHODS.has(label.replace(/^rpc:/, ''))
      && (guard ??= this.deleteGuard([threadId]))(scope) !== undefined)
  }

  /**
   * Removes the copies of a thread deleted for good that live outside its folder (issue #3164): the folder each agent
   * worked in while it had no project (`Harness.releaseStandaloneWorkspaces`), the text the run database
   * kept of it: its effects (`EffectOutbox.forgetThread`), and its subagents' results, notices and fork records
   * (`forgetThreadText`), and its agents' own session files (`Harness.forgetDeletedThread`).
   * Returns what could not be removed; each part is tried whatever the others did.
   */
  private async releaseDeletedThreadCopies(taskId: string): Promise<LeftBehind[]> {
    const left: LeftBehind[] = []
    const remove = async (what: string, work: () => unknown): Promise<void> => {
      try { await work() } catch (error) { left.push({ what: `${taskId} ${what}`, error }) }
    }
    await remove('working folder', () => {
      if (!this.harnessImpl) throw new Error('Providers are not ready yet')
      return this.harnessImpl.releaseStandaloneWorkspaces(taskId)
    })
    await remove('message text', () => this.runEngine.outbox.forgetThread(taskId))
    await remove('background commands', () => this.runEngine.movedCommands.forgetThread(taskId))
    await remove('task results, notices and fork records', () => forgetThreadText(this.runEngine.store, taskId))
    // What each agent kept of the sessions it ran the thread in, in its own folders (issue #683).
    await remove('agent sessions', () => {
      if (!this.harnessImpl) throw new Error('Providers are not ready yet')
      return this.harnessImpl.forgetDeletedThread(taskId, threadSessionRefs(this.runEngine.store, taskId))
    })
    return left
  }

  /**
   * What a deleted thread keeps outside its folder, removed before the folder (`ThreadDeleteDeps.removeOwnData`): an Undo
   * release it prepared is let go, its copies go (`releaseDeletedThreadCopies`), its browser's tabs close and its site
   * data goes, an incognito chat's or an expired thread's snapshots go with it (a person's delete keeps them, as it keeps
   * the work), and its workflow records, scratch folders and the scheduled jobs that end with it go
   * (`removeThreadOwnData`). Each part is tried whatever the others did; what is left keeps the thread in the trash for
   * the next try.
   */
  private async removeDeletedThreadData(taskId: string, location: string): Promise<void> {
    // A release left prepared would keep its receipt reserved in the repository for good; one that can't be reached
    // (a repository on a drive that is not there) is left reserved.
    try { await cancelPreparedReceiptRefReleases(location) } catch (error) {
      console.warn('a deleted thread\'s prepared Undo releases could not be let go', { threadId: taskId, error: error instanceof Error ? error.message : String(error) })
    }
    const left = await this.releaseDeletedThreadCopies(taskId)
    const remove = async (what: string, work: () => unknown): Promise<void> => {
      try { await work() } catch (error) { left.push({ what: `${taskId} ${what}`, error }) }
    }
    // Archive never does this: an archived thread comes back with its sign-ins.
    await remove('browser session', () => this.browserHost.forgetSession({ kind: 'thread', threadId: taskId }, { erase: true }))
    if (threadFolderGoesForGood(location)) {
      await remove('snapshots', () => releaseThreadSnapshots(location, undefined, { discardAuthorized: true, ...(threadFolderIncognito(location) ? { removeNow: true } : {}) }))
    }
    await remove('scheduled jobs and workflow records', () => removeThreadOwnData({ profileId: this.profileId, profileHome: this.homeDir, lifecycleRoot: this.threads.lifecycleStore.root, thread: threadFolderMeta(location), jobs: this.scheduled }, taskId))
    if (left.length) throw leftBehindError(left)
  }

  /** A deleted thread's data is gone (`ThreadDeleteDeps.purged`): its search rows, runtime and caches go too. */
  private async threadPurged(record: TaskLifecycleRecord): Promise<void> {
    this.storageUsage.rescanSoon()
    await this.threads.projectPurgedIndex(record)
    this.threadRuntimes.disposeRuntime(record.taskId)
    this.orchestrator.markThreadDeleted(record.taskId, { purged: true })
    // The copies of web pictures its replies showed go with it; nothing could ask for them again.
    void this.webPictures.drop({ kind: 'thread', id: record.taskId }).catch(() => undefined)
  }

  /**
   * Hands the worktrees of `threadIds` on the worktree list (their own, and their workflow agents') to the deleted thread
   * `owner` (`ThreadDeleteDeps.handWorktrees`). `complete`: the list's start check runs first, so a worktree an older
   * version made is on the list before its thread's records go.
   */
  private async handWorktreesToDeleted(threadIds: readonly string[], owner: DeletedThread, options: { complete?: boolean } = {}): Promise<void> {
    if (options.complete) await this.worktreeList.checkAtStart()
    for (const threadId of threadIds) await this.worktreeList.handToDeletedThread(this.profileId, threadId, owner)
  }

  private lifecycleOwnedTasks(taskId: string): TaskLifecycleRecord[] {
    const records = this.threads.lifecycleStore.list()
    const ids = new Set([taskId])
    let changed = true
    while (changed) {
      changed = false
      for (const record of records)
        if (record.parentTaskId && ids.has(record.parentTaskId) && !ids.has(record.taskId)) {
          ids.add(record.taskId)
          changed = true
        }
    }
    const byId = new Map(records.map((record) => [record.taskId, record]))
    return records.filter((record) => {
      if (!ids.has(record.taskId)) return false
      let child = record
      while (child.taskId !== taskId) {
        // Independently trashed children retain their own fence and restore choice; one deleted for good holds nothing.
        if (child.state === 'trashed' || child.state === 'purged' || child.state === 'deleting') return false
        if (child.state !== 'active')
          throw new Error(
            'Owned child lifecycle operation requires recovery before moving its parent'
          )
        const parent = child.parentTaskId ? byId.get(child.parentTaskId) : undefined
        if (!parent) throw new Error('Owned child lifecycle parent is missing')
        child = parent
      }
      return true
    })
  }

  resolveLifecycleOperationId(
    taskId: string,
    kind: 'trash' | 'restore',
    operationId?: string
  ): string {
    if (operationId !== undefined) return operationId
    const pending = this.threads.lifecycleStore.get(taskId)?.operations.at(-1)
    return pending?.kind === kind && !['completed', 'rejected'].includes(pending.phase)
      ? pending.id
      : randomUUID()
  }

  /**
   * Archives a thread whose expiry passed, as the sidebar's Archive does (what it runs stops), then removes the expiry
   * so it is not expired any more: it can be unarchived and used again. Archived first, so a crash in between archives
   * it again on the next pass. Its subagents on other computers are told the expiry is gone, so they are kept there.
   * Nobody waits on the expiry sweep, so it still waits for the Stop: one expired thread at a time, and the expiry
   * goes only once what it ran has ended.
   */
  private async archiveExpiredThread(threadId: string): Promise<void> {
    if (!this.threads.getThread(threadId)?.archivedAt) await this.orchestrator.archiveThread(threadId, true, { waitForStop: true, by: 'local' })
    this.threads.updateThreadMeta(threadId, { expiresAt: undefined, expiryStopsRun: undefined }, { touch: false })
    this.orchestrator.threadExpiryChanged(threadId, 'local')
    this.events.emit({ channel: 'threads:updated', data: this.threads.listAllThreads() })
  }

  /**
   * Deletes an incognito chat no window shows (`IncognitoThreadReaper`), where it is, with its subagent threads. Its
   * data goes in the background; it is gone from every list once this returns.
   */
  private async deleteExpiredThread(taskId: string): Promise<void> {
    const record = await this.deleteThreadForGood(taskId, { expiry: true })
    if (record.state !== 'deleting' && record.state !== 'purged') throw new Error(record.blockedReason ?? `The delete stopped with the thread ${record.state}`)
    this.events.emit({ channel: 'threads:updated', data: this.threads.listAllThreads() })
  }

  /**
   * The move of a thread whose delete is recorded (`deleting`) into the trash (`ThreadDeleteDeps.moveAside`): a move a
   * stop cut short is finished, one already done is left as it is, and otherwise the folder moves now.
   */
  private async moveDeletedThreadAside(taskId: string, operationId?: string, by?: Starter): Promise<TaskLifecycleRecord> {
    const last = this.threads.lifecycleStore.require(taskId).operations.at(-1)
    if (last && !['completed', 'rejected'].includes(last.phase)) await this.lifecycle.recover(taskId)
    else if (!(last?.kind === 'trash' && last.phase === 'completed')) await this.trashThread(taskId, operationId, undefined, by)
    return this.threads.lifecycleStore.require(taskId)
  }

  /** Who trashes a thread now, for the Stop of the bots' turns in it (`drain`); nobody once a restart finishes the move. */
  private readonly trashedBy = new Map<string, Starter>()

  /** A move of the thread's folder into the trash (an older version's Trash, and the step of a delete). */
  async trashThread(taskId: string, operationId?: string, expectedGeneration?: number, by: Starter = 'unknown'): Promise<TaskLifecycleRecord> {
    if (!this.threads.lifecycleStore.get(taskId)) this.threads.getThreadDir(taskId)
    // A trashed thread is not listed and cannot be written to, so its watch ends now, while its folder still resolves.
    this.pullRequestWatch.onEnded(taskId, 'trashed')
    this.trashedBy.set(taskId, by)
    try {
      await this.lifecycle.trash({ taskId, operationId: this.resolveLifecycleOperationId(taskId, 'trash', operationId), expectedGeneration })
    } finally {
      this.trashedBy.delete(taskId)
    }
    // What it launched on other computers is stopped there; nothing there is deleted.
    this.orchestrator.stopRemoteLaunches([taskId], 'deleted', by)
    return this.threads.lifecycleStore.require(taskId)
  }

  /**
   * Deletes a thread and its subagent threads for good (`ThreadDeleter`): it must be archived, or be Mousse's own
   * delete (`internal`) or an incognito chat's (`expiry`). Its worktrees are saved by storage cleanup and stay until the
   * person forgets them.
   */
  async deleteThreadForGood(taskId: string, options: DeleteOptions = {}): Promise<TaskLifecycleRecord> {
    // After the start's lifecycle pass, which finishes the deletes a crash cut short and reads the same records.
    await this.startupLifecycleDone
    const record = await this.threadDeletes.delete(taskId, options)
    // A deleted thread's panel sessions go with it.
    void this.extensionPanels?.panels.deleteOwnerSessions('thread', taskId).catch(() => undefined)
    return record
  }

  /**
   * How long an incognito chat's delete waits for the turns it stopped to end. A stopped turn may wait up to 20 s for
   * its checkpoint.
   */
  private deleteStopWaitMs = 20_000

  /**
   * What refuses a delete, checked before anything of it moves (`ThreadDeleteDeps.assertIdle`): shutdown, anything that
   * runs in the threads or the threads they own (a turn, a terminal, a question, an agent, a chat, a workflow), and other
   * execution the delete touches (`deleteGuard`): a thread they launched, another thread in their worktree, the
   * profile's own work. A bot's turns on its own threads are not refused: the move's drain ends them.
   */
  private assertDeletable(threadIds: readonly string[]): void {
    this.requests.assertAccepting()
    for (const id of threadIds) {
      // A thread never moved has no lifecycle record yet; the move would make the same one.
      if (!this.threads.lifecycleStore.get(id)) this.threads.getThreadDir(id)
      this.assertLifecycleIdle(id)
    }
  }

  /**
   * Every incognito chat that is not purged (`IncognitoThreadReaper.scanRoots`), read once at start: the listed ones,
   * archived included, and those on their way into or out of the trash, which are not listed and are known by the
   * `meta.json` in their folder (`incognitoRootFolder`).
   */
  private incognitoRoots(): string[] {
    const roots = new Set(this.threads.listAllThreads().filter((thread) => thread.incognito === true && !thread.lineage).map((thread) => thread.id))
    for (const record of this.threads.lifecycleStore.list()) {
      if (record.state === 'active' || record.state === 'purged' || record.parentTaskId || roots.has(record.taskId)) continue
      if (this.incognitoRootFolder(record)) roots.add(record.taskId)
    }
    return [...roots]
  }

  /**
   * Where the incognito chat `rootId` is (`IncognitoThreadReaper.rootState`), read by its id alone. It is `committed` once
   * its delete started (`ThreadDeleter.commit`), and gone once it is in the trash: its data is then deleted in the
   * background (`ThreadDeleter`). One not listed and not committed is in a move someone else started.
   */
  private incognitoRootState(rootId: string): IncognitoRootState {
    const record = this.threads.lifecycleStore.get(rootId)
    if (record?.state === 'purged' || record?.state === 'deleting') return 'gone'
    if (this.threadDeletes.committed(rootId)) return 'committed'
    const listed = this.threads.getThread(rootId)
    if (listed) return listed.incognito === true && !listed.lineage ? 'listed' : 'gone'
    if (!record || !this.incognitoRootFolder(record)) return 'gone'
    return 'returning'
  }

  /**
   * Whether the thread of `record` is an incognito chat, by the `meta.json` in its folder. A move whose folder was renamed
   * but whose record was not written yet still names the folder it left: both ends of the move are looked at.
   */
  private incognitoRootFolder(record: TaskLifecycleRecord): boolean {
    const operation = currentLifecycleOperation(record)
    const moving = operation && !['completed', 'rejected'].includes(operation.phase)
    return [record.location, ...(moving ? [operation.to, operation.from] : [])].some((folder) => threadFolderIncognitoRoot(folder))
  }

  /**
   * Finishes a move into or out of the trash that stopped halfway (`ResourceLifecycleCoordinator.recover`) for the
   * incognito chat `rootId` and every thread of it, owned or below it, so its delete finds each where a delete can take
   * it: listed, or in the trash. One still running elsewhere refuses this delete, which is tried again.
   */
  private async finishIncognitoMoves(rootId: string): Promise<void> {
    const family = new Set(this.incognitoFamily(rootId))
    for (const record of this.threads.lifecycleStore.list()) {
      if (!['draining', 'trash-moving', 'restore-moving'].includes(record.state)) continue
      if (!family.has(record.taskId) && threadFolderRoot(record.location) !== rootId) continue
      await this.lifecycle.recover(record.taskId)
    }
  }

  /**
   * An incognito chat and every thread of it, in any lifecycle state but purged: those it owns (subagents, side chats,
   * workflow agents), however deep, and those whose lineage names it (`Thread.incognito`). Unlike `lifecycleOwnedTasks`,
   * which the trash relies on, a thread halfway through a move is listed, not refused: the delete finishes its move.
   */
  private incognitoFamily(threadId: string): string[] {
    const records = this.threads.lifecycleStore.list().filter((record) => record.state !== 'purged')
    const family = new Set([threadId])
    for (let added = true; added;) {
      added = false
      for (const record of records)
        if (record.parentTaskId && family.has(record.parentTaskId) && !family.has(record.taskId)) {
          family.add(record.taskId)
          added = true
        }
    }
    for (const thread of this.threads.listAllThreads()) if (thread.lineage?.rootThreadId === threadId) family.add(thread.id)
    return [...family]
  }

  /**
   * Whether `threadId` is an incognito chat, or a thread of one, whose delete has begun (it is in the trash, or on its
   * way): a window that shows it late is told it is deleted, and does not hold its purge (rule 2).
   */
  incognitoChatDeleted(threadId: string): boolean {
    try {
      // A listed thread by its chat (a subagent, a side chat, a workflow agent: `incognitoRootOf`); one already in the
      // trash by the folder it was moved to.
      const listed = this.threads.getThread(threadId)
      const record = listed ? undefined : this.threads.lifecycleStore.get(threadId)
      if (!listed && !record) return false
      const rootId = listed ? this.orchestrator.incognitoRootOf(threadId) : (threadFolderRoot(record!.location) ?? threadId)
      if (rootId !== undefined && this.threadDeletes.committed(rootId)) return true
      // One its owner's recorded delete took off the list (a workflow agent: no lineage of its own) goes with that owner.
      const seen = new Set([threadId])
      for (let owner = record?.parentTaskId; owner && !seen.has(owner); owner = this.threads.lifecycleStore.get(owner)?.parentTaskId) {
        if (this.threadDeletes.committed(owner)) return true
        seen.add(owner)
      }
      return false
    } catch {
      return false
    }
  }

  /**
   * Before an incognito chat's delete: every thread of it that has work not finished (a run that runs, waits in the
   * queue or is paused, or a turn) is stopped with its queue. A parent's Stop reaches only its subagents and a delete's
   * Stop only running turns, so a side chat running a goal would otherwise go on, and refuse the delete for good. Waits
   * for the turns to end as a delete's Stop does.
   */
  private async stopIncognitoFamily(threadId: string): Promise<void> {
    const family = this.incognitoFamily(threadId)
    const unfinished = new Set(this.runEngine.store.listNonTerminalRuns().map((run) => run.threadId))
    const stops = (async () => {
      for (const id of family.filter((member) => unfinished.has(member) || this.orchestrator.isTurnActive(member))) {
        await this.orchestrator.stopThread(id, 'deleted', { clearQueue: true, starter: 'local' }).catch((error: unknown) => {
          console.warn('an incognito chat\'s thread could not be stopped', { threadId: id, error: error instanceof Error ? error.message : String(error) })
        })
      }
    })()
    // As a delete's Stop: a Stop that does not answer (a provider, a setup) holds the delete, and every incognito delete
    // queued behind it, for `deleteStopWaitMs` at most. The Stops go on after the wait; the trash refuses what still runs.
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([stops, new Promise((resolve) => { timer = setTimeout(resolve, this.deleteStopWaitMs) })])
    clearTimeout(timer)
    const until = Date.now() + this.deleteStopWaitMs
    while (this.runningForDelete(family).length && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
  }

  /**
   * The threads among these whose turn or run an incognito chat's Stop ends. A bot's turns end in the trash's drain
   * instead (`personalBots.quiesceForTrash`), which ends its activation first.
   */
  private runningForDelete(threadIds: readonly string[]): string[] {
    const bots = new Set(this.personalBots?.botThreadsAmong([...threadIds]) ?? [])
    return threadIds.filter((id) => !bots.has(id) && (this.orchestrator.isTurnActive(id) || this.runEngine.getActiveRun(id) !== null))
  }

  async restoreThread(
    taskId: string,
    operationId?: string,
    expectedGeneration?: number
  ): Promise<TaskLifecycleRecord> {
    const record = await this.lifecycle.restore({
      taskId,
      operationId: this.resolveLifecycleOperationId(taskId, 'restore', operationId),
      expectedGeneration
    })
    if (record.state === 'active') {
      // Owner answers a bot relayed into it and forgotten while it was in the trash leave it now.
      this.personalBots?.forgetRelayedAnswers()
    }
    return record
  }

  /** The profile's wallpaper images (`<profileHome>/wallpapers`); settings name them by id only. */
  wallpapers!: WallpaperStore

  /** The theme from before agents changed it, which `theme_set { restore: true }` puts back. */
  themeRestore!: ThemeRestoreStore

  /** The wallpaper images to keep: the user themes', and those of the themes a restore would put back. */
  private usedWallpaperIds(): Set<string> {
    const kept = Object.values(this.themeRestore?.get()?.themes ?? {}).filter((theme) => theme !== null)
    return usedWallpapers([...this.settings.get().appearance.userThemes, ...kept])
  }

  /** The Automations page's one list (`automations.list`): jobs (bots' schedules among them) and pull request watches. */
  /**
   * A thread's pull request watch for its thread-event automations: on (in `event` mode, unless Notify already serves it)
   * while one of them needs it, and an `event` watch off once none does. A failure to turn it on is shown on the row
   * (the watch is off), never thrown at the edit that caused it.
   */
  /**
   * Deletes a scheduled job: Automations' Delete (`scheduled.delete`) and an agent's `schedule_delete` both come here.
   * The job and the run history on it go, and the scheduler starts no further runs; a run already started, or already
   * waiting in its thread's queue, still runs there. The inbox keeps its runs and their threads. False when there was no such job.
   */
  deleteScheduledJob(id: string): boolean {
    const watched = this.scheduled.getJob(id)?.trigger?.threadEvent?.threadId
    const ok = this.scheduled.deleteJob(id)
    // The pull request's watch stops with the last automation that needed it, unless it is a Notify watch.
    if (ok && watched) this.syncThreadEventWatch(watched)
    return ok
  }

  syncThreadEventWatch(threadId: string): void {
    try {
      // A draft never runs, so it needs no watch until it is turned on.
      const needed = this.scheduled.listJobs().some((job) => !job.draft && job.trigger?.threadEvent?.threadId === threadId)
      if (needed) this.pullRequestWatch.ensureEventWatch(threadId)
      else this.pullRequestWatch.releaseEventWatch(threadId)
    } catch (error) {
      console.warn('a thread-event automation\'s pull request watch did not change', { threadId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Saved keys (#595, the automation part): names in the profile's secret store; values are written, never read back out. */
  automationKeys!: { list(): string[]; set(name: string, value: string): void; has(name: string): boolean }
  /** Secrets agents asked for in threads, over the profile's secret store (#595). */
  secretVault!: SecretVault
  secretShares?: SecretShares
  secretRequests!: SecretRequests
  /** Emits `changed` when a secret is added, used, removed or expires (Settings → Secrets refreshes). */
  readonly secretsChanged = new EventEmitter()
  /** Bug reports: filing, the reports filed from here, and agents' drafts waiting for the person. */
  bugReports!: BugReportService
  private secretSweepTimer: ReturnType<typeof setInterval> | null = null
  /** Threads' monitors, background commands and `keep_working` holds. */
  readonly monitors: ThreadMonitors
  /** The processes behind those and behind bots' background commands. */
  readonly backgroundJobs: BackgroundJobService
  readonly threadWakes: ThreadWakes
  automationDrafts!: AutomationDrafts

  /** The Automations inbox (`automations/automations.db`); absent when it could not be opened. */
  automationRuns: AutomationRuns | undefined

  /** Brings the inbox's bot runs up to date with their activations. */
  syncBotRuns(): void {
    const runs = this.automationRuns
    const store = this.botStore
    if (!runs || !store) return
    for (const open of runs.openBotRuns()) {
      try {
        const row = store.activation(open.activationId)
        if (!row || row.botId !== open.botId || row.trigger.kind !== 'schedule') continue
        runs.syncBotRuns(open.jobId, [{ id: row.id, status: workWaits(row) ? 'running' : row.status, at: row.createdAt,
          ...(row.endedAt ? { endedAt: row.endedAt } : {}), ...(row.endReason ? { endReason: row.endReason } : {}),
          ...(row.threadId ? { threadId: row.threadId } : {}) }])
      } catch {
        // That run follows at the next read, including when its job no longer exists.
      }
    }
  }

  /**
   * `automations.inbox.list`: every run (newest first) with its report, items and usage, the Tuning notes and this month's
   * cost. `sync: false` reads only: another computer's read (`automationInboxForComputer`) changes nothing here, and this
   * computer's own reads and scheduler bring the bots' runs up to date.
   */
  automationInbox(options: { sync?: boolean } = {}): AutomationInbox {
    const runs = this.automationRuns
    if (!runs) throw new Error('The automations inbox is not available in this profile.')
    if (options.sync !== false) this.syncBotRuns()
    const inbox = runs.list()
    // A run's pull request is its thread's link, read now.
    const threads = new Map<string, Thread | undefined>()
    return {
      ...inbox,
      runs: inbox.runs.map((run) => {
        if (!run.threadId) return run
        if (!threads.has(run.threadId)) threads.set(run.threadId, this.threads.getThread(run.threadId))
        const link = threads.get(run.threadId)?.pullRequest
        return link ? { ...run, pr: { number: link.number, url: link.url } } : run
      })
    }
  }

  /**
   * `automations.inbox.answer`: what a run said and made, read from its thread: the loaded session, or else its database
   * without loading it.
   */
  async automationRunAnswer(runId: string): Promise<RunAnswer> {
    const ended = this.automationRuns?.get(runId)
    const threadId = ended?.threadId
    if (!ended || !threadId || !this.threads.getThread(threadId)) return {}
    const loaded = this.orchestrator.hasSession(threadId) ? this.orchestrator.getMessages(threadId) : undefined
    return runAnswer(ended, this.automationRuns!.turnsOf(runId), async (before) => loaded
      ? { messages: loaded }
      : this.threads.readMessagePage(threadId, { ...(before ? { before } : {}), limit: 50, maxBytes: 1024 * 1024 }))
  }

  /** `automations.inbox.counts`: the project dots. */
  automationInboxCounts(): InboxCounts {
    const runs = this.automationRuns
    if (!runs) return { byProject: {}, total: 0 }
    this.syncBotRuns()
    return runs.counts()
  }

  /**
   * The inbox another of the user's computers is given (`automations.inbox.list` over Bridge): only the runs, Tuning
   * notes and usage of automations it may see (`runSharedWithComputers`). The runs stay here; it resolves them here.
   */
  automationInboxForComputer(): AutomationInbox {
    const inbox = this.automationInbox({ sync: false })
    const isPrivate = privateThreadOf(this.threads)
    const jobs = new Map(this.scheduled.listJobs().filter((job) => jobSharedWithComputers(job, isPrivate)).map((job) => [job.id, job]))
    const shared = new Set(jobs.keys())
    const runs = inbox.runs.filter((run) => runSharedWithComputers(run, jobs.get(run.jobId), isPrivate))
    const store = this.automationRuns!
    // Usage counts only the runs it may see; a note only when its run is one too (its text quotes that run's report).
    const byJob = store.monthUsage((run) => runSharedWithComputers(run, jobs.get(run.jobId), isPrivate))
    const tuning = inbox.tuning.filter((note) => noteSharedWithComputers(note, jobs.get(note.jobId), note.runId ? store.get(note.runId) : undefined, isPrivate))
    // An automation made from a private chat keeps that chat here: neither the chat nor what "this" meant in it (`context`)
    // goes to another computer. The rest of its entry does.
    const meta = inbox.meta.filter((entry) => shared.has(entry.jobId)).map((entry) => {
      if (!entry.originThreadId || !isPrivate(entry.originThreadId)) return entry
      const { originThreadId: _private, context: _privateContext, ...rest } = entry
      return rest
    })
    return {
      ...inbox,
      runs,
      tuning,
      meta,
      month: { ...inbox.month, byJob }
    }
  }

  /** The project dots another computer is given: of the runs `automationInboxForComputer` gives it. */
  automationInboxCountsForComputer(): InboxCounts {
    if (!this.automationRuns) return { byProject: {}, total: 0 }
    return inboxCountsOf(this.automationInboxForComputer().runs)
  }

  /** Whether another computer may see and act on this run of the inbox (`runSharedWithComputers`). */
  inboxRunShared(runId: string): boolean {
    const run = this.automationRuns?.get(runId)
    if (!run) return false
    return runSharedWithComputers(run, this.scheduled.getJob(run.jobId), privateThreadOf(this.threads))
  }

  /** Whether another computer may remove this Tuning note: one it is shown (`noteSharedWithComputers`). */
  inboxNoteShared(noteId: string): boolean {
    const runs = this.automationRuns
    const note = runs?.tuning().find((entry) => entry.id === noteId)
    if (!runs || !note) return false
    return noteSharedWithComputers(note, this.scheduled.getJob(note.jobId), note.runId ? runs.get(note.runId) : undefined, privateThreadOf(this.threads))
  }

  /** The inbox a window of this computer is given: this computer's runs, then the other computers' (`mergeRemoteInboxes`). */
  async automationInboxForWindow(signal?: AbortSignal): Promise<AutomationInbox> {
    const local = this.automationInbox()
    const remote = this.remoteAutomations
    if (!remote) return local
    let parts: RemoteInboxPart[] = []
    try {
      parts = await remote.readInbox(signal)
    } catch {
      // The other computers could not be read now: this computer's runs still show.
    }
    return mergeRemoteInboxes(local, parts)
  }

  /** The project dots of a window: this computer's, and the other computers' by their qualified project ids. */
  async automationInboxCountsForWindow(signal?: AbortSignal): Promise<InboxCounts> {
    const local = this.automationInboxCounts()
    const remote = this.remoteAutomations
    if (!remote) return local
    let parts: InboxCounts[] = []
    try {
      parts = await remote.readCounts(signal)
    } catch {
      // Only this computer's dots show.
    }
    return mergeRemoteCounts(local, parts, (remote.computers()?.length ?? 0) > 0)
  }

  automationIndex(): AutomationIndex {
    const bots = this.personalBots
    return buildAutomationIndex({
      jobs: () => this.scheduled.listJobs(),
      thread: (id) => this.threads.getThread(id),
      threads: () => this.threads.listAllThreads(),
      projectName: (id) => this.projects.getProject(id)?.name,
      threadMode: (threadId) => this.orchestrator.threadPermissionMode(threadId),
      savedAgentName: (definitionId) => {
        try {
          return this.platform.agentDefinitions.get(definitionId).settings.identity.name
        } catch {
          return undefined
        }
      },
      ...(bots ? { bot: (botId: string, scheduleId: string) => bots.service.automationFacts(botId, scheduleId) } : {}),
      pendingApproval: (threadId) => {
        const pending = this.questions.listPendingForThread(threadId)[0]
        const question = pending?.questions.length === 1 ? pending.questions[0] : undefined
        const allow = question?.options.find((option) => option.decision === 'allow' && option.scope !== 'always')
        const deny = question?.options.find((option) => option.decision === 'reject')
        return pending && question && allow && deny && pending.approval
          ? { kind: 'thread_approval', threadId, requestId: pending.requestId, questionId: question.id, allow: allow.id, deny: deny.id }
          : undefined
      },
      workflowApproval: (runId) => {
        const open = this.platform.workflowRuns.approvals.listOpen(this.profileId, runId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
        return open ? { kind: 'workflow_approval', runId, approvalId: open.approvalId, nodeId: open.nodeId, instanceKey: open.instanceKey, attempt: open.attempt } : undefined
      },
      watchStatus: (threadId) => this.pullRequestWatch.status(threadId),
      requestUrl: (jobId) => this.scheduledWebhookUrl(jobId),
      deliveries: (jobId) => this.scheduled.listWebhookDeliveries(jobId),
      payloadKept: (jobId, occurrenceId) => this.scheduled.hasWebhookPayload(jobId, occurrenceId),
      keyStored: (name) => this.automationKeys.has(name)
    })
  }

  /**
   * The list another of the user's computers is given (`automations.list` over Bridge): only what it may see (no
   * bot's automation, no agent's ask, nothing of a private thread), with the full records of its job rows so its
   * window can edit them. Asks are answered on this computer, so nothing is answered in place from there.
   */
  automationIndexForComputer(): AutomationIndex {
    const isPrivate = privateThreadOf(this.threads)
    const index = this.automationIndex()
    const jobs = this.scheduled.listJobs().filter((job) => jobSharedWithComputers(job, isPrivate))
    const shared = new Set(jobs.map((job) => job.id))
    const items = index.items
      .filter((item) => (item.kind === 'job' ? shared.has(item.id) : item.kind === 'watch' ? !isPrivate(item.id) : false))
      .map((item) => {
        if (!item.attention?.answer) return item
        const { answer: _answer, ...attention } = item.attention
        return { ...item, attention }
      })
    return { ...index, items, jobs }
  }

  /** The list a window of this computer is given: this computer's automations, then the other computers'. */
  async automationIndexForWindow(signal?: AbortSignal): Promise<AutomationIndex> {
    const local = this.automationIndex()
    const remote = this.remoteAutomations
    if (!remote) return local
    let parts: RemoteAutomationsPart[] = []
    try {
      parts = await remote.read(signal)
    } catch {
      // The other computers could not be read now: this computer's rows still show.
    }
    return mergeRemoteAutomations(local, parts)
  }

  getOwnerLease(): MmsOwnerHandle | null {
    return this.ownerHandle
  }

  getOwnerRecord(): MmsOwnerRecord | null {
    return this.ownerHandle?.owner ?? null
  }

  getHomeDir(): string {
    return this.installationHome
  }

  /** The Mousse thread of each of these agent session ids, where one had it: from the runs, then from the agents' own records. */
  threadsForSessions(sessionIds: string[]): Map<string, string> {
    let found: Map<string, string>
    try {
      found = this.runEngine.store.threadsForSessions(sessionIds)
    } catch {
      found = new Map()
    }
    for (const [sessionId, threadId] of antigravityThreadsForSessions(this.getProfileHomeDir(), sessionIds)) {
      if (!found.has(sessionId)) found.set(sessionId, threadId)
    }
    return found
  }

  getProfileHomeDir(): string {
    return this.homeDir
  }

  private webPicturesKept?: WebPictures
  /** The pictures from the web that replies show, fetched and kept by this service for its bots' chats and threads. */
  get webPictures(): WebPictures {
    this.webPicturesKept ??= new WebPictures({ folder: join(this.homeDir, 'web-pictures') })
    return this.webPicturesKept
  }

  private linkPreviewsKept?: LinkPreviews
  /** The previews of links people send, read and kept by this service for its windows and phones. */
  get linkPreviews(): LinkPreviews {
    this.linkPreviewsKept ??= new LinkPreviews({ folder: join(this.homeDir, 'link-previews') })
    return this.linkPreviewsKept
  }

  getProfileId(): string {
    return this.profileId
  }

  /** Aborts when the profile starts shutting down; a request waiting for a folder's volume ends then. */
  get requestShutdownSignal(): AbortSignal {
    return this.requests.signal
  }

  /**
   * `scope`: the threads the request names, when it names nothing beyond them (`requestWorkScope`); `null` or left out,
   * it may reach anything of the profile. A delete waits only for requests it touches (`deleteGuard`).
   */
  async runOwnedRequest<T>(method: string, work: () => T | Promise<T>, scope: WorkScope | null = null): Promise<T> {
    const label = `rpc:${method}`
    // An idle window's wait holds no profile state and ends when the relay closes, so it must not
    // make storage changes or shutdown wait for it. It is still refused once the profile drains.
    try {
      if (IDLE_WAIT_METHODS.has(method)) {
        this.requests.assertAccepting()
        return await work()
      }
      return await this.requests.run(label, async () => {
        if (!STORAGE_LIFECYCLE_METHODS.has(method)) return work()
        // Let short GUI polls and writes settle without exempting their ownership.
        // Completion RPCs must remain available to the work being drained. The
        // unchanged synchronous idle check and durable task fence below authorize
        // the move; this wait alone never does. Exclude lifecycle calls consistently
        // with that idle check, avoiding a pair of lifecycle calls waiting on itself.
        // Requests of threads the delete does not touch (another thread's send, open
        // for its whole turn) are not waited for (`deleteGuard`), as at that idle check.
        // Every thread the request names is the delete's; one that names none waits for every request.
        const targets = scope?.threadIds ?? []
        const blocks = targets.length ? this.deleteGuard(targets) : () => 'profile' as const
        const include = (active: string, activeScope: WorkScope | null) =>
          !LIFECYCLE_EXEMPT_METHODS.has(active.replace(/^rpc:/, '')) && blocks(activeScope) !== undefined
        try {
          await deleteStep('admission', () => this.requests.waitForIdle(2_000, include))
        } catch (error) {
          if (!(error instanceof Error) || !('code' in error) || error.code !== 'profile_busy')
            throw error
          const remaining = this.requests.entries().flatMap((entry) => {
            const why = include(entry.label, entry.scope) ? blocks(entry.scope) : undefined
            return why ? [{ label: entry.label, why }] : []
          })
          throw new DomainRpcError('profile_busy', requestsBusy('Cannot change task storage', remaining))
        }
        this.requests.assertAccepting()
        return await work()
      }, scope)
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        (error.code === 'profile_draining' || error.code === 'profile_busy')
      ) {
        throw new DomainRpcError(
          error.code,
          error.message,
          'details' in error ? error.details : undefined
        )
      }
      throw error
    }
  }

  getOwnedActivity(): Record<string, number> {
    return {
      ...this.requests.snapshot(),
      ...this.orchestrator.getOwnedActivity(),
      scheduledTicks: this.scheduled.getActiveCount(),
      ptyProcesses: this.ptyManager.getActiveCount(),
      // Headless CLI agents are retired; the key stays for protocol stability.
      headlessProcesses: 0,
      agentRuns: this.platform.getActiveCount(),
      mcpWork: this.mcpManager.getActiveCount(),
      netWork: this.net.getActiveCount()
    }
  }

  /** `net.update.there` on whichever networking reaches the computer. `ask` is called again right before a step is sent. */
  async updateThere(params: UpdateThereParams, ask?: () => void): Promise<unknown> {
    if (this.netEngine.isEngine(params.node as NodeId)) return this.netEngine.updateThere(params, ask)
    ask?.()
    return this.net.request('net.update.there', params as unknown as Record<string, unknown>)
  }

  /** Update everywhere for this profile: made the first time a window reads it, never at startup. */
  updateRollouts(): UpdateRollouts {
    return (this.updateRolloutsInstance ??= new UpdateRollouts({
      store: this.net.updateRolloutStore(),
      peers: async () => (await this.peers.nodes()).nodes,
      sshRecords: async () => ((await this.net.request('net.ssh.list', {})) as { records?: SshRecordView[] }).records ?? [],
      ask: (params) => this.updateThere(params),
      sshUpdate: (id, version) => this.net.sshUpdateTo(id, version),
      hub: remoteUpdatesFor(this.installationHome),
      selfName: () => computerNameIfKnown() || hostname(),
      version: () => mousseVersion(),
      changed: () =>
        this.events.emit({
          channel: 'protocol:event',
          data: { type: 'ui.notify', data: { kind: ROLLOUT_NOTIFY_KIND, profileId: this.profileId } }
        })
    }))
  }

  /** Close admission synchronously, before any teardown await can admit another request. */
  /**
   * Why this profile's run engine is going down, before anything drains (`RunEngine.noteEnding`): the daemon says so
   * first when it knows (a crash, a full disk); any other stop is one someone asked for (`beginShutdown`).
   */
  noteStopCause(cause: DaemonEndCause): void {
    this.noteRunEngineStopCause(cause)
  }

  /** This profile's own part of `noteStopCause`: its run engine's epoch, and nothing else. */
  noteRunEngineStopCause(cause: DaemonEndCause): void {
    // A partially constructed profile has no engine yet.
    const engine = this.runEngine as RunEngine | undefined
    try {
      engine?.noteEnding(cause)
    } catch (error) {
      console.warn('why the profile is stopping could not be noted', error)
    }
  }

  beginShutdown(): void {
    // Unless the daemon already said why (a crash, a full disk), this stop is one someone asked for.
    this.noteRunEngineStopCause('requested')
    // The start's deferred passes stop at their next step; what waits for the lifecycle pass goes on (and is refused).
    this.startupWorkStopped = true
    this.cancelPlaceSweep?.()
    this.cancelConversationSettle?.()
    this.finishStartupLifecycle()
    void this.undoRetention.stop()
    void this.threadExpiry.stop()
    this.threadHide.stop()
    void this.incognitoReaper.stop()
    void this.pullRequestWatch.stop()
    void this.threadPullRequests.stop()
    this.stopProjectFolderWatch?.()
    // The worktree a run is on is still asked about until that run has stopped.
    void this.storageCleanup.stop().finally(() => this.dropWorktreeUseCheck?.())
    void this.storageUsage.stop()
    void this.threadDeletes.stop()
    // Spare worktrees are the installation's, as the worktree list is.
    if (this.getInstallationHost()) void setSpareWorktrees(false)
    this.requests.beginShutdown()
    // Ends open and late window speech waits now, even when Net never started and so never closes
    // the relay.
    this.speechRelay.shutdown()
    this.groupResponders?.stop()
    this.channelHandoffs?.stop()
    this.channelSchedules?.stop()
    this.voiceLearning.stop()
    this.browserHostInstance?.shutdown()
    this.mcpManager.beginShutdown()
    this.updateRolloutsInstance?.stop()
    // The turn sees the profile shutdown before its device connection closes.
    this.orchestrator.beginShutdown()
    this.net.beginShutdown()
    this.platform.beginShutdown()
    this.scheduled.beginShutdown()
    if (this.botSweepTimer) clearInterval(this.botSweepTimer)
    this.botSweepTimer = null
    this.usageInvalidatedUnsubscribe?.()
    this.credentialsChangedUnsubscribe?.()
    usageStore(this).stop()
    if (this.secretSweepTimer) clearInterval(this.secretSweepTimer)
    this.secretSweepTimer = null
    this.secretRequests?.dispose()
    this.bugReports?.dispose()
    this.monitors.close()
    this.threadWakes.close()
    this.remoteBotWakes.stop()
    this.remoteBotWork.stop()
    this.webhooksClosed = true
    if (this.webhookRetryTimer) clearTimeout(this.webhookRetryTimer)
    this.webhookRetryTimer = null
    void this.scheduledWebhookServer.stop().catch(() => undefined)
    this.ptyManager.beginShutdown()
  }

  /** Installation host; only MousseMainService returns a live host. */
  getInstallationHost(): ProfileHost | null {
    return null
  }

  /**
   * Finishes in the background every delete a stop cut short, and puts what an older version left in its trash back in
   * Archived (`ThreadDeleter.finishPending`); run at start.
   */
  finishCutShortDeletes(skip?: ReadonlySet<string>): ReturnType<ThreadDeleter['finishPending']> {
    return this.threadDeletes.finishPending(skip)
  }

  /**
   * The profile's browser sessions (`profileBrowserPartitions`): each of its threads' own and each of its bots', for
   * disk usage to measure and a window to clear, never another profile's.
   */
  browserPartitions(): string[] {
    const botIds = [this.botStore, this.personalBotStore].flatMap((store) => store?.listRegistry().map((bot) => bot.botId) ?? [])
    return profileBrowserPartitions(this.profileId, { threadIds: this.threads.listAllThreads().map((thread) => thread.id), botIds })
  }

  /** Resolves once the background deletes started so far are done (tests and shutdown). */
  deletesSettled(): Promise<void> {
    return this.threadDeletes.settled()
  }

  /** What bots call the owner changed outside a window's request (a bot's chat): every window reads the settings again. */
  private ownerAddressChanged(): void {
    this.events.emit({ channel: 'protocol:event', data: { type: 'settings.changed', data: { settings: this.settings.get() } } })
  }

  /** What a bot's context pack says about the present (bot-context.md §5.1): the owner's name, open asks and schedules. */
  private botSituation(botId: string, activationId?: string): BotSituation {
    const engine = this.personalBots
    const store = this.botStore
    if (!engine || !store) return {}
    // The name the owner gave, or null (unset): never any other name.
    const ownerName = this.ownerAddress.name()
    const openAsks = store.openAsks(botId).filter((ask) => ask.messageId !== null).map((ask) => engine.chat.card(ask).title)
    const schedules = engine.listSchedules(botId).map((schedule) => ({ label: schedule.label, ...(schedule.nextAt ? { nextAt: schedule.nextAt } : {}) }))
    // What its work is doing and what it will say later, so a chat turn answers "how's it going?" without a tool.
    const work = engine.listWork(botId).now
    // A wake reads as the bot's own follow-up, with what it waits for: its time is then when it gives up.
    const reminders = store.waitingReminders(botId).map((reminder) => ({ dueAt: reminder.dueAt, text: reminder.wake ? `your wake-up${reminder.event ? ` ${wakeEventLabel(reminder.event)}` : ''}: ${reminder.text}` : reminder.text }))
    // Work rows whose model can't run (#673): the chat can tell the owner why such work does not start.
    const blocked = engine.situationLines(botId)
    // Questions its work waits on (#1123): the chat can talk about them and pass on an answer the owner gives there.
    const questions = engine.questionLines(botId)
    // And the ones the chat asked that are still open: the owner's other messages leave them so.
    const openQuestions = engine.openQuestionLines(botId)
    // The owner's custom slots: the chat routes work whose job matches one to it (`work_start`'s `slot`).
    const slots = engine.customSlots(botId).map((slot) => ({ name: slot.name, ...(slot.description ? { description: slot.description } : {}) }))
    // Offered messages (issue #2490): what became of the bot's recent offers, and whether this turn's message came with
    // the chat allowed.
    const offered = engine.offerSituation(botId, activationId)
    return {
      ownerName, ...(openAsks.length ? { openAsks } : {}), ...(schedules.length ? { schedules } : {}),
      work, ...(reminders.length ? { reminders } : {}), ...(blocked.length ? { blocked } : {}), ...(questions.length ? { questions } : {}), ...(openQuestions ? { openQuestions } : {}),
      ...(slots.length ? { slots } : {}),
      ...(offered.allowed ? { offerAllowed: true as const } : {}), ...(offered.offers.length ? { offers: offered.offers } : {})
    }
  }

  /** A provider family in plain words for a bot's usage-limit pause ("your Claude usage limit"); never a model. */
  private botProviderLabel(instanceId: string): string {
    const driver = this.providerInstances.get(instanceId)?.driver
    if (driver === 'claude') return 'Claude'
    if (driver === 'codex') return 'ChatGPT'
    const provider = driver === 'pi' ? instanceId.split(':')[1] : undefined
    return provider ? this.providerAuth.getProviderDisplayName(provider) : ''
  }

  /**
   * Archives a thread a person started, or a subagent thread whose parent chain is gone (it is then listed on its
   * own). A subagent thread under its parent, or a thread another owns (a bot's), is left as it is.
   */
  private archiveIfStartedByPerson(taskId: string): void {
    const thread = this.threads.getThread(taskId)
    const root = thread?.lineage?.rootThreadId
    if (!thread || thread.archivedAt || (root && root !== taskId && this.threads.getThread(root)) || this.threads.lifecycleStore.get(taskId)?.parentTaskId) return
    this.threads.setThreadArchived(taskId, true)
  }

  async initialize(): Promise<void> {
    // The chosen worktree folders that are connected, with what Mousse made in them, before anything recovers or runs Git there.
    await startupPhase('init.worktreeFolders', () => refreshWorktreeFolders())
    if (this.deferStartupWork) {
      // The daemon finishes the lifecycle pass after it is ready (`startAfterReadyWork`); deletes wait for it until then.
      this.startupLifecycleDone = new Promise<void>((resolve) => { this.finishStartupLifecycle = resolve })
    } else {
      await this.recoverLifecycleAtStart()
      startupPhase('init.agentEpisodes', () => { for (const thread of this.threads.listAllThreads()) this.interruptOrphanedEpisodes(thread.id) })
      startupPhase('init.subagentLineage', () => this.repairSubagentLineage())
    }
    // The worktree manager opens its repository when an operation first needs it (`WorktreeManager.getRepository`);
    // project-bound operations call RepositoryContext.open() themselves and fail clearly if their project is invalid.
    this.config.startWatching(() => {
      /* external edits reload sections; stores read on demand */
    })
  }

  /**
   * What a crash or a stop left of the trash: interrupted trash and restore moves finish, the old trash comes back
   * archived, and every delete a stop cut short is finished in the background (`ThreadDeleter.finishPending`).
   */
  private async recoverLifecycleAtStart(): Promise<void> {
    await startupPhase('init.lifecycleRecovery', () => this.lifecycle.recoverAll())
    // After the trash operations a crash left are finished.
    try {
      const { finishing, returned: back } = await startupPhase('init.finishCutShortDeletes', () => this.finishCutShortDeletes())
      if (finishing.length) console.warn('deletes a stop cut short are finished now', { threads: finishing.length })
      if (back.length) console.warn('threads an older version left in its trash are back in Archived', { threads: back.length })
    } catch (error) {
      console.warn('threads in the trash could not be finished or moved to Archived', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Stamps the worktrees a thread works in as its own as used now, in the background. */
  private noteThreadWorktreeUsed(threadId: string): void {
    void this.worktreeList.touchThread(this.profileId, threadId).catch((error: unknown) => {
      console.warn('[worktrees] a worktree could not be stamped as used', { threadId, error: error instanceof Error ? error.message : String(error) })
    })
  }

  /** Settings → Storage → Spare worktrees, one choice for the whole computer. */
  get spareWorktreesOn(): boolean {
    return this.config.getMmsSection().spareWorktrees !== false
  }

  /** The worktree list's start-up check (`WorktreeList.checkAtStart`), once for the installation; what it found is logged. */
  private async checkWorktreeList(stopping: () => boolean): Promise<void> {
    // Also deletes what building or taking a spare worktree left when Mousse was stopped in the middle.
    if (this.getInstallationHost() && !stopping()) {
      const cleared = await turnSpares(this.installationHome, this.spareWorktreesOn)
      if (cleared) logInfo('startup', `spare worktrees: ${cleared} interrupted folders deleted`)
      if (stopping()) return
    }
    try {
      const report = await this.worktreeList.checkAtStart({ stopping })
      logInfo('startup', `worktree list: ${report.records} records, ${report.adopted} added, ${report.live} live, ${report.trimmed} trimmed, ${report.saved} saved, ${report.lost} lost, ${report.unchanged} left as they were, in ${report.ms} ms`)
    } catch (error) {
      console.warn('[worktrees] the worktree list could not be compared with the disk', { error: error instanceof Error ? error.message : String(error) })
    }
    if (stopping()) return
    // Deletes a stop cut short are finished against their saves, for this profile's worktrees, each under its thread's lease.
    try {
      const outcomes = await finishSweepsAsync(this.worktreeList, (record) => record.owner.profileId === this.profileId, async (record) => {
        // Only a thread that is there has a lease to take; a deleted one or a dispatch job runs nothing.
        const task = record.owner.kind === 'dispatch' || record.owner.kind === 'deleted-thread' ? undefined : this.threads.lifecycleStore.get(record.owner.threadId)
        if (task?.state !== 'active') return () => undefined
        const lease = tryAcquireExecutionLease(task.location, { source: STORAGE_CLEANUP_LEASE_SOURCE })
        return lease ? () => releaseExecutionLeaseHandle(lease) : undefined
      })
      const left = outcomes.filter(({ outcome }) => !('saved' in outcome) && !('restored' in outcome))
      if (left.length) console.warn('[worktrees] some worktree deletes cut short could not be finished yet; they are tried again later', { reasons: left.map(({ outcome }) => 'kept' in outcome ? outcome.kept : 'cannot' in outcome ? outcome.cannot : '') })
    } catch (error) {
      console.warn('[worktrees] worktree deletes cut short could not be finished', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * Why this profile uses a worktree on the installation's list now: its own thread's (or subagent's, or the workflow's
   * thread's) turns, queue, questions, terminals and commands, or another thread or terminal working in it, or a project
   * folder inside it. Every live profile answers for the list (`WorktreeList.inUse`).
   */
  private worktreeInUse(record: WorktreeRecord): string | undefined {
    const own = record.owner.kind !== 'dispatch' && record.owner.profileId === this.profileId ? record.owner.threadId : undefined
    return (own && this.threads.getThread(own) ? this.threadPendingWork(own) : undefined) ?? this.otherWorkIn(record.path, own)
  }

  /** Named agents' episodes a restart cut short end as interrupted (`AgentEpisodeStore.interruptOrphans`). */
  private interruptOrphanedEpisodes(threadId: string): void {
    const episodes = new AgentEpisodeStore(this.threads.getThreadDir(threadId))
    if (existsSync(episodes.path)) episodes.interruptOrphans()
  }

  /**
   * Called once the daemon is ready (`MousseMainService.afterReady`), and by a profile that starts after that: the
   * start's slow passes run now, in the background, each logged with how long it took. A request that needs one waits
   * only for it: a delete or a cleanup run for the lifecycle pass (`untilStartupLifecycleDone`), a search for the
   * index's first sweep, and a thread's first use for its own part of the runtime pass (`ThreadRuntimeManager`).
   */
  startAfterReadyWork(): void {
    if (!this.deferStartupWork || !this.started || this.deferredStartupWork || this.startupWorkStopped) return
    const work = this.runDeferredStartupWork()
    this.deferredStartupWork = work
    void work.catch(() => undefined)
  }

  /** Settles once the start's lifecycle pass is done (at once for an owner that does it during its start). */
  untilStartupLifecycleDone(): Promise<void> {
    return this.startupLifecycleDone
  }

  private async runDeferredStartupWork(): Promise<void> {
    const stopping = (): boolean => this.startupWorkStopped
    const log = (line: string): void => logInfo('startup', this.getInstallationHost() ? line : `profile ${this.profileId.slice(0, 8)}: ${line}`)
    try {
      await startupBackgroundTimed('lifecycle', async () => {
        // Every lifecycle record is read and checked once, a few at a time, so the passes below do not hold up requests.
        const store = this.threads.lifecycleStore
        const tasks = join(store.root, 'tasks')
        const ids = existsSync(tasks) ? readdirSync(tasks).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)) : []
        await forEachYielding(ids, (id) => { try { store.get(id) } catch { /* Reported by the pass that needs it. */ } }, stopping)
        if (!stopping()) await this.recoverLifecycleAtStart()
      }, log)
      // Before deletes go ahead: their inventory reads the agents' episodes, and the subagents they include are found by lineage.
      if (!stopping()) await startupBackgroundTimed('agentEpisodes', () => forEachYielding(this.threads.listAllThreads(), (thread) => {
        try { this.interruptOrphanedEpisodes(thread.id) } catch (error) {
          console.warn('agent episodes a restart cut short could not be ended', { threadId: thread.id, error: error instanceof Error ? error.message : String(error) })
        }
      }, stopping), log)
      if (!stopping()) await startupBackgroundTimed('forkCheckpoints', () => this.orchestrator.recoverForkCreations(stopping), log)
      if (!stopping()) await startupBackgroundTimed('subagentLineage', async () => this.repairSubagentLineage(), log)
    } finally {
      this.finishStartupLifecycle()
    }
    if (stopping()) return
    // Headless-safe: reclaim abandoned claims and drain pending normal work without the GUI, a few threads at a time,
    // alongside the passes below.
    void startupBackgroundTimed('queueRecovery', () => this.orchestrator.recoverStartupQueues(), log)
    // The storage service is the only scheduler; it runs the trash sweep inside its own run.
    this.storageCleanup.start()
    // The worktree list is compared with the disk once per start, for the whole installation, while requests are answered.
    void startupBackgroundTimed('worktreeList', () => this.checkWorktreeList(stopping), log)
    // What ended single requests left (thread titles and the like, `oneShot/places.ts`), a minute after ready.
    // Antigravity's own leftovers (its settings folder and session files) are typed by its rules.
    this.cancelPlaceSweep = schedulePlaceSweep(this.homeDir, {
      stopped: stopping,
      rules: ANTIGRAVITY_LEFTOVER_RULES
    })
    // The write-ahead logs an ended `agy` left beside its saved conversations go back into them, two minutes after ready.
    if (!stopping()) this.cancelConversationSettle = scheduleConversationSettle(this.homeDir)
    await startupBackgroundTimed('threadRuntimes', () => this.threadRuntimes.settleRestartedThreads(stopping), log)
  }

  /**
   * Boot repair for subagent threads (thread metadata against the run store's lineage rows): a child
   * whose creation died before its rows committed is discarded while empty. A failure here never
   * blocks start.
   */
  private repairSubagentLineage(): void {
    try {
      const rows = this.runEngine.delegations.listLineage('subagent')
      // A side chat is a child too; the run store keeps it as a fork.
      const known = new Set([...rows, ...this.runEngine.delegations.listLineage('fork')].map((row) => row.threadId))
      this.threads.discardOrphanedSubagents((threadId) => known.has(threadId))
    } catch (error) {
      console.warn('subagent lineage repair failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  private wireServiceEvents(): void {
    // A bot's schedules are its About's too: an edit from the Automations page (or a moved next run) tells its bot.
    let botSchedulesSeen = new Map<string, string>()
    this.scheduled.on('updated', (jobs) => {
      this.events.emit({ channel: 'scheduled:updated', data: jobs })
      const seen = new Map<string, string>()
      for (const job of jobs as ScheduledJob[]) {
        if (!job.bot) continue
        seen.set(job.bot.botId, `${seen.get(job.bot.botId) ?? ''}|${job.id}:${job.name}:${job.prompt}:${JSON.stringify(job.schedule)}:${job.enabled}:${job.state === 'paused'}:${job.nextRunAt}:${job.tellMe ?? ''}`)
      }
      for (const botId of new Set([...seen.keys(), ...botSchedulesSeen.keys()])) {
        if (seen.get(botId) !== botSchedulesSeen.get(botId)) this.personalBots?.schedulesEdited(botId)
      }
      botSchedulesSeen = seen
      // The jobs a thread's agent made show with that thread's background work, kept current as they change.
      this.orchestrator.setScheduledJobList(jobs as ScheduledJob[])
      // A change to the jobs (a rotated or removed secret, a deleted job) applies to the listener at once.
      this.webhookSecretCache.invalidate()
      this.reconcileScheduledWebhookListener(jobs as ScheduledJob[])
    })
    this.scheduled.on('status', (status) => {
      this.events.emit({ channel: 'scheduled:status', data: status })
    })
    try {
      this.orchestrator.setScheduledJobList(this.scheduled.listJobs())
    } catch (error) {
      // The jobs are listed with the next change instead.
      console.warn('scheduled jobs could not be read for the threads that made them', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** True when at least one job has a webhook (the listener has a reason to run). */
  private hasScheduledWebhooks(jobs: ScheduledJob[] = this.scheduled.listJobs()): boolean {
    return jobs.some((job) => job.trigger?.webhook !== undefined)
  }

  /** Brings the job webhook listener up when the profile has it enabled; a taken port is reported and retried, not fatal. */
  private async listenScheduledWebhooksIfEnabled(): Promise<void> {
    const section = this.config.getScheduledSection().webhooks
    if (!section?.enabled || this.webhooksClosed) return
    if (!this.hasScheduledWebhooks()) {
      this.config.updateScheduledSection({ webhooks: { enabled: false, port: scheduledWebhookPort(section.port) } })
      return
    }
    await this.listenScheduledWebhooks(scheduledWebhookPort(section.port))
  }

  /** Binds the listener; returns the reason when it could not. A failed bind is tried again every half minute. */
  private async listenScheduledWebhooks(port: number): Promise<string | undefined> {
    if (this.webhooksClosed) return 'The profile is shutting down.'
    // A forward set up for a net transport (Tailscale Serve) would reach whatever listens on its port.
    if (this.net.localPorts().includes(port)) {
      const message = `Webhook listener not started: port ${port} is used by this profile's net service. Choose another port.`
      this.scheduled.setWebhookListenerError(message)
      return message
    }
    try {
      await this.scheduledWebhookServer.start(port)
      this.scheduled.setWebhookListenerError(null)
      return undefined
    } catch (error) {
      const message = `Webhook listener could not start on 127.0.0.1:${port}: ${error instanceof Error ? error.message : String(error)}`
      this.scheduled.setWebhookListenerError(message)
      this.scheduleWebhookRetry()
      return message
    }
  }

  private scheduleWebhookRetry(): void {
    if (this.webhookRetryTimer || this.webhooksClosed) return
    this.webhookRetryTimer = setTimeout(() => {
      this.webhookRetryTimer = null
      void this.listenScheduledWebhooksIfEnabled().catch(() => undefined)
    }, 30_000)
    this.webhookRetryTimer.unref?.()
  }

  /** The listener runs only while some job has a webhook: removing the last one stops it and turns it off. */
  private reconcileScheduledWebhookListener(jobs: ScheduledJob[]): void {
    const section = this.config.getScheduledSection().webhooks
    if (!section?.enabled || this.hasScheduledWebhooks(jobs)) return
    if (this.webhookRetryTimer) clearTimeout(this.webhookRetryTimer)
    this.webhookRetryTimer = null
    this.scheduled.setWebhookListenerError(null)
    this.config.updateScheduledSection({ webhooks: { enabled: false, port: scheduledWebhookPort(section.port) } })
    void this.scheduledWebhookServer.stop().catch(() => undefined)
  }

  /** The URL a sender posts to for a job (the configured port; the listener may not be up). */
  scheduledWebhookUrl(jobId: string): string {
    const port = scheduledWebhookPort(this.config.getScheduledSection().webhooks?.port)
    return `http://127.0.0.1:${port}/hooks/${jobId}`
  }

  /**
   * Gives a job a webhook, turns the listener on (and moves it when a different port is asked for) and returns the
   * secret, shown only here. For a job that already has a webhook, a port moves the listener and no secret is
   * issued. A listener that cannot bind is reported with the result; the job keeps its webhook.
   */
  async enableScheduledWebhook(
    jobId: string,
    options: { port?: number } = {}
  ): Promise<{ job: ScheduledJob; secret?: string; url: string; listening: boolean; error?: string; warning?: string }> {
    const existing = this.scheduled.getJob(jobId)
    let job: ScheduledJob
    let secret: string | undefined
    if (existing?.trigger?.webhook) {
      if (options.port === undefined) {
        throw new ScheduledWebhookError('This job already has a webhook. Rotate its secret to get a new one, or give a port to move the listener.')
      }
      job = existing
    } else {
      ;({ job, secret } = this.scheduled.enableWebhook(jobId))
    }
    const current = this.config.getScheduledSection().webhooks
    const port = scheduledWebhookPort(options.port ?? current?.port)
    if (!current?.enabled || current.port !== port) this.config.updateScheduledSection({ webhooks: { enabled: true, port } })
    this.webhooksClosed = false
    let error = await this.listenScheduledWebhooks(port)
    if (error && current?.enabled && current.port !== port) {
      // The new port is not available: go back to the one that was working.
      this.config.updateScheduledSection({ webhooks: { enabled: true, port: current.port } })
      await this.listenScheduledWebhooks(current.port)
      error = `${error} The listener stays on port ${current.port}.`
    }
    const warning = this.scheduled.isRunning()
      ? undefined
      : 'The scheduler is off, so requests are refused (503) until it is turned on (scheduled.enabled).'
    return { job, ...(secret ? { secret } : {}), url: this.scheduledWebhookUrl(jobId), listening: error === undefined, ...(error ? { error } : {}), ...(warning ? { warning } : {}) }
  }

  /**
   * Extensions of this profile under `<profile>/extensions/`: the installer fences and verifies packages, the bridge
   * projects active ones into skills and MCP servers (launched only through the restricted extension transport).
   */
  private createExtensions(homeDir: string): ExtensionDomainServices & {
    bridge: ExtensionIntegrationBridge
    search: ExtensionSearchService
    keyPool: ExtensionKeyPool
    searchAvailability: SearchAvailabilityStore
    searchFailover: SearchFailoverRouter
    searchMigration: SearchKeyMigration
    ready: Promise<unknown>
  } {
    const store = new ExtensionStateStore(join(homeDir, 'extensions'))
    const secrets = new ExtensionSecrets(homeDir)
    const keyPool = new ExtensionKeyPool({ secrets })
    const searchAvailability = new SearchAvailabilityStore({ root: store.root })
    let searchFailover: SearchFailoverRouter | undefined
    let searchMigration: SearchKeyMigration | undefined
    // What another computer's page compares to know it should read again (`extensions.changes`).
    const run = randomUUID()
    const changes = { all: 0, catalog: 0 }
    const emitChanged = (data: ExtensionsChangedEventData): void => {
      changes.all += 1
      if (data.reason === 'catalog' || data.reason === 'registries') changes.catalog += 1
      this.events.emit({ channel: 'protocol:event', data: { type: 'extensions.changed', data } })
    }
    let installer: ExtensionInstallerService | undefined
    const bridge = new ExtensionIntegrationBridge({
      store,
      isGenerationActive: (extensionId, generation) => installer?.isGenerationActive(extensionId, generation) ?? false,
      generationLifetime: (extensionId, generation) => installer?.generationLifetime(extensionId, generation),
      resolveProjectId: (projectPath) => this.projects?.listProjects().find((project) => project.path === projectPath)?.id,
      readSecret: (name) => secrets.read(name),
      invalidateSkills: () => this.skillsRegistry.invalidateDiscoveryCache(),
      closeMcpConnections: (extensionIds) => this.mcpManager.closeExtensionConnections(extensionIds),
      emitChanged
    })
    const catalog = new ExtensionCatalogService({
      store,
      mousseVersion: mousseVersion(),
      // A fresh catalog may revoke what is installed: fence and disable it before anyone sees the new listing.
      onSynced: async () => {
        await installer?.applyRevocations().catch(() => undefined)
        emitChanged({ extensionIds: [], reason: 'catalog' })
      }
    })
    const accounts = new ExtensionAccounts({
      secrets,
      getRecord: (extensionId) => store.getInstalled(extensionId),
      isActive: (record) => installer?.isGenerationActive(record.extensionId, record.generation) === true,
      forgetChoice: (extensionId, email) => store.updateAccess(extensionId, (access) => withoutAccount(access, email)),
      askExtension: (extensionId, serverId, params, signal) => this.mcpManager.requestExtension(`ext:${extensionId}:${serverId}`, EXTENSION_ACCOUNT_CHECK_METHOD, params, signal),
      // Running servers keep the old value until they restart: close them so the next call starts with the new one.
      changed: (extensionId) => bridge.reconcile('settings', [extensionId]),
      statusChanged: (extensionId) => emitChanged({ extensionIds: [extensionId], reason: 'settings' })
    })
    installer = new ExtensionInstallerService({
      store,
      catalog,
      mousseVersion: mousseVersion(),
      // The bridge closes the extension's servers; the panels revoke every lease and tear the guests down.
      // Leases and media end first (synchronously, before anything waits), then the servers are awaited to exit: no read
      // admitted before the fence can hand bytes over while the MCP processes stop.
      teardown: async (extensionId, reason, generation) => {
        accounts.cancelConnect(extensionId)
        await this.extensionPanels?.panels.teardownExtension(extensionId, generation, reason)
        await bridge.teardown(extensionId)
      },
      reconcile: (reason, extensionIds) => bridge.reconcile(reason, extensionIds),
      deleteSecrets: (extensionId) => accounts.forget(extensionId),
      // Uninstall with its data: panel session files go too, so a reinstall never reopens an old session.
      deleteSessions: (extensionId) => this.extensionPanels?.panels.deleteExtensionSessions(extensionId) ?? Promise.resolve(),
      forgetInBots: (extensionId) => this.personalBots?.forgetExtension(extensionId),
      forgetSearchState: (extensionId) => searchAvailability.forgetExtension(extensionId),
      onUninstalled: (extensionId) => searchFailover?.onExtensionUninstalled(extensionId) ?? Promise.resolve()
    })
    this.skillsRegistry.setExtensionSkillProvider(bridge)
    this.mcpRegistry.setExtensionServerProvider(bridge)
    this.mcpManager.setExtensionLaunchResolver(bridge)
    this.mcpManager.setExtensionFailureHandler(async ({ extensionId, generation, code, message }) => {
      await installer?.markFailed(extensionId, generation, { code, message })
    })
    // Loading what is already installed changes nothing a client shows: refresh discovery quietly, no event.
    const ready = installer.startup().then(
      async () => {
        await searchMigration?.resumePending().catch((error: unknown) =>
          console.warn('search key migration resume failed', error instanceof Error ? error.message : String(error))
        )
        await bridge.refreshConnections()
        this.skillsRegistry.invalidateDiscoveryCache()
        this.mcpManager.invalidateDiscoveryCache()
      },
      (error: unknown) => console.warn('extensions could not be loaded', error instanceof Error ? error.message : String(error))
    )
    this.extensionPanels = this.createExtensionPanels(homeDir, store, bridge, installer)
    const search = new ExtensionSearchService({
      bridge,
      mcp: this.mcpManager,
      resolveThreadProject: (threadId) => {
        const thread = this.threads?.getThread(threadId)
        if (!thread) return { found: false }
        return {
          found: true,
          projectId: thread.projectId ?? null,
          ...(thread.projectId
            ? { projectPath: this.projects?.listProjects().find((project) => project.id === thread.projectId)?.path }
            : {})
        }
      },
      lineageBotOf: (threadId) => this.orchestrator?.lineageBotOf(threadId)
    })
    searchFailover = new SearchFailoverRouter({
      root: store.root,
      store,
      keyPool,
      availability: searchAvailability,
      searchService: search
    })
    searchMigration = new SearchKeyMigration({
      root: store.root,
      store,
      keyPool,
      router: searchFailover,
      legacy: {
        has: (service) => this.providerAuth.has(`web-tool:${service}`),
        readKey: async (service) => {
          const raw = await this.providerAuth.credentials.read(`web-tool:${service}`)
          if (!raw || typeof raw !== 'object') return undefined
          const rec = raw as Record<string, unknown>
          for (const field of ['key', 'apiKey', 'api_key']) {
            if (typeof rec[field] === 'string' && rec[field].trim()) return rec[field].trim()
          }
          return undefined
        },
        retire: (service) => this.providerAuth.logout(`web-tool:${service}`)
      }
    })
    const stopChecking = catalog.keepFresh()
    this.platform.onDispose(() => {
      stopChecking()
      accounts.dispose()
      this.orchestrator?.setExtensionSearchRoute(undefined)
      this.skillsRegistry.setExtensionSkillProvider(undefined)
      this.mcpRegistry.setExtensionServerProvider(undefined)
      this.mcpManager.setExtensionLaunchResolver(undefined)
      this.mcpManager.setExtensionFailureHandler(undefined)
      this.mcpManager.setExtensionPanelEventHandler(undefined)
      this.mcpManager.setExtensionSessionResolver(undefined)
      this.mcpManager.setExtensionCallerResolver(undefined)
      void this.extensionPanels.panels.dispose().catch(() => undefined)
    })
    const services: ExtensionDomainServices & {
      bridge: ExtensionIntegrationBridge
      search: ExtensionSearchService
      keyPool: ExtensionKeyPool
      searchAvailability: SearchAvailabilityStore
      searchFailover: SearchFailoverRouter
      searchMigration: SearchKeyMigration
      ready: Promise<unknown>
    } = {
      store,
      catalog,
      installer,
      secrets,
      accounts,
      bridge,
      search,
      keyPool,
      searchAvailability,
      searchFailover,
      searchMigration,
      ready,
      revisions: () => ({ revision: `${run}:${changes.all}`, catalog: `${run}:${changes.catalog}` }),
      changed: (reason, extensionIds) => bridge.reconcile(reason, extensionIds),
      accountsChanged: async (extensionId, botId) => { await this.extensionPanels?.panels.dropAccountSessions(extensionId, botId === undefined ? 'thread' : 'bot', botId) },
      botConnections: async (extensionId) => this.personalBots?.extensionConnections(extensionId) ?? [],
      setBotConnection: async (botId, extensionId, connected) => {
        if (!this.personalBots) throw new Error('Personal bots are not enabled in this profile.')
        // A disconnect ends the bot's panels through `BotEngine.onExtensionDisconnected`; awaited here as well, so the
        // reply comes once its windows were told.
        this.personalBots.setExtensionConnection(botId, extensionId, connected)
        if (!connected) await this.extensionPanels?.panels.revokeOwnerExtension({ ownerKind: 'bot', ownerId: botId }, extensionId)
      }
    }
    return services
  }

  /**
   * Who a thread's panels belong to, and whose accounts of an extension it uses: the bot of this computer behind it (whose
   * own thread it is, or that started it or a thread above it, `OrchestratorService.lineageBotOf`), else the thread itself.
   * A subagent below a bot-launched thread is that bot's, never a thread with the thread defaults.
   */
  extensionPanelOwnerOf(threadId: string): ExtensionPanelOwner | undefined {
    const thread = this.threads?.getThread(threadId)
    if (!thread) return undefined
    const botId = this.orchestrator?.lineageBotOf(thread.id)
    return botId ? { ownerKind: 'bot', ownerId: botId } : { ownerKind: 'thread', ownerId: thread.id }
  }

  /** `isEnabledForNow` for a panel owner: a bot by its connection, a thread by its policy, project and mute. */
  private extensionOwnerEligibleNow(bridge: ExtensionIntegrationBridge, extensionId: string, owner: ExtensionPanelOwner): boolean {
    if (owner.ownerKind === 'bot') return bridge.isEnabledForNow(extensionId, { botId: owner.ownerId })
    const thread = this.threads?.getThread(owner.ownerId)
    if (!thread) return false
    // A thread a bot is behind is never a Thread owner: refused, its panels belong to the bot.
    if (this.orchestrator?.lineageBotOf(thread.id)) return false
    return bridge.isEnabledForNow(extensionId, { threadId: thread.id, ...(thread.projectId ? { projectId: thread.projectId } : {}) })
  }

  /**
   * Panel sessions under `<profile>/extensions/sessions/`, the media leases of their views, and the MCP wiring: live
   * events an extension server pushes, and the caller's session on every call to one (`_meta["mousse/session"]`).
   */
  private createExtensionPanels(
    homeDir: string,
    store: ExtensionStateStore,
    bridge: ExtensionIntegrationBridge,
    installer: ExtensionInstallerService
  ): ExtensionPanelDomainServices {
    // Every media read re-reads the extension's active generation and the owner's connection (R9): a disable or a
    // disconnect fails a read already admitted, before it hands a byte over.
    const media = new ExtensionMediaLeaseStore({
      fence: (lease) =>
        lease.generation !== undefined &&
        installer.isGenerationActive(lease.extensionId, lease.generation) &&
        (!lease.ownerKind || !lease.ownerId || this.extensionOwnerEligibleNow(bridge, lease.extensionId, { ownerKind: lease.ownerKind, ownerId: lease.ownerId }))
    })
    const panels = new ExtensionPanelSessionService({
      profileId: this.profileId,
      sessionsDir: join(homeDir, 'extensions', 'sessions'),
      media,
      getRecord: (extensionId) => (store.isLoaded() ? store.getInstalled(extensionId) : undefined),
      isGenerationActive: (extensionId, generation) => installer.isGenerationActive(extensionId, generation),
      blobDir: (sha256) => store.blobDir(sha256),
      isOwnerEligible: async (extensionId, owner) => {
        if (owner.ownerKind === 'bot') return bridge.isEnabledFor(extensionId, { botId: owner.ownerId })
        const thread = this.threads?.getThread(owner.ownerId)
        if (!thread || this.orchestrator?.lineageBotOf(thread.id)) return false
        return bridge.isEnabledFor(extensionId, { threadId: thread.id, ...(thread.projectId ? { projectId: thread.projectId } : {}) })
      },
      isOwnerEligibleNow: (extensionId, owner) => this.extensionOwnerEligibleNow(bridge, extensionId, owner),
      workspaceRootOf: (owner) =>
        owner.ownerKind === 'bot' ? botFilesFolder(homeDir, owner.ownerId) : (resolveThreadProjectPath(this.projects, this.threads, owner.ownerId) ?? undefined),
      describeTool: async (extensionId, serverId, toolName) => {
        const tools = await this.mcpManager.listTools(`ext:${extensionId}:${serverId}`).catch(() => [])
        const tool = tools.find((candidate) => candidate.toolName === toolName)
        return tool ? { providerName: tool.providerName, readOnly: tool.readOnlyHint === true } : undefined
      },
      accountsKeyOf: (extensionId, owner) => accountSetKey(bridge.accountsOf(extensionId, owner)),
      callTool: (tool, args, session, owner, dispatch) => this.callExtensionPanelTool(tool, args, session, owner, dispatch)
    })
    this.mcpManager.setExtensionPanelEventHandler((extensionId, params, accounts) => {
      void panels.pushPanelEvent(extensionId, params, accounts).catch(() => undefined)
    })
    const callerOf = (actor: IntegrationActor): ExtensionPanelOwner | undefined => {
      const threadId = actor.runId ? this.runEngine?.store.getRun(actor.runId)?.threadId : undefined
      return threadId ? this.extensionPanelOwnerOf(threadId) : undefined
    }
    this.mcpManager.setExtensionCallerResolver(callerOf)
    this.mcpManager.setExtensionSessionResolver(({ extensionId, actor }) => {
      const owner = callerOf(actor)
      return owner ? panels.agentSessionMeta(extensionId, owner) : undefined
    })
    return { panels, media }
  }

  /**
   * A panel's `invokeTool`, under its owner's own rules (R3), pinned to the lease's generation, server and tool:
   * - a bot: the extension still connected to it, and the tool neither blocked for it nor one it must ask its owner
   *   about first (`BotEngine.extensionToolLevel`): a click in the panel never stands in for the owner's approval;
   * - a thread: a tool that changes anything only where the thread's own mode runs tools unasked (Full access); in
   *   any other mode it is refused (`approval_required`) rather than run past the thread's approval.
   * The extension's generation, the lease and the owner's connection are read again right before the call is sent.
   */
  private async callExtensionPanelTool(
    tool: ExtensionPanelToolInfo,
    args: Record<string, unknown>,
    session: ExtensionMcpSessionMeta,
    owner: ExtensionPanelOwner,
    dispatch: ExtensionPanelDispatch
  ): Promise<MousseExtensionToolResult> {
    if (owner.ownerKind === 'bot') {
      const level = this.personalBots?.extensionToolLevel(owner.ownerId, dispatch.extensionId, dispatch.serverId, dispatch.toolName) ?? 'forbidden'
      if (level === 'forbidden') throw new ExtensionPanelError('forbidden', `This bot may not use ${dispatch.toolName} now.`)
      if (level === 'asks_first') throw new ExtensionPanelError('approval_required', `${dispatch.toolName} asks the bot's owner first, so the panel can't run it.`)
    } else if (!tool.readOnly) {
      const mode = this.orchestrator?.threadPermissionMode(owner.ownerId)
      if (!mode || !permissionModeAllows(mode, 'tool')) {
        throw new ExtensionPanelError('approval_required', `${dispatch.toolName} changes things, and this thread asks before tools run. Run it from the chat instead.`)
      }
    }
    const installationId = `ext:${dispatch.extensionId}:${dispatch.serverId}`
    const descriptor = (await this.mcpManager.listTools(installationId).catch(() => [])).find((candidate) => candidate.providerName === tool.providerName)
    if (!descriptor?.configRevision || descriptor.toolName !== dispatch.toolName) throw new ExtensionPanelError('unknown_tool', `No tool ${dispatch.toolName} on ${dispatch.serverId}.`)
    const pin: McpToolExecutionPin = {
      installationId,
      configRevision: descriptor.configRevision,
      toolName: dispatch.toolName,
      // The owner's rules again at the last moment: a disconnect, mute, disable or new generation sends nothing.
      assertDispatchActive: () => {
        dispatch.assertActive()
        if (owner.ownerKind === 'bot') {
          if (this.personalBots?.extensionToolLevel(owner.ownerId, dispatch.extensionId, dispatch.serverId, dispatch.toolName) !== 'allowed') {
            throw new ExtensionPanelError('forbidden', `This bot may not use ${dispatch.toolName} now.`)
          }
        } else if (!tool.readOnly) {
          // R3: recheck thread permission mode after awaited tool lookup so leaving Full access mid-wait sends nothing.
          const currentMode = this.orchestrator?.threadPermissionMode(owner.ownerId)
          if (!currentMode || !permissionModeAllows(currentMode, 'tool')) {
            throw new ExtensionPanelError('approval_required', `${dispatch.toolName} changes things, and this thread asks before tools run. Run it from the chat instead.`)
          }
        }
      }
    }
    dispatch.assertActive()
    const projectPath = owner.ownerKind === 'thread' ? session.workspaceRoot : undefined
    const result = await this.mcpManager.callTool(tool.providerName, args, projectPath, undefined, { kind: 'main' }, pin, { extensionSession: session, extensionCaller: { ownerKind: owner.ownerKind, ownerId: owner.ownerId }, ...(owner.ownerKind === 'bot' ? { signIn: false as const } : {}) })
    return { isError: result.isError, content: result.content, ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}) }
  }

  /** `extension_panel_list` / `extension_panel_open` of the profile's MCP registry, bound to this profile's panels. */
  private bindExtensionPanelTools<R extends Parameters<typeof bindExtensionToolHost>[0]>(registry: R): R {
    const summonableOf = (record: InstalledExtensionRecord): ExtensionSummonablePanel[] => {
      const authority = record.approvedAuthority
      if (!authority.permissions.includes('sidePanel') || !authority.permissions.includes('agent:summon-panel')) return []
      return (record.manifest.contributes?.sidePanels ?? [])
        .filter((panel) => panel.summonable && authority.summonablePanels.includes(panel.id))
        .map((panel) => ({
          extensionId: record.extensionId,
          extensionName: record.manifest.name,
          panelId: panel.id,
          title: panel.title,
          description: panel.summonDescription ?? panel.title,
          ...(panel.summonPayloadSchema ? { payloadSchema: panel.summonPayloadSchema } : {})
        }))
    }
    const running = (): InstalledExtensionRecord[] =>
      this.extensions.store.isLoaded()
        ? this.extensions.store.listInstalled().filter((record) => isRecordRunning(record) && this.extensions.installer.isGenerationActive(record.extensionId, record.generation))
        : []
    const host: ExtensionToolHost = {
      anySummonable: () => running().some((record) => summonableOf(record).length > 0),
      summonable: async ({ threadId }) => {
        const owner = threadId ? this.extensionPanelOwnerOf(threadId) : undefined
        if (!owner) return []
        const found: ExtensionSummonablePanel[] = []
        for (const record of running()) {
          const panels = summonableOf(record)
          if (panels.length && (await this.extensionPanels.panels.isOwnerEligible(record.extensionId, owner))) found.push(...panels)
        }
        return found
      },
      open: async ({ threadId }, request) => {
        const owner = threadId ? this.extensionPanelOwnerOf(threadId) : undefined
        if (!owner) throw new Error('Extension panels open only beside a conversation.')
        return this.extensionPanels.panels.openPanel(owner, request)
      }
    }
    bindExtensionToolHost(registry, () => host)
    return registry
  }

  async start(): Promise<void> {
    this.requests.assertAccepting()
    this.startOperation ??= Promise.resolve().then(() => this.startProfile())
    await this.startOperation
  }

  private async startProfile(): Promise<void> {
    await this.requests.run('profile-start', () => this.startOwned())
    this.requests.assertAccepting()
    this.started = true
    this.groupResponders.start()
    this.channelHandoffs.start()
    this.accountDevices.start()
    this.scheduled.channels.ready()
    this.groupSetups?.ready()
    // Threads that expired, also while the daemon was not running, are deleted once the start's own request
    // ended (a delete waits for the profile to be idle). Until then no turn starts in them: the orchestrator refuses.
    this.threadExpiry.start()
    this.threadHide.start()
    // Incognito chats left behind (a crash, a power loss, a forced quit) are deleted unless a window shows them again
    // within the grace windows get to reconnect.
    this.incognitoReaper.start()
    // Bot deletions a crash or a refused trash left unfinished, once the start's own request ended,
    // then every day: a deleted bot is purged 30 days after its delete, also while schedules are off.
    void this.personalBots?.finishDeletions().catch(() => {})
    if (this.personalBots && !this.botSweepTimer) {
      const bots = this.personalBots
      this.botSweepTimer = setInterval(() => { void bots.sweepDeleted().catch(() => []) }, BOT_SWEEP_EVERY_MS)
      this.botSweepTimer.unref?.()
    }
    // Reads the usage limits every 15 minutes, its first read a full interval after start.
    usageStore(this).startPolling()
    // Cua Driver is looked at soon after start: one older than this Mousse's version is updated before it is needed.
    this.orchestrator.computerUse().checkSoon()
    // A profile started after the daemon is ready (created, restored) runs its deferred passes now.
    if (this.daemonReady()) this.startAfterReadyWork()
  }

  /** The profile host's answer to whether the daemon is ready (`ProfileHost.startAfterReadyWork`). */
  setDaemonReady(ready: () => boolean): void {
    this.daemonReady = ready
  }

  private async startOwned(): Promise<void> {
    startupPhase('start.meetingRecovery', () => this.meetings.recover())

    // Runs the previous daemon left active cannot resume (SPEC §5); settle them before any turn,
    // and before anything that can send one (H4): scheduled jobs and the network both
    // start below, so none of their sends can create a run that boot recovery then interrupts.
    // The bots carry their own threads and their jobs' threads on after a restart (SPEC §12.9).
    startupPhase('start.runEngineRecovery', () => this.orchestrator.recoverRunEngineOnBoot({
      carriedOnElsewhere: (threadId) => this.personalBots?.carriesOnAfterRestart(threadId) ?? false
    }))
    // Personal bots settle what the crash left before any worker can change a bot run (PR 6 §5a).
    if (this.personalBots) {
      try {
        await startupPhase('start.botReconcile', () => this.personalBots!.reconcileOnStartup())
      } catch (error) {
        console.warn('the bot startup pass failed', { error: error instanceof Error ? error.message : String(error) })
      }
    }
    // Installed extensions load before any MCP server or run worker can start a turn and query extension tools/skills.
    await startupPhase('start.extensions', () => this.extensions?.ready)
    // Workers can start recovered turns immediately. Attach MCP before they can start a turn without it.
    await startupPhase('start.mcpServer', () => this.startMcpServer())
    // Before any turn starts.
    const modesWritten = startupPhase('start.threadModes', () => this.orchestrator.writeExistingThreadModes(this.homeDir))
    if (modesWritten !== null) logInfo('startup', `${modesWritten} threads got the permission mode they ran in`)
    this.requests.assertAccepting()
    // Before anything runs for a thread: what it starts carries the thread's mark only from now on.
    startupPhase('start.threadPullRequests', () => this.threadPullRequests.start())
    startupPhase('start.runEngineWorkers', () => this.startRunEngineWorkers())
    // Threads' wake-ups whose time passed while the daemon was off fire now; the rest wait for theirs.
    startupPhase('start.threadWakes', () => this.threadWakes.start())
    // Monitors the last run left ended with it: their threads are told, in the background.
    void this.monitors.recoverOnBoot().catch((error: unknown) => {
      console.warn('monitors left by the last run could not be reported', { error: error instanceof Error ? error.message : String(error) })
    })

    if (this.config.getScheduledSection().enabled) {
      // Bot schedules are jobs in the same scheduler: with it off, nothing starts on its own.
      startupPhase('start.scheduled', () => this.scheduled.start())
    }
    this.voiceLearning.start()
    await startupPhase('start.net', () => this.net.start())
    this.requests.assertAccepting()
    // The network engine starts after the daemon is ready, with its helper (`ProfileHost.startNetworkedProfiles`):
    // its database, identity bootstrap and tombstone sweep do not delay readiness. That is after v1 too, so a
    // profile that joined another computer's network finds v1 on.
    // After the net service has loaded its ports, so the listener can refuse one of them.
    await startupPhase('start.webhooks', () => this.listenScheduledWebhooksIfEnabled())
    this.requests.assertAccepting()

    // Restore multi-tenant runtimes; mark non-reattachable PTY/agents interrupted.
    // The daemon settles each thread on its first use, and the rest after ready (`startAfterReadyWork`).
    // Only the threads whose saved agents or tasks were working, and those whose runs boot recovery cut off, are read.
    const cutOff = this.orchestrator.restartCutOffThreads ?? []
    startupPhase('start.threadRuntimes', () => this.deferStartupWork ? this.threadRuntimes.beginRestart(cutOff) : this.threadRuntimes.restoreOnStartup(cutOff))
    // Threads kept in thread.db are searched through the profile's index; it is caught up now and every minute. The
    // daemon's first sweep waits for the lifecycle pass after ready; a search waits for that sweep.
    startupPhase('start.searchIndex', () => this.threads.startSearchIndexSweep(undefined, this.deferStartupWork ? { after: this.startupLifecycleDone } : {}))
    // Idle threads leave memory and reload from disk when next needed.
    startupPhase('start.residency', () => this.orchestrator.residency?.start())
    this.orchestrator.startPreparedWorkspaceCleanup()
    // Wallpaper images no theme has used for a week go, in the background.
    void this.wallpapers.collect(this.usedWallpaperIds()).catch(() => 0)
    await startupPhase('start.workflowRecovery', () => this.platform.workflowRuns.startRecovery())
    this.requests.assertAccepting()
    startupPhase('start.undoRetention', () => this.undoRetention.start())
    startupPhase('start.pullRequestWatch', () => this.pullRequestWatch.start())
    // A project whose folder is gone (deleted, or on a drive that is not connected) is marked in every window's list,
    // and in the lists of the user's other computers, as the projects.updated of a request would be.
    startupPhase('start.projectFolders', () => {
      this.stopProjectFolderWatch ??= this.projects.watchFolders(() => this.events.emit({
        channel: 'protocol:event',
        data: { type: 'projects.updated', data: { projects: this.projects.listProjects() } }
      }))
    })
    // Threads take spare worktrees from the start; `checkWorktreeList` looks after the ones that are there.
    if (this.getInstallationHost()) void setSpareWorktrees(this.spareWorktreesOn)
    // The storage service is the only scheduler. The daemon starts it once the lifecycle pass is done.
    startupPhase('start.storage', () => { if (!this.deferStartupWork) this.storageCleanup.start(); this.storageUsage.start() })
    if (!this.deferStartupWork) void this.checkWorktreeList(() => this.startupWorkStopped)

    // Headless-safe: reclaim abandoned claims and drain pending normal work without the GUI.
    // Non-blocking.
    // The daemon does this after ready, once the lifecycle pass is done (`startAfterReadyWork`).
    if (!this.deferStartupWork) startupPhase('start.queueRecovery', () => this.orchestrator.scheduleStartupQueueRecovery())

    startupPhase('start.announce', () => {
      this.events.emit({ channel: 'projects:updated', data: this.projects.listProjects() })
      this.events.emit({ channel: 'threads:updated', data: this.threads.listAllThreads() })
      this.events.emit({ channel: 'scheduled:updated', data: this.scheduled.listJobs() })
      this.events.emit({ channel: 'scheduled:status', data: this.scheduled.getStatus() })
    })
  }

  /**
   * Persist orchestrator messages + native context for a thread.
   * Merges existing agents, tasks, and Mousse-agent sessions from disk.
   * Never passes messageQueue — the queue lives in the run database (`MessageQueue`).
   *
   * Missing/deleted threads are a safe no-op. Real I/O/persistence failures propagate
   * so queue acceptance cannot complete a claim after a silent write failure.
   */
  private persistOrchestratorThread(threadId?: string | null): void {
    const id = threadId ?? this.orchestrator.getBoundThreadId()
    if (!id) return
    if (!this.threads.getThread(id)) return
    // Only a loaded session has anything to save; a released thread is already on disk and is not loaded for it.
    if (!this.orchestrator.hasSession(id)) return

    // Atomic RMW: merge live messages/llm with latest agents/tasks under one lock.
    this.threads.mutateThreadData(id, (current) => this.orchestratorThreadPatch(id, current))
  }

  /** What a save of an orchestrator thread writes: its live messages and model context, with its agents and tasks. */
  private orchestratorThreadPatch(id: string, current: ThreadData): ThreadDataPatch {
    let agents = current.agents
    let tasks = current.tasks
    try {
      const rt = this.threadRuntimes.getOrHydrate(id)
      agents = rt.agents.list()
      tasks = rt.tasks.list()
    } catch {
      /* keep current */
    }
    return {
      messages: this.orchestrator.liveMessagesForSave(id) as ChatMessage[],
      agents,
      tasks,
      contextState: this.orchestrator.getContextStateForSave(id) ?? null
    }
  }

  /**
   * `persistOrchestratorThread` without making the event loop wait: the database worker writes it while the loop runs on
   * (`ThreadDataStore.mutateThreadDataInBackground`). Used by the timed save and by `OrchestratorService.persistDurable`,
   * whose caller awaits it. Same checks, same data, same failures: a missing, deleted or released thread is a no-op, as
   * in the synchronous save (asked again when the save starts; a release saves the thread itself before it lets go), and
   * a failed write or a lifecycle gate's refusal rejects the returned promise once the save is known not to be on disk.
   */
  private async persistOrchestratorThreadInBackground(id: string): Promise<void> {
    const owed = (): boolean => Boolean(this.threads.getThread(id)) && this.orchestrator.hasSession(id)
    if (!owed()) return
    // Asked again when the save starts: a thread deleted or released meanwhile is not saved.
    await this.threads.mutateThreadDataInBackground(id, (current) => this.orchestratorThreadPatch(id, current), { skip: () => !owed() })
  }

  /** Stop the profile's services, its keys' included. The installation keeps the owner lease. */
  stop({ timeoutMs = 30_000 }: { timeoutMs?: number } = {}): Promise<void> {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
      return Promise.reject(new Error('Invalid shutdown timeout'))
    this.beginShutdown()
    if (this.stopped) return Promise.resolve()
    if (!this.stopOperation) {
      const operation = this.finishStop()
      this.stopOperation = operation
      void operation.catch(() => {
        if (this.stopOperation === operation) this.stopOperation = undefined
      })
    }
    // Deadline only limits this caller's wait. The underlying operation retains
    // ownership and is reused by later attempts until it has actually settled.
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new DomainRpcError('profile_busy', 'Profile work is still draining', {
              profileId: this.profileId,
              activity: this.getOwnedActivity()
            })
          ),
        timeoutMs
      )
      this.stopOperation!.then(
        () => {
          clearTimeout(timer)
          resolve()
        },
        (error) => {
          clearTimeout(timer)
          reject(
            containsProfileBusy(error)
              ? new DomainRpcError('profile_busy', 'Profile work is still draining', {
                  profileId: this.profileId,
                  activity: this.getOwnedActivity()
                })
              : error
          )
        }
      )
    })
  }

  /** Executes `turn.*` effects (SPEC §12.3); null until `start()` has recovered the engine. */
  get effectWorker(): EffectWorker | null {
    return this.runEffectWorker
  }

  /** Repairs stored run/effect state (SPEC §12.4); null until `start()`. */
  get reconciler(): Reconciler | null {
    return this.runReconciler
  }

  /** Whether a personal bot lives on this computer (bots of other computers can't answer here). */
  isLocalBot(botId: string): boolean {
    try {
      return !!this.personalBotStore?.registry(botId)
    } catch {
      return false
    }
  }

  /**
   * Another computer says that its Groups, or the bots it runs in one, changed. Only one on the same Mousse ID is heard:
   * Plus then says what Groups there are, and a window that shows such a bot reads it again, if it may.
   */
  groupsMovedOn(node: NodeId): boolean {
    if (!this.groupsMark.shared(node)) return false
    this.managedHosted?.heard()
    this.events.emit({
      channel: 'protocol:event',
      data: { type: 'ui.notify', data: { kind: 'groups.bots', node, profileId: this.profileId } }
    })
    return true
  }

  /** This profile deleted or left that Group. */
  groupLeft(groupId: string): void {
    this.groupResponders.left(groupId)
    this.channelHandoffs.left(groupId)
    this.channelSchedules.left(groupId)
    this.groupSetups?.left(groupId)
    this.groupCreators.left(groupId)
    this.channelReads.left(groupId)
    this.channelTools.deleteGroup(groupId)
    this.managedHosted?.left(groupId)
  }

  /** What the bots keep from each chat Group, apart from their private memory. */
  private get groupNotes(): GroupNotes {
    return new GroupNotes(this.homeDir)
  }
  /** Those of the account signed in now, for its owner's window. Undefined while that is not known. */
  keptGroupNotes(): { account: string; bots: (groupId: string) => string[]; count: (botId: string, groupId: string) => number; clear: (botId: string, groupId: string) => void } | undefined {
    const account = this.managedHosted?.groupsOwner()
    if (account === undefined) return undefined
    return {
      account,
      bots: (groupId) => this.groupNotes.bots(account, groupId),
      count: (botId, groupId) => this.groupNotes.list({ botId, account, groupId }).length,
      clear: (botId, groupId) => this.groupNotes.clear({ botId, account, groupId })
    }
  }

  /** SPEC §12.5 step 6: effect worker, reconciler and daemon heartbeat, after boot recovery. */
  private startRunEngineWorkers(): void {
    const engine = this.runEngine
    const worker = new EffectWorker({
      outbox: engine.outbox,
      executors: this.orchestrator.effectExecutors(),
      owner: engine.leaseOwner,
      // Only a turn being started holds a place under the start's turn limit.
      begun: this.orchestrator.turnsBegun
    })
    const reconciler = new Reconciler({
      store: engine.store,
      outbox: engine.outbox,
      tools: engine.tools,
      capabilitiesFor: (threadId) => this.orchestrator.capabilitiesForThread(threadId),
      awaitsAnswer: (threadId) => this.orchestrator.awaitsAnswer(threadId),
      credentials: this.mcpCredentials,
      botResults: () => engine.deliverBotResults()
    })
    this.runEffectWorker = worker
    this.runReconciler = reconciler
    worker.start()
    this.orchestrator.attachEffectWorker(worker)
    reconciler.start()
    // A stored inbox row is the source of truth; its event only makes rule 4 run sooner.
    let wakePass: ReturnType<typeof setImmediate> | null = null
    const onInbox = (event: ThreadEvent): void => {
      if (event.type !== 'inbox.status' || wakePass || this.runReconciler !== reconciler) return
      wakePass = setImmediate(() => {
        wakePass = null
        if (this.runReconciler !== reconciler) return
        try {
          reconciler.runOnce()
        } catch (error) {
          console.warn('run engine reconciler pass failed', error)
        }
      })
    }
    engine.on('event', onInbox)
    this.stopInboxWakes = () => {
      engine.off('event', onInbox)
      if (wakePass) clearImmediate(wakePass)
      wakePass = null
    }
    this.daemonHeartbeat = setInterval(() => {
      try {
        engine.heartbeatDaemon()
      } catch (error) {
        console.warn('run engine daemon heartbeat failed', error)
      }
    }, 10_000)
    this.daemonHeartbeat.unref?.()
  }

  /**
   * SPEC §15.1: attach the profile's MCP server so MCP-capable adapters can get a turn credential.
   * If the listener cannot bind, the profile still starts and those turns run without Mousse tools.
   */
  private async startMcpServer(): Promise<void> {
    try {
      await this.mcpServer.start()
      // It starts before the webhook listener, on a port the system picks: one that is the webhooks' own is given back.
      const webhooks = this.config.getScheduledSection().webhooks
      const webhookPort = webhooks?.enabled ? String(scheduledWebhookPort(webhooks.port)) : undefined
      const onWebhookPort = () => webhookPort !== undefined && new URL(this.mcpServer.url).port === webhookPort
      for (let tries = 0; !this.requests.stopping && onWebhookPort() && tries < 3; tries++) {
        await this.mcpServer.stop()
        if (this.requests.stopping) return
        await this.mcpServer.start()
      }
      // Shutdown can finish its MCP cleanup before a pending listen callback publishes the server.
      if (this.requests.stopping) {
        await this.mcpServer.stop()
        return
      }
      // Still on it: the webhooks keep their port, and turns run without Mousse tools, as when the server cannot bind.
      if (onWebhookPort()) {
        await this.mcpServer.stop()
        throw new Error(`the system kept giving it the scheduled webhook port ${webhookPort}`)
      }
      this.orchestrator.setMcpAttachment(this.mcpServer)
    } catch (error) {
      console.warn('Mousse MCP server failed to start; vendor runtimes run without Mousse tools', error)
    }
  }

  /**
   * Stops the reconciler and the worker (in-flight turns abort through their effect signal) and
   * waits for the orchestrator and every executor to drain. The clean daemon end is not written
   * here: `finishStop` writes it (`endRunEngineEpoch`) once requests are idle.
   */
  private async stopRunEngine(): Promise<void> {
    if (this.daemonHeartbeat) clearInterval(this.daemonHeartbeat)
    this.daemonHeartbeat = null
    // Before the worker stops (it aborts the live turns): a stop handler must not withdraw saved approvals.
    this.orchestrator.holdApprovals()
    this.runReconciler?.stop()
    this.stopInboxWakes?.()
    this.stopInboxWakes = null
    // No new credentials; in-flight Mousse tool calls (a blocked question_ask) abort so turns can drain.
    // Only detach what start() attached; a partially constructed profile has no server.
    const mcpServer = this.mcpServer as MousseMcpServer | undefined
    if (mcpServer?.running) this.orchestrator.setMcpAttachment(null)
    const mcpStopped = mcpServer?.stop().catch((error) => {
      console.warn('Mousse MCP server stop failed', error)
    })
    await this.orchestrator.shutdown()
    await mcpStopped
    // Only detach what start() attached; a profile stopped before start() has no worker.
    if (this.runEffectWorker) this.orchestrator.attachEffectWorker(null)
    this.runEffectWorker = null
    this.runReconciler = null
  }

  /**
   * H5: the clean `ended_at` of this daemon epoch, written only after every cleanup settled, the
   * requests went idle and no owner reports activity, so no live writer
   * can still touch the run database. A stop that failed to drain leaves the epoch open: the next
   * boot treats it as a crash, which is the conservative reading.
   */
  private endRunEngineEpoch(): void {
    // Test fixtures stop a partially constructed profile; a missing engine has nothing to end.
    const engine = this.runEngine as RunEngine | undefined
    try {
      engine?.shutdown()
    } catch (error) {
      console.warn('run engine epoch end failed', error)
    }
  }

  /** Calls `listener` when a run of any thread ends; returns the unsubscribe function. */
  private onRunEnd(listener: (threadId: string) => void): () => void {
    const handler = (event: ThreadEvent): void => {
      if (event.type === 'run.status' && TERMINAL_RUN_STATUSES.has((event.payload as RunRecord).status)) listener(event.threadId)
    }
    this.orchestrator.on('run-event', handler)
    return () => { this.orchestrator.off('run-event', handler) }
  }

  private async finishStop(): Promise<void> {
    // Invoke each cleanup in its own promise. Calling the methods while
    // constructing the array would let one synchronous throw prevent every
    // later owner from even receiving shutdown.
    const cleanups = [
      () => this.extensions?.ready,
      () => this.deferredStartupWork,
      () => this.undoRetention.stop(),
      // An incognito chat's delete on its way reads and writes the thread databases: it ends before they close.
      () => this.incognitoReaper.stop(),
      () => this.pullRequestWatch.stop(),
      () => this.threadPullRequests.stop(),
      () => this.stopProjectFolderWatch?.(),
      () => this.storageCleanup.stop(),
      () => this.storageUsage.stop(),
      () => this.threadDeletes.stop(),
      () => this.platform.dispose(),
      () => this.scheduledWebhookServer.stop(),
      () => this.scheduled.shutdown(),
      () => this.stopRunEngine(),
      // The engine's rows are in the network's database: it stops before that database closes, or a connection
      // it is still attaching reads a closed store.
      async () => {
        try {
          await this.netEngine.stop()
        } finally {
          await this.net.shutdown()
        }
      },
      () => this.requests.waitForIdle(),
      () => this.catalogUnsubscribe?.(),
      () => this.harnessImpl?.stop(),
      () => this.antigravity.stop(),
      () => this.claudeSubscription.stop(),
      () => this.codex.stop(),
      () => this.ptyManager.shutdown(),
      () => this.mcpManager.shutdown()
    ]
    const results = await Promise.allSettled(
      cleanups.map((cleanup) => Promise.resolve().then(cleanup))
    )
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Failed to drain profile services')
    // Every remaining owner must drain before profile storage is released.
    const activity = this.getOwnedActivity()
    if (Object.values(activity).some((count) => count > 0)) {
      throw new DomainRpcError('profile_busy', 'Profile work is still draining', {
        profileId: this.profileId,
        activity
      })
    }
    this.endRunEngineEpoch()
    this.config.stopWatching()
    // Each database closes on its own, so one that fails to close never keeps the next open: an open SQLite file
    // keeps the profile's folder from being removed on Windows.
    const closes: Array<[string, () => void]> = [
      ['run engine detach', () => {
        this.runEngine.setBotPort(null)
        this.orchestrator.detachRunEngine()
        this.orchestrator.setBotDispatcher(null)
        this.orchestrator.setBotThreads(null)
        this.orchestrator.setBotSupervision(null)
        this.orchestrator.setBotComputer(null)
        this.orchestrator.setBotAppTools(null)
      }],
      ['personal bots close', () => this.personalBots?.close()],
      ['bot internet monitor close', () => this.botInternet?.close()],
      ['bots database close', () => this.botStore?.close()],
      ['automations database close', () => this.automationRuns?.close()],
      ['run engine database close', () => this.runEngine.store.db.close()],
      ['line edit stats database close', () => this.lineEditStats.close()],
      ['thread databases close', () => this.threads.closeThreadStorage()]
    ]
    for (const [what, close] of closes) {
      try {
        close()
      } catch (error) {
        console.warn(`${what} failed`, error)
      }
    }
    // The search index last, once the index has the final notices the thread databases' close sent.
    try {
      await this.threads.closeSearchIndex()
    } catch (error) {
      console.warn('thread search index close failed', error)
    }
    // What this profile chose for worktrees is no longer Mousse's to act on through it.
    forgetWorktreeFolders(this.homeDir)
    this.forgetBranchNamer?.()
    this.providerAuth.stop?.()
    this.started = false
    this.stopped = true
  }
}
