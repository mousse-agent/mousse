import { repositoryIdentitiesFor } from '../bridge/remote/repositoryIdentity'
import { turnRunOf } from '../bridge/remote/turnRun'
import { refreshProjectOrigin, withProjectOrigin } from '../sourceControl/projectOrigin'
import { readProjectRemotes } from '../sourceControl/projectSource'
import { archivedFiles, removeArchivedFiles } from '../threadFiles/archivedFiles'
import { readThreadFilePage } from '../bridge/routed/threadFiles'
import { keepAttachedFile } from '../threadFiles/keepCopy'
import { handedFileNow, readHandedFilePiece } from '../handedFiles/read'
import { heardPartsOf } from '../../shared/heardReply'
import { isVoiceAskId, voiceValuesOf } from '../../shared/voiceAsk'
import { handedFilesOf, shownPicturesOf } from '../../shared/handedFiles'
import { REMOTE_BOT_FILE_BYTES } from '../../shared/bots/personal/remoteFiles'
import { isRemoteBrowserTabId, parseRemoteBrowserControlAction } from '../../shared/bots/personal/remoteBrowser'
import { BOT_MARK_KINDS, type BotMark } from '../../shared/bots/personal/marks'
import { MAX_OFFER_CHARS } from '../../shared/bots/personal/offers'
import { isBotRef } from '../bots/marks/BotMarksStore'
import { requestWorkScope } from '../execution/workScope'
import { agentMessageWords } from '../../shared/agentMessageWords'
import { expiresAtAfter, expiryRefusal, isThreadExpired, MAX_EXPIRY_MS, MIN_EXPIRY_MS } from '../../shared/threadExpiry'
import { hideRefusal, type ThreadHide } from '../../shared/threadHide'
import { MAX_GOAL_TEXT } from '../../shared/threadGoal'
import { isRestoreReview, PROMPT_HISTORY_VIEW, promptHistoryOf, type RestoreReview } from '../../shared/promptHistory'
import { assertWorktreeFolderConnected, chosenFolderHolding, WorktreeFolderRefused, worktreeRegistrationOf } from '../worktree/worktreeLayout'
import { listSpares, removeSpare, turnSpares } from '../worktree/spareWorktree'
import { chooseWorktreeFolder, recordedWorktreePaths, worktreeFolderStatus } from '../worktree/worktreeFolderSetting'
import { userAction, withGitAccess, withUserRequest, type UserAction } from '../git/gitPolicy'
import { gitAccessOf, USER_REQUEST_LABELS } from './gitAccess'
import { folderHead, readWorkspaceRecord } from '../workspace/threadHeads'
import { projectIconFor, readIconFile, resolveStoredIconPath } from '../data/projectIcon'
import { WALLPAPER_PIECE_MAX_BYTES, WallpaperRefused } from '../appearance/WallpaperStore'
import { isWallpaperBucket, WALLPAPER_MAX_BYTES, WALLPAPER_UPLOAD_MAX_BASE64, WALLPAPER_UPLOAD_MAX_BYTES } from '../../shared/themes/wallpaperImage'
import type { ProjectIconChoice } from '../../shared/projectIcon'
import { validateAppletAppearance } from '../../shared/appletAppearance'
import { appletJsonBytes, APPLET_STATE_LIMIT } from '../../shared/applets'
import { ConversationActionService } from '../actions/ConversationActionService'
import { withGitMutationLocks } from '../actions/GitOperationCoordinator'
import { waitAcquireExecutionLease, LeaseBusyError, type ThreadLeaseHandle, releaseExecutionLeaseHandle, isExecutionLeaseHeld } from '../queue/ThreadExecutionLease'
import { enableVersionedLifecycleWriter, withThreadLifecyclePath } from '../queue/ThreadLifecycleAdmission'
import { assertEpisodePath } from '../agents/WorkspaceAccessPolicy'
import { isPermissionMode, normalizePermissionMode, permissionModeSettled, PERMISSION_MODES, type PermissionMode } from '../../shared/permissionMode'
import type { Answerer } from '../run/approvalRights'
import { isLifecycleIdentity } from '../lifecycle/ResourceLifecycleStore'
import { ARCHIVE_BEFORE_DELETE } from '../lifecycle/threadDelete'
/**
 * Method handlers against daemon-owned MousseMainService.
 * All nested mutable payloads are validated before service calls.
 */

import type { MmsProfileServices } from '../MmsProfileServices'
import type { CommandResult } from '../run/RunEngine'
import { canUndoNatively } from '../run/policy/featureGates'
import type { RunOutcome } from '../run/types'
import { CommandRejection } from '../run/db/RunStoreError'
import { EFFECT_PAGE_MAX } from '../run/EffectOutbox'
import { evaluateRestore, worktreeClaims } from '../run/workspace/restoreSafety'
import { PROVIDER_STT_MAX_BYTES } from '../../shared/dictation'
import { PROVIDER_TTS_MAX_CHARS } from '../../shared/voiceModels'
import type { ExternalEffect, ThreadAction } from '../../shared/threadActions'
import type { ThreadWorkspaceMetadata } from '../../shared/workspace'
import type { SpareWorktrees, StorageWorktreeList } from '../../shared/storage'
import { COMMIT_SHA } from '../../shared/pullRequestFiles'
import { parseRepositoryPage, pullRequestIdentityKey, sameLinkedPullRequest, threadPullRequestsOf, type GitPullRequestInfo, type PullRequestDetail, type PullRequestIdentity, type PullRequestMergeMethod, type PullRequestPushTarget, type PullRequestStanding, type RepositoryIdentity, type ThreadPullRequestLink } from '../../shared/pullRequests'
import type { IssueDetail } from '../../shared/issues'
import { parsePullRequestChange, type PullRequestChange } from '../../shared/pullRequestChanges'
import { PULL_REQUEST_EXISTS, PullRequestReadError } from '../git/GitHubCodeHost'
import { GUIDE_LIMITS } from '../git/pullRequestGuide'
import { PullRequestChangeError } from '../git/githubChanges'
import { PullRequestThreadError, PullRequestThreadService } from '../git/PullRequestThreadService'
import { threadPushes } from '../git/threadPushes'
import { PullRequestWatchError } from '../git/PullRequestWatchService'
import type { ChatMessage, FileGrepResponse, FileSearchResponse, FollowedFolder, GitChangesResult, GitCommitSelection, GitHeadsResult, GitIncludeRequest, GitRestoreRevertedResult, GitOperationKind, GitOperationOptions, GitPullStrategy, GitStatusSnapshot, NewThreadChoice, OrchestratorSendInput, OrchestratorSendRequest, ScheduledJob, ScheduledSettings, ScheduledThreadEventTrigger, Thread, ThreadEventKind, ThreadSearchResult } from '../../shared/types'
import { WORKSPACE_CHANGED_MESSAGE, isProjectShellAgentId } from '../../shared/types'
import { botTerminalOwner, type BotTerminalCreated } from '../../shared/bots/personal/terminal'
import { isBotId } from '../bots/definitions/BotDefinitionStore'
import { privateThreadOf } from '../automations/sharedAutomations'
import { UUID_PATTERN } from '../../shared/agents/schema'
import { threadIdOfRequest } from '../../shared/newThreadId'
import { AGENT_JOB_LIMIT_RANGES, AGENT_JOB_LIMIT_SETTINGS, type AgentJobLimitKey } from '../../shared/agentJobLimits'
import type { MousseConfigStore } from '../config/MousseConfigStore'
import { OwnerNameRefused } from '../settings/OwnerAddress'
import type { ScheduledConfigSection } from '../config/types'
import { AppError, createErrorProvider, knownAppError } from '../../shared/errors'
import type { DiscardedCopy, GitOperationHandle, StatusReadOptions } from '../git/GitService'
import { agentWorksIn, changeFolder, refuseWhileAgentWorks } from '../git/agentFolders'
import { listClaimedQueue, listVisibleQueue, personSteerRefusal, QueueConflictError, QueueValidationError } from '../queue/ThreadMessageQueue'
import { describeQuestionAnswers, formatQuestionAnswersMessage, formatQuestionDismissMessage, type TurnSender } from '../orchestrator/OrchestratorService'
import { answerMessageImages, answersWithImagePaths, attachmentsForQuestions, removeAnswerImages, saveAnswerImages } from '../orchestrator/questionAttachments'
import { withoutStandingRules } from '../orchestrator/UserQuestionService'
import { GoalError } from '../orchestrator/threadGoals'
import type { ModelOverride } from '../../shared/providerInstances'
import { pickProblemText, turnModelOf } from '../../shared/bots/personal/modelSlots'
import { REPRESENTATIVE_BOT_POLICY } from '../bots/model/BotModelResolver'
import { readCheckoutLink, repositoryNames } from '../../shared/projectCheckoutLink'
import { isQuickActionId, readProjectQuickAction, type ProjectQuickActionChange } from '../../shared/quickActions'
import { projectThreadChoices, trimFolderNames, type ProjectSettingsChange } from '../../shared/projectThreadDefaults'
import { projectRememberingPick, rememberedChoiceFor } from '../data/newThreadChoice'
import {
  ACCENT_COLORS,
  THEME_OPTIONS,
  botProviderOptions,
  buildAgentTypesFromCatalogs,
  lastUsedChatModel,
  type MousseSettingsUpdate,
  type TitleOptions
} from '../../shared/settings'
import type { HarnessGateway } from '../harness/gateway'
import { usageText } from '../providers/usageText'
import { harnessAppError } from '../../shared/harness/types'
import {
  asAddInstanceInput,
  asAfterSequence,
  asAnswersMap,
  asOptionalAnswerAttachments,
  asInstanceConfigPatch,
  asInstanceId,
  asMeetingAudio,
  asMeetingId,
  asMeetingSegment,
  asMeetingSources,
  asModelPrefsPatch,
  asProviderScope,
  asSignInResponse,
  asBoolean,
  asCreateScheduledJobInput,
  asCursorMcpConfigPatch,
  asOptionalBoolean,
  asOptionalBoundedInt,
  asOptionalChatImages,
  asOptionalChatMode,
  asOptionalString,
  asThreadAnsweredAs,
  asOptionalTaskStatus,
  asScheduledJobPatch,
  asScope,
  asSettingsPartial,
  asString,
  asStringArray,
  asBoundedInt,
  isObject
} from './validators'
import { repositoryListRequest } from './repositoryListParams'
import { FIRST_SEND_BINDING_CAPABILITY, PROTOCOL_CAPABILITIES, PROTOCOL_METHODS, MMS_PROTOCOL_VERSION } from './types'
import type { ProtocolEventType } from './types'
import { imageAt, messagesAfter, messagesBefore, newestPage, withNewestImages, withoutImageBytes, withImageBudget } from './transcriptPaging'
import { isOpenActivityRow } from '../run/restartNote'
import { ROUTED_AGENT_READ, ROUTED_MESSAGES_PAGE_BYTES, ROUTED_PTY_MAX_COLS, ROUTED_PTY_MAX_ROWS, ROUTED_RUN_WAIT_MAX_MS, ROUTED_SEND_WINDOW_KEY, ROUTED_SNAPSHOT_MESSAGE_BYTES } from '../../shared/bridge/routed'
import { jobResultOf } from '../bots/jobs'
import { waitOnRun } from '../run/runWait'
import { agentMessagesPage } from './agentMessagesPage'
import { THREAD_RESULT_MAX_CHARS } from '../run/mcp/appTools/thread'
import { buildRemovedSubagentView, buildSubagentView } from '../run/delegation/subagentView'
import { SUBAGENT_FORK_EXCERPT_MAX_CHARS, SUBAGENT_TAKEAWAY_MAX_CHARS, type SubagentForkRequest } from '../../shared/subagents'
import { ACCESS_METHODS, type AccessMethod } from '../../shared/access'
import { connectionIsLocal, listedProjectsFor, listedThreadsFor, starterOfCaller } from './threadVisibility'
import { routeSummary } from '../../shared/harness/modelRoute'
import { otherComputersSee } from '../data/localOnlyThreads'
import { threadSenders } from '../access/senders'
import { isSideChatThread } from '../../shared/threadLineage'
import { isQualifiedId, parseQualifiedId } from '../../shared/threadRef'
import { archiveBusyMessage } from '../../shared/archiveBlockers'
import { unqualifyRoutedParams } from '../../shared/bridge/routedIds'
import { resolveThreadProjectPath } from '../data/resolveActiveProjectPath'
import { ThreadJournal } from '../data/ThreadJournal'
import { PROJECT_FOLDER_PUBLISH_REASON, PROJECT_FOLDER_REASON, threadPlacement } from '../workspace/threadPlacement'
import { isProjectFolderWorkspace, ThreadWorkspaceManager } from '../workspace/ThreadWorkspaceManager'
import { isPreparing, onWorkspaceSettled, settledPreparation } from '../workspace/workspacePreparation'
import { isThreadStarted } from '../../shared/threadTitle'
import { uncommittedLeftBehindNote, WorkspaceResolver } from '../workspace/WorkspaceResolver'
import { clearStaleLeftMerges, liveCheckpointTest, recoveryErrorText, threadRecovery } from '../workspace/workspaceRecovery'
import { resolveEditorFolder } from '../workspace/editorFolder'
import type { NodeId } from '../../shared/net/ids'
import { scheduledJobOptionsDepsFrom, validateScheduledJobOptions, type ScheduledJobOptionsDeps } from '../scheduled/validateJobOptions'
import { opensThreads } from '../../shared/jobMode'
import { ScheduledWebhookError } from '../scheduled/ScheduledJobService'
import { runNowRefusal } from '../scheduled/runNowRefusal'
import { BotScheduleError } from '../scheduled/botJobs'
import { ActionExecutionError, StaleThreadActionRevisionError, ThreadActionService, type RunThreadActionOptions } from '../actions/ThreadActionService'
import { RestoreReviewRequired } from '../actions/snapshots'
import { UndoService } from '../actions/UndoService'
import { UndoRetentionService } from '../actions/UndoRetentionService'
import { ReceiptRefReleaseService } from '../actions/ReceiptRefReleaseService'
import { readActions } from '../actions/actionsFile'
import { releaseSnapshotRefs } from '../actions/SnapshotRefReleaseService'
import { inThreadSnapshotScopeAsync, snapshotsOffReason, startedInSnapshotStore } from '../workspace/SnapshotWorkspace'
import { CodeRevertService } from '../actions/CodeRevertService'
import { ConversationBranchService, FIRST_BRANCH_ID } from '../actions/ConversationBranchService'
import { discardPendingChangesAsync, gitAsync as workspaceGitAsync } from '../actions/git'
import { IndexLockedError, leftAsItIsText } from '../actions/provenDiscard'
import { getMousseHomeDir } from '../data/paths'
import { usageHistoryReader } from '../usageHistory/usageHistoryReader'
import { nameUsageProjects, projectRepositoryKeys } from '../usageHistory/usageProjects'
import { USAGE_AGENT_LABELS, USAGE_HISTORY_RANGES, type UsageAgentId } from '../../shared/usageHistory'
import { abortKeptNotice, keepCopy, KeepCopyRefusedError, keptCopyNotice, keptCopyWindowMs, projectKeptFilesOwner, registerProjectKeptFilesFolder, type KeptCopy } from '../actions/keptCopies'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { ManagedConflictService } from '../actions/ManagedConflictService'
import { cancelPendingIntegrations } from '../agents/ChildAgentIntegrationService'
import { ChangeReceiptService } from '../actions/ChangeReceiptService'
import { PublishService } from '../actions/PublishService'
import { atomicWriteFileSync, atomicWriteJsonSync } from '../data/AtomicFs'
import { ensureBuiltInBot } from '../bots/builtIn'
import { formatAttachedFilesMarker } from '../../shared/attachedFilesMarker'
import { lexicalGuard, type PathGuard, type PathIntent } from '../files/pathGuard'
import { PathContainmentError, routedGuard } from '../files/routedGuard'
import { syncProcessGraphicalSession } from '../harness/graphicalSession'
import { ROUTED_STAGE_ITEM_BYTES } from '../../shared/bridge/routed'
import { grepWorkspace } from '../files/WorkspaceGrep'
import { getWorkspaceIndexRegistry } from '../files/WorkspaceIndexRegistry'
import { searchWorkspacePaths } from '../files/WorkspaceSearch'
import { devGuiBridge } from '../devgui/DevGuiBridge'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { access, realpath as realpathNative, stat } from 'node:fs/promises'
import { FILE_ASSET_PIECE_BYTES, FILE_TEXT_MAX_BYTES, MAX_ASSET_BYTES } from '../../shared/fileAssets'
import { REPLY_IMAGE_MAX_BYTES, SHOWN_IMAGE_TYPES, imageTypeOfBytes, webImageAddress } from '../../shared/replyImages'
import { replyFileImage, replyWebImage } from '../webPictures/replyWebImage'
import { WebPictureError } from '../net-public/publicImageFetch'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { clearMarker, type SelectionPlace } from '../git/gitSelection'
import { FolderNotAnsweringError, waitForFolderAccess } from '../files/folderAccess'
import { listFilesPlaces } from '../files/drives'
import { browsedRootRefusal, browsedSaveRefusal, normalizedBrowsedRoot } from '../files/browsedRoot'
import type { DomainConnectionContext } from './domainRegistry'
import { DomainRpcError } from './domainRegistry'
import { saveSettings } from '../settings/saveSettings'
import { cachedUsage, CLAUDE_USAGE_ID, recordLimitReading, usageSlotList, usageStore } from '../usage/UsageStore'
import { limitReadings } from '../usageHistory/limitReadings'
import { LIMIT_TREND_RANGES, accountTrendProviders } from '../../shared/limitTrends'
import { WORKFLOW_RUN_CAPABILITY } from '../../shared/workflowRunPlatform'
import { isInstallationMethod } from '../profiles/admission'
import { ChatReferenceMetadataResolver } from '../data/resolveChatReferenceMetadata'
import { parseChatReference } from '../../shared/chatReferences'
import { parseRef } from '../../shared/ref'
import { openThreadRef, refTargets, threadRefLinkOf, threadRefPlacesOf, withRefNotFound, type ThreadRefPlaces, type ThreadRefProfile } from '../refs/threadRefs'
import type { ReviewFilesResult, ReviewRange, ReviewScope } from '../../shared/review'
import { repoRelativePaths } from '../git/repoPaths'
import { isGitRepository, listChangedFiles, readFileVersions, worktreeRange } from '../git/reviewDiff'
import { locateTurnFile, routedTurnFileCheck, threadWroteFile, turnFilePath } from '../git/turnFile'
import { TURN_FILE_READS, writtenFilePaths, type TurnFileRead } from '../../shared/turnFiles'
import { resolveReviewScope } from '../actions/reviewRange'
import { deleteStep, timedDelete } from '../lifecycle/deleteTiming'
import { BOT_FILE_MAX_WIDTH, BOT_FILE_MIN_WIDTH, isBotFolderRef } from '../../shared/bots/personal/remoteFiles'

/** A bot's id, as a bot's terminal names it: a name, never a path (it is the last part of the folder the shell opens). */
function asBotTerminalBot(value: unknown): string {
  if (!isBotId(value)) throw new DomainRpcError('invalid_params', "botId is not a bot's id.")
  return value
}

/** The size of the view that shows a terminal. */
function asTerminalSize(p: Record<string, unknown>): { cols: number; rows: number } {
  return { cols: asBoundedInt(p.cols, 'cols', { min: 1, max: ROUTED_PTY_MAX_COLS }), rows: asBoundedInt(p.rows, 'rows', { min: 1, max: ROUTED_PTY_MAX_ROWS }) }
}

/** A send's answer as a window is sent it: a queued message's images within the queue's preview budget. */
function queueItemForClient<T>(sent: T): T {
  const item = (sent as { queueItem?: { images?: Array<{ name: string; mimeType: string; data?: string }> } } | null)?.queueItem
  return item?.images?.length ? { ...sent, queueItem: withImageBudget([item])[0] } : sent
}

export interface HandlerContext {
  mms: MmsProfileServices
  /** Trusted local-protocol admission context; absent on legacy internal calls. */
  connection?: DomainConnectionContext
  /** Fenced owner token from protocol server (never from untrusted params). */
  ownerToken?: string
  /** Set by the routing layer after it verifies an agent's call. */
  routedAgent?: true
  /** The mode a thread it makes has when the call names none (`threads.create`): its agent's own, or the project's default. */
  newThreadMode?: PermissionMode
  /** The other computer whose window makes the thread (`threads.create`), set by the backend. */
  askedBy?: NodeId
  globalSequence: () => number
  /** Optional: push a protocol event while a handler is running (e.g. auth prompts). */
  emitEvent?: (type: ProtocolEventType, data: unknown, threadId?: string) => void
}

/** A map keyed by thread id, without private threads unless the caller is on this computer. */
function withoutLocalOnlyKeys<T>(ctx: HandlerContext, byThread: Record<string, T>): Record<string, T> {
  if (connectionIsLocal(ctx.connection)) return byThread
  const see = otherComputersSee(ctx.mms.threads)
  return Object.fromEntries(Object.entries(byThread).filter(([threadId]) => see(threadId)))
}

interface DraftCheckoutChoice {
  enabled: boolean
  picked: boolean
}
interface PendingDraftCheckout {
  choice: DraftCheckoutChoice
  /** Aborted when another choice replaces this one, so it stops waiting. */
  replaced: AbortController
  settled: Promise<Thread>
}
const draftCheckoutChanges = new Map<string, PendingDraftCheckout>()

/** Requests that give a thread a message. Much is read for one before the message is recorded. */
const SEND_METHODS: ReadonlySet<string> = new Set(['orchestrator.send', 'queue.enqueue'])
/** Those that arrived and have no answer yet, by thread. */
const arrivedSends = new Map<string, number>()

/** Counts a send from its arrival until it is answered, also when it fails or is refused. */
async function countedSend<T>(threadId: unknown, answerSend: () => Promise<T>): Promise<T> {
  if (typeof threadId !== 'string') return answerSend()
  arrivedSends.set(threadId, (arrivedSends.get(threadId) ?? 0) + 1)
  try {
    return await answerSend()
  } finally {
    const left = arrivedSends.get(threadId)! - 1
    if (left) arrivedSends.set(threadId, left)
    else arrivedSends.delete(threadId)
  }
}

/** All callers wait for the same committed choice, including Send and the composer's preparation effect. */
function setDraftCheckout(directory: string, choice: DraftCheckoutChoice, apply: (choice: DraftCheckoutChoice, latest: () => boolean, replaced: AbortSignal) => Promise<Thread>): Promise<Thread> {
  const key = process.platform === 'win32' || process.platform === 'darwin' ? directory.toLowerCase() : directory
  const previous = draftCheckoutChanges.get(key)
  if (previous) {
    if (previous.choice.enabled !== choice.enabled || choice.picked && !previous.choice.picked) {
      previous.choice = choice
      previous.replaced.abort()
    }
    return previous.settled
  }
  const pending: PendingDraftCheckout = { choice, replaced: new AbortController(), settled: Promise.resolve().then(async () => {
    for (;;) {
      const selected = pending.choice
      const replaced = pending.replaced = new AbortController()
      const latest = () => selected === pending.choice
      try {
        const thread = await apply(selected, latest, replaced.signal)
        if (latest()) return thread
      } catch (error) {
        if (latest()) throw error
      }
    }
  }).finally(() => draftCheckoutChanges.delete(key)) }
  draftCheckoutChanges.set(key, pending)
  return pending.settled
}

/** Prepares the selected checkout while a window shows an empty local project thread. */
function prepareShownNewThread(ctx: HandlerContext, threadId: string): void {
  prepareNewThreadCheckout(ctx.mms, threadId)
}

/**
 * Starts making the worktree of an empty project thread whose new worktree is chosen, before its first message
 * (`prepareThreadWorkspace`): for a window of this computer showing it, or for another computer's person typing its
 * first message (`MmsRemoteBackend.createThread`, `prepare`). Whether it started.
 */
export function prepareNewThreadCheckout(mms: HandlerContext['mms'], threadId: string): boolean {
  const thread = mms.threads.getThread(threadId)
  if (!thread?.projectId || isThreadStarted(thread) || thread.archivedAt || thread.lineage || thread.runsOn || thread.native || thread.hidden || thread.scheduledJobId) return false
  const project = mms.projects.getProject(thread.projectId)
  const worktree = thread.worktreeEnabled ?? projectThreadChoices(project)?.worktreeEnabled ?? mms.settings.get().runs.newThreadWorktree
  if (!project?.path || !worktree || mms.orchestrator.isActiveTurnRunning(threadId)) return false
  try {
    mms.orchestrator.prepareNewThreadWorkspace({
      threadId, threadDirectory: mms.threads.getThreadDir(threadId), projectPath: project.path,
      startNote: () => uncommittedLeftBehindNote(project.path)
    })
    return true
  } catch (error) {
    console.warn('[worktree-prep] not started', { threadId, error: error instanceof Error ? error.message : String(error) })
    return false
  }
}

/** Remembers a person's pick in a thread for its project's next new thread (`Project.newThread`), and tells windows. */
function rememberPick(ctx: HandlerContext, threadId: string, choice: NewThreadChoice): void {
  const projectId = projectRememberingPick(ctx.connection, ctx.mms.threads.getThread(threadId), (id) => ctx.mms.projects.getProject(id))
  if (!projectId || !ctx.mms.projects.rememberNewThreadChoice(projectId, choice)) return
  ctx.emitEvent?.('projects.updated', { projects: ctx.mms.projects.listProjects() })
}

/**
 * A remembered model as a new thread in the project would store it, after the checks `threads.setModel` makes: the
 * instance exists and is on, is not retired or turned off for the project, and the model is not hidden. Throws otherwise.
 */
function usableProjectModel(ctx: HandlerContext, model: ModelOverride, projectId: string): ModelOverride {
  const override = ctx.mms.providerInstances.overrideFor(model)
  ctx.mms.harness?.resolveStored(override, { purpose: 'composer', scope: { kind: 'project', projectId } })
  return { ...override, ...(model.name && override.model === model.model ? { name: model.name } : {}) }
}

/**
 * A model a caller names (`threads.setModel`, `threads.create`), as it is stored. Unknown or disabled instances are
 * rejected before anything is stored, and so are hidden models and instances the project turned off.
 */
function namedModel(ctx: HandlerContext, model: unknown, projectId: string | undefined): ModelOverride {
  if (!isObject(model)) throw new DomainRpcError('invalid_params', 'model must be an object')
  const instanceId = asInstanceId(model.instanceId, 'model.instanceId')
  const modelId = asString(model.model, 'model.model', 512)
  const effort = asOptionalString(model.effort, 64)
  const override = ctx.mms.providerInstances.overrideFor({ instanceId, model: modelId, ...(effort ? { effort } : {}) })
  ctx.mms.harness?.resolveStored(override, { purpose: 'composer', scope: projectId ? { kind: 'project', projectId } : { kind: 'device' } })
  return override
}

/**
 * A mode a person picks for a new thread or a fork. Whether its model has it is checked where the thread is made
 * (`HarnessGateway.requirePermissionMode`).
 */
function namedMode(ctx: HandlerContext, raw: unknown): PermissionMode | undefined {
  if (raw === undefined) return undefined
  const mode = asString(raw, 'permissionMode', 32)
  if (!isPermissionMode(mode)) throw new DomainRpcError('invalid_params', `permissionMode must be one of ${PERMISSION_MODES.join(', ')}`)
  return mode
}

async function threadAnswerBot(ctx: HandlerContext, answer: NonNullable<ReturnType<typeof asThreadAnsweredAs>>) {
  const definition = () => {
    const bot = ctx.mms.threadAnswerBot(answer.botId)
    if (!bot) throw new DomainRpcError('bot_not_found', 'No bot with that id on this computer.')
    return bot
  }
  const { pick } = turnModelOf(definition().main, { lane: 'chat', trigger: { kind: 'manual' } })
  const resolved = await ctx.mms.botModels.resolve({ botId: answer.botId, pick, policy: REPRESENTATIVE_BOT_POLICY })
  const bot = definition()
  if ('problem' in resolved && pick) {
    const message = resolved.problem === 'pick_unavailable' && resolved.missed
      ? pickProblemText(resolved.missed)
      : "The bot's Talk model is unavailable."
    throw new DomainRpcError('invalid_params', message)
  }
  return {
    answeredAs: { ...answer, name: bot.name },
    model: 'selection' in resolved ? namedModel(ctx, resolved.selection, undefined) : undefined
  }
}

/**
 * With `ifRevision`, a change of a thread's model or permission mode applies only while the thread's
 * `settingsRevision` is still that one: any write since, by any route, refuses it with `thread_settings_changed` and
 * the thread's current values. Called right before the write with nothing awaited in between, so the check and the
 * write are one step of the daemon.
 */
function refuseStaleRevision(ctx: HandlerContext, threadId: string, ifRevision: unknown): number | undefined {
  if (ifRevision === undefined) return undefined
  if (typeof ifRevision !== 'number' || !Number.isSafeInteger(ifRevision) || ifRevision < 0)
    throw new DomainRpcError('invalid_params', 'ifRevision must be a whole number')
  // Read from disk: another process may have changed the thread since this daemon cached it. The write compares again
  // under the project's list lock (`updateThreadMeta` `ifRevision`), where it counts.
  const thread = ctx.mms.threads.threadOnDisk(threadId)
  if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  const revision = thread.settingsRevision ?? 0
  if (revision !== ifRevision)
    throw new DomainRpcError('thread_settings_changed', "This thread's model or permissions changed since it was read.", {
      threadId,
      revision,
      ...(thread.modelOverride ? { modelOverride: thread.modelOverride } : {}),
      ...(thread.permissionMode ? { permissionMode: thread.permissionMode } : {})
    })
  return ifRevision
}

/**
 * The model and mode a send bound with `expect` runs with, after checking that they are still what the thread runs: its
 * permission mode (its own, else the profile's default), its model (its own,
 * else the profile's last-used one) and, when given, its settings revision. Anything else is refused with
 * `thread_settings_changed` and the current values; nothing runs. Synchronous: the engine runs it again inside its admission,
 * under the thread's lock, right before the run is committed. The guarantee comes from what the turn is then given: it
 * is pinned to the compared model and capped at the compared mode, so a later change can only narrow it.
 *
 * A thread that hasn't started (`permissionModeSettled`) has no mode to compare: this message chooses it (`chosenMode`),
 * and the send writes it to the thread once the message is admitted. `picked`: it isn't the one the thread would have had.
 */
function boundTurnSettings(ctx: HandlerContext, threadId: string, raw: unknown): { permissionMode: PermissionMode; chosenMode?: PermissionMode; picked?: boolean; model?: ModelOverride } {
  if (!isObject(raw)) throw new DomainRpcError('invalid_params', 'expect must be an object')
  rejectUnknownKeys(raw, ['model', 'permissionMode', 'settingsRevision'])
  const mode = asString(raw.permissionMode, 'expect.permissionMode', 32)
  if (!isPermissionMode(mode)) throw new DomainRpcError('invalid_params', `expect.permissionMode must be one of ${PERMISSION_MODES.join(', ')}`)
  const revision = raw.settingsRevision
  if (revision !== undefined && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0))
    throw new DomainRpcError('invalid_params', 'expect.settingsRevision must be a whole number')
  let expectedModel: ModelOverride | undefined
  if (raw.model !== undefined && raw.model !== null) {
    if (!isObject(raw.model)) throw new DomainRpcError('invalid_params', 'expect.model must be an object')
    const instanceId = asInstanceId(raw.model.instanceId, 'expect.model.instanceId')
    const model = asString(raw.model.model, 'expect.model.model', 512)
    const effort = asOptionalString(raw.model.effort, 64)
    expectedModel = storedSelection(ctx, { instanceId, llmProvider: '', model, ...(effort ? { effort } : {}) })
  }
  // Read from disk each time, the admission's check included: another process may have changed the thread since this
  // daemon cached it.
  const thread = ctx.mms.threads.threadOnDisk(threadId)
  if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  const settings = ctx.mms.settings.get()
  const chosenMode = permissionModeSettled(thread) ? undefined : mode
  const runsIn = chosenMode ?? thread.permissionMode ?? normalizePermissionMode(settings.permissions?.defaultMode)
  const runsOnRaw = thread.modelOverride ?? lastUsedChatModel(settings)
  const runsOn = runsOnRaw ? storedSelection(ctx, runsOnRaw) : undefined
  const currentRevision = thread.settingsRevision ?? 0
  const changed =
    runsIn !== mode ||
    (revision !== undefined && revision !== currentRevision) ||
    (expectedModel !== undefined && !sameSelection(expectedModel, runsOn))
  if (changed)
    throw new DomainRpcError('thread_settings_changed', "This thread's model or permissions changed since they were shown.", {
      threadId,
      revision: currentRevision,
      permissionMode: runsIn,
      ...(runsOn ? { modelOverride: runsOn } : {})
    })
  if (chosenMode) ctx.mms.orchestrator.requirePermissionMode(threadId, runsOn, chosenMode)
  const given = thread.permissionMode ?? normalizePermissionMode(settings.permissions?.defaultMode)
  const picked = chosenMode !== undefined && chosenMode !== (ctx.mms.harness?.fitPermissionMode(runsOn?.instanceId, given) ?? given)
  return { permissionMode: mode, ...(chosenMode ? { chosenMode } : {}), ...(picked ? { picked } : {}), ...(runsOn ? { model: runsOn } : {}) }
}

/** Which of a new thread's named values the person picked (`threads.create` `picked`), from a list of field names. */
function pickedFields(raw: unknown): Set<'model' | 'permissionMode' | 'worktreeEnabled'> {
  if (raw === undefined) return new Set()
  if (!Array.isArray(raw) || raw.some((field) => field !== 'model' && field !== 'permissionMode' && field !== 'worktreeEnabled'))
    throw new DomainRpcError('invalid_params', 'picked must list model, permissionMode or worktreeEnabled')
  return new Set(raw as Array<'model' | 'permissionMode' | 'worktreeEnabled'>)
}

/**
 * A model as a thread stores it when it is named (`namedModel`, `threads.create`): the same resolution of its instance and
 * level, so a model compared with a stored one is read the same way. One that resolution refuses (an instance turned off
 * since) is read as a stored selection is, and then simply differs.
 */
function storedSelection(ctx: HandlerContext, model: ModelOverride): ModelOverride {
  try {
    return ctx.mms.providerInstances.overrideFor(model)
  } catch {
    return ctx.mms.providerInstances.normalize(model)
  }
}

/** The same instance, model and level. */
function sameSelection(a: ModelOverride, b: ModelOverride | undefined): boolean {
  return Boolean(b) && (a.instanceId ?? '') === (b!.instanceId ?? '') && a.model === b!.model && (a.effort ?? '') === (b!.effort ?? '')
}

/** Whether `check` passes without throwing. */
function canUse(check: () => unknown): boolean {
  try {
    check()
    return true
  } catch {
    return false
  }
}

/**
 * A person at a Mousse window on this computer, or at another of the user's computers (a routed
 * call). Both are the user acting for themselves; the second keeps its computer in `bridgeCaller`.
 */
function isPerson(connection: HandlerContext['connection']): boolean {
  return connection?.clientType === 'gui' || connection?.clientType === 'bridge'
}

/**
 * A person who writes in a thread an agent or one of their bots keeps out of the sidebar (`Thread.hidden`) is following
 * it now, so it shows there again. Only a person's message from a window: an agent's or a bot's (thread_send, which reaches the
 * orchestrator without a window's connection) leaves it hidden.
 */
function showWrittenThread(ctx: HandlerContext, threadId: string): void {
  if (!isPerson(ctx.connection)) return
  const thread = ctx.mms.threads.getThread(threadId)
  if (!thread || (!thread.hidden && !thread.hide)) return
  ctx.mms.threads.setThreadHide(threadId, null, { clearBotHidden: true })
  ctx.mms.threadHide?.reschedule()
  ctx.emitEvent?.('threads.updated', { threads: ctx.mms.threads.listAllThreadsVersioned().threads })
}

/** Browser authority uses the authenticated ingress, never a caller's source label. */
function admittedChatSource(ctx: HandlerContext, fallback: string): string {
  if (!ctx.connection) return fallback === 'gui' || fallback === 'cli' ? 'internal' : fallback
  // A person on another computer sends as a person (`gui`); the computer is kept in `sentFrom`.
  return isPerson(ctx.connection) ? 'gui' : ctx.connection.clientType === 'cli' ? 'cli' : 'internal'
}

/** The computer a routed call came from, for messages it sends. */
function sentFromOf(ctx: HandlerContext): { node: string } | undefined {
  const caller = ctx.connection?.bridgeCaller
  return caller ? { node: caller.node } : undefined
}

/** Only the authenticated local GUI and CLI connections can stamp local sends. */
function turnSenderOf(ctx: HandlerContext): TurnSender {
  const starter = starterOfCaller(ctx.connection)
  const sentFrom = sentFromOf(ctx)
  if (sentFrom) return { starter, sentFrom }
  return connectionIsLocal(ctx.connection) ? { starter, localSender: true } : { starter }
}

/** Records on the thread that its latest message came from another computer (a routed call), without moving it in the sidebar. */
function noteSentFrom(ctx: HandlerContext, threadId: string): void {
  const sentFrom = sentFromOf(ctx)
  if (!sentFrom) return
  try {
    ctx.mms.threads.updateThreadMeta(threadId, { sentFrom }, { touch: false })
  } catch {
    // The message is already queued; a note that cannot be written is not a reason to refuse it.
  }
}

/** Speech providers are changed on this computer, or by a person on another one that has Full here (a routed call). */
function requireSpeechOwner(ctx: HandlerContext): void {
  if (!connectionIsLocal(ctx.connection) && !ctx.connection?.bridgeCaller) throw new DomainRpcError('forbidden', 'Speech providers are managed in Settings, Speech.')
}

/**
 * Who a protocol request answers a question as: always the user, through the client the request
 * came in on (a request with no connection of its own arrives over the Bridge). An agent answers
 * only through its own tools, which name it.
 */
function questionAnswerer(ctx: HandlerContext): Answerer {
  if (!ctx.connection) return { kind: 'user', via: 'bridge' }
  const caller = ctx.connection.bridgeCaller
  if (caller) return { kind: 'user', via: 'bridge', node: caller.node }
  return { kind: 'user', via: ctx.connection.clientType === 'gui' ? 'gui' : ctx.connection.clientType === 'cli' ? 'cli' : 'internal' }
}

/** Messages `thread.messages` returns when the caller names no limit, and the most it will. */
const MESSAGES_PAGE_DEFAULT = 100
const MESSAGES_PAGE_MAX = 500
/** The most messages a `thread.snapshot` with `newest` returns. */
const SNAPSHOT_NEWEST_MAX = 2000

function isMergeMethod(value: unknown): value is PullRequestMergeMethod {
  return value === 'merge' || value === 'squash' || value === 'rebase'
}

function rejectUnknownKeys(p: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(p)) if (!allowed.includes(key)) throw new DomainRpcError('invalid_params', `${key} is not allowed`)
}

/**
 * SPEC §16.3 review confirmation: the digest of the plan the review response returned. The bare
 * `reviewed: true` of earlier versions confirmed no particular diff and is refused.
 */
function asReviewedDiffSha(p: Record<string, unknown>): string | undefined {
  if (p.reviewed !== undefined)
    throw new DomainRpcError('invalid_params', 'reviewed is replaced by reviewedDiffSha: pass the diffSha of the review you confirm')
  const sha = asOptionalString(p.reviewedDiffSha, 64)
  if (sha !== undefined && !/^[0-9a-f]{64}$/.test(sha)) throw new DomainRpcError('invalid_params', 'reviewedDiffSha must be a SHA-256 hex digest')
  return sha
}

/** An idempotency key, when given, is a non-empty string of at most 128 characters (SPEC §6). */
function asOptionalClientRequestId(value: unknown): string | undefined {
  const id = asOptionalString(value, 128)
  if (id !== undefined && id.length < 1) throw new DomainRpcError('invalid_params', 'clientRequestId must be a non-empty string')
  return id
}

function asOptionalSendAwaitMode(value: unknown): 'turn' | 'ack' {
  if (value === undefined) return 'turn'
  if (value === 'turn' || value === 'ack') return value
  throw new Error("await must be 'turn' or 'ack'")
}

/** Engine refusals (SPEC §16) become protocol errors whose code is the refusal reason. */
async function asRpcRejection<T>(run: () => Promise<T> | T): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof CommandRejection) throw new DomainRpcError(error.reason, error.message)
    throw error
  }
}

/**
 * A change to the queue that failed because the queue or the run is not as the caller expects (the conflict's code,
 * with the ids to read again), or because the message cannot be changed that way (a message a turn started, a workflow
 * command): the reason reaches the client instead of a generic failure.
 */
function queueRpc<T>(run: () => T): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof QueueConflictError) throw new DomainRpcError(error.code, error.message, error.details)
    if (error instanceof QueueValidationError) throw new DomainRpcError('queue_change_refused', error.message)
    throw error
  }
}

/**
 * A visible message the person sent to start a turn. The answers to an agent's questions are stored as user messages
 * (`questionAnswers`) but shown as a step of the agent's turn, so Undo never names one as the turn's prompt.
 */
function isTurnPrompt(message: ChatMessage): boolean {
  return message.role === 'user' && !message.hidden && !message.questionAnswers?.length
}

/**
 * SPEC §16.3 restore gate for a file-restoring action: refuses (`workspace_shared`) unless the thread owns its worktree
 * and no other thread's worktree or live working directory overlaps it (the other threads' workspaces are listed once
 * per evaluation, and only when ownership holds).
 */
function restoreGate(ctx: HandlerContext, threadId: string, workspace: ThreadWorkspaceMetadata): void {
  const decision = evaluateRestore({
    threadId,
    caps: ctx.mms.orchestrator.capabilitiesForThread(threadId),
    metadata: workspace,
    others: () => [
      ...worktreeClaims(ctx.mms.threads.listAllThreads().filter((thread) => thread.id !== threadId).flatMap((thread) => {
        try {
          return [{ threadId: thread.id, threadDirectory: ctx.mms.threads.getThreadDir(thread.id) }]
        } catch {
          return []
        }
      })),
      ...ctx.mms.orchestrator.liveWorkspaceClaims(threadId)
    ]
  })
  if (decision.action === 'refuse') throw new DomainRpcError(decision.reason, decision.message, { conflicts: decision.conflicts })
}

/**
 * SPEC §16.3: an undo or revert is its own run on the thread (`source: 'undo' | 'revert'`). `gate`
 * runs under the thread's mutex right before the run is created, so no other run starts between
 * the restore-safety check and the restore. `outcome` is recorded on the completed run.
 */
async function localActionRun<T>(
  ctx: HandlerContext,
  threadId: string,
  source: 'undo' | 'revert' | 'clear' | 'compact',
  action: () => Promise<T>,
  options: { gate?: () => void; outcome?: RunOutcome } = {}
): Promise<{ runId: string; result: T }> {
  const busy = new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.')
  if (ctx.mms.runEngine.getActiveRun(threadId)) throw busy
  try {
    return await ctx.mms.runEngine.runLocalAction({ threadId, source, starter: starterOfCaller(ctx.connection) }, action, options)
  } catch (error) {
    if (error instanceof CommandRejection && error.reason === 'thread_busy') throw busy
    throw error
  }
}

/**
 * SPEC §16.3: an undo or revert of files. Asked without a digest, it answers what it would do to the files now, with no
 * run; the caller confirms by passing that review's digest back. It runs at once when it would change no file.
 * `restore` runs the action only while its plan has the digest it is given.
 */
async function reviewedRestore<T>(
  ctx: HandlerContext,
  input: { threadId: string; workspace: ThreadWorkspaceMetadata; source: 'undo' | 'revert'; reviewedDiffSha: string | undefined; outcome?: RunOutcome },
  restore: (reviewedDiffSha: string) => Promise<T>
): Promise<{ runId: string; result: T } | RestoreReview> {
  await refuseWhileAgentWorks(input.workspace.worktreePath)
  const gate = () => restoreGate(ctx, input.threadId, input.workspace)
  const reviewOf = (error: unknown): RestoreReview => {
    if (error instanceof RestoreReviewRequired) return error.review
    throw error
  }
  let reviewed = input.reviewedDiffSha
  if (reviewed === undefined) {
    if (ctx.mms.runEngine.getActiveRun(input.threadId)) throw new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.')
    gate()
    // No plan has an empty digest, so this only answers with the plan.
    const review = await restore('').then(() => { throw new Error('A restore ran without its plan.') }, reviewOf)
    if (review.files.length) return review
    reviewed = review.diffSha
  }
  const confirmed = reviewed
  return localActionRun(ctx, input.threadId, input.source, () => restore(confirmed), { gate, outcome: input.outcome }).catch(reviewOf)
}

/** Run-targeted stop/steer (SPEC §6): `ignored` is a valid answer, not an error. */
function runCommandResponse(result: CommandResult, runId: string): { ok: boolean; ignored: boolean; reason?: string; runId: string; followUp?: true } {
  return {
    ok: result.status === 'accepted',
    ignored: result.status === 'ignored',
    ...(result.status !== 'accepted' ? { reason: result.reason } : {}),
    // A steer that came after the run's answer was complete: it runs as the thread's next turn.
    ...(result.status === 'accepted' && result.followUp ? { followUp: true as const } : {}),
    runId
  }
}

async function prepareChatInput(ctx: HandlerContext, threadId: string, input: OrchestratorSendRequest, raw: Record<string, unknown>): Promise<OrchestratorSendInput> {
  if (Object.hasOwn(raw, 'workflowInvocationId')) throw new DomainRpcError('invalid_params', 'Workflow receipt references are server-owned')
  const bridge = ctx.mms.platform?.workflowChat
  if (!bridge || !ctx.connection) return buildSendInput(input.content, input.mode, input.images)
  // A workflow typed on a thread runs under that thread's mode (#338).
  const prepared = await bridge.prepare(threadId, { ...input, requestId: asOptionalString(raw.requestId, 64) }, isPerson(ctx.connection) ? 'gui' : 'cli',
    starterOfCaller(ctx.connection))
  if (prepared.workflowInvocationId) {
    // A /workflow command typed on another computer is refused (the receipt written while preparing has no effects);
    // the owner's own windows run it.
    if (ctx.connection.bridgeCaller) throw new DomainRpcError('workflow_not_available_remotely', 'Workflows cannot be started from another computer yet. Run the workflow on the computer that runs this thread.')
    if (!ctx.connection.capabilities.has(WORKFLOW_RUN_CAPABILITY)) throw new DomainRpcError('capability_required', 'This connection cannot execute workflow commands')
    return prepared
  }
  return buildSendInput(prepared.content, prepared.mode, prepared.images)
}

function threadLookupContext(ctx: HandlerContext, params: Record<string, unknown>) {
  const threadId = asString(params.threadId, 'threadId', 256)
  const thread = ctx.mms.threads.getThread(threadId)
  if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  const threadDirectory = ctx.mms.threads.getThreadDir(threadId)
  const projectPath = resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId)
  const expectedGeneration = asOptionalBoundedInt(params.expectedJournalGeneration, 'expectedJournalGeneration', { min: 0, max: Number.MAX_SAFE_INTEGER })
  // The operation journal is the authority for optimistic concurrency. A data
  // generation can legitimately lag a just-completed Git/action mutation.
  const currentGeneration = new ThreadJournal(threadDirectory).latestSequence()
  if (expectedGeneration !== undefined && expectedGeneration !== currentGeneration) {
    throw new StaleThreadActionRevisionError(currentGeneration)
  }
  return { threadId, thread, threadDirectory, projectPath, currentGeneration }
}

const THREAD_BUSY_TEXT = 'The current turn is still running. Try again once it finishes.'

/** Another holder of the thread's execution lease (a turn, a sweep) refused this action after its wait. */
function isLeaseBusy(error: unknown): boolean {
  return error instanceof LeaseBusyError
}

/** Recovery and Abort wait for no turn: a running one is said at once, instead of after the lease wait times out. */
function assertNoRunningTurn(ctx: HandlerContext, threadId: string): void {
  if (ctx.mms.orchestrator.isTurnActive(threadId)) throw new DomainRpcError('thread_busy', THREAD_BUSY_TEXT)
}

function threadOperationContext(ctx: HandlerContext, params: Record<string, unknown>) {
  const lookup = threadLookupContext(ctx, params)
  if (!lookup.projectPath) throw new DomainRpcError('thread_has_no_folder', `Thread has no project workspace: ${lookup.threadId}`, { threadId: lookup.threadId })
  return { ...lookup, projectPath: lookup.projectPath }
}

interface ConversationStateSnapshot {
  schemaVersion: 2
  messages: ChatMessage[]
}

function conversationStatePath(threadDirectory: string, branchId: string): string {
  return join(threadDirectory, 'conversation-contexts', `${encodeURIComponent(branchId)}.json`)
}

/**
 * The versions of each edited prompt the conversation now shows. Editing a prompt makes a branch that starts before
 * its turn (`at: 'start'`), whose first turn is the edited prompt; editing that one again is a version of the same
 * prompt. So each prompt's versions are the branch its first version ran on and every edit of it, at any depth, in
 * the order they were made. A version is shown on the active branch's own prompt: the first version's turn on the
 * branch it ran on, or an edit's first turn. An edit with no turn yet (never sent) shows nowhere.
 */
export function promptVersionsOf(
  branches: readonly import('../../shared/threadActions').ConversationBranch[],
  actions: readonly ThreadAction[],
  activeBranchId: string
): Array<{ turnId: string; versions: string[]; current: number }> {
  const edits = branches.filter((branch) => branch.at === 'start' && branch.parentTurnId && branch.lifecycle !== 'tombstoned')
  // Turns a prompt started: not the records of the person's own changes made between turns (`actor: user`).
  const prompts = actions.filter((action) => action.actor?.kind !== 'user' && action.conversationStartBoundary)
  const firstTurnOf = (branchId: string) => prompts.find((action) => action.conversationBranchId === branchId)?.turnId
  const branchOfTurn = (turnId: string) => prompts.find((action) => action.turnId === turnId)?.conversationBranchId
  // The first version's turn of the prompt `turnId` is a version of: up through the edits whose first turn it is.
  const rootOf = (turnId: string): string => {
    let root = turnId
    for (let depth = 0; depth < edits.length; depth += 1) {
      const branch = edits.find((edit) => edit.id === branchOfTurn(root))
      if (!branch || firstTurnOf(branch.id) !== root) break
      root = branch.parentTurnId!
    }
    return root
  }
  const groups = new Map<string, string[]>()
  for (const edit of [...edits].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const root = rootOf(edit.parentTurnId!)
    const original = branchOfTurn(root)
    if (!original) continue
    const versions = groups.get(root) ?? [original]
    versions.push(edit.id)
    groups.set(root, versions)
  }
  const shown: Array<{ turnId: string; versions: string[]; current: number }> = []
  for (const [root, versions] of groups) {
    const current = versions.indexOf(activeBranchId)
    if (current < 0) continue
    const onBranch = current === 0 ? root : firstTurnOf(activeBranchId)
    if (onBranch) shown.push({ turnId: onBranch, versions, current })
  }
  return shown
}

/** Finishes a branch switch that stopped (a crash), so a new switch or edit can go ahead after it, never before. */
async function recoverBranchSwitch(ctx: HandlerContext, threadId: string, threadDirectory: string, workspacePath: string): Promise<void> {
  await new ConversationBranchService(threadDirectory).recoverPending(workspacePath, (branch) => {
    const state = loadConversationState(threadDirectory, branch.id)
    ctx.mms.orchestrator.replaceConversationState(threadId, state.messages)
  })
}

/** Refuses a change of conversation history (a branch made or switched to) while the thread's turn or queue is busy. */
function assertHistoryIdle(ctx: HandlerContext, threadId: string): void {
  if (ctx.mms.orchestrator.isConversationHistoryBusy(threadId)) throw new DomainRpcError('thread_busy', 'Wait for the current turn to finish.')
}

function saveConversationState(
  ctx: HandlerContext,
  threadId: string,
  threadDirectory: string,
  branchId: string,
  options: { presentationEnd?: number; boundary?: import('../../shared/threadActions').ConversationBoundary } = {}
): void {
  const messages = ctx.mms.orchestrator.getMessagesForPersistence(threadId)
  const sliced = structuredClone(messages.slice(0, options.presentationEnd ?? messages.length))
  const snapshot: ConversationStateSnapshot = {
    schemaVersion: 2,
    messages: sliced
  }
  const directory = join(threadDirectory, 'conversation-contexts')
  mkdirSync(directory, { recursive: true })
  atomicWriteJsonSync(conversationStatePath(threadDirectory, branchId), snapshot)
}

function loadConversationState(threadDirectory: string, branchId: string): ConversationStateSnapshot {
  const path = conversationStatePath(threadDirectory, branchId)
  if (!existsSync(path)) throw new Error(`Conversation context snapshot is unavailable: ${branchId}`)
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<ConversationStateSnapshot>
  if ((parsed.schemaVersion !== 2 && parsed.schemaVersion !== 1) || !Array.isArray(parsed.messages)) {
    throw new Error(`Conversation context snapshot is corrupt: ${branchId}`)
  }
  return { schemaVersion: 2, messages: parsed.messages }
}

/** Resolve only daemon-known project or ready thread-worktree roots; never accept a caller cwd. */
function projectRootContext(ctx: HandlerContext, params: Record<string, unknown>): string {
  const threadId = asOptionalString(params.threadId, 256)
  const projectId = asOptionalString(params.projectId, 256)
  if (threadId && projectId) throw new Error('Specify either threadId or projectId, not both')
  if (threadId) {
    const projectPath = resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId)
    if (!projectPath) throw new Error(`Thread has no project workspace: ${threadId}`)
    const manager = new ThreadWorkspaceManager(ctx.mms.threads.getThreadDir(threadId))
    const stored = manager.load()
    const workspace = stored?.prepared ? undefined : stored
    if (workspace && workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', `Task workspace is ${workspace.lifecycle}; recovery is required.`)
    return workspace ? manager.workingFolder(projectPath, workspace) : projectPath
  }
  if (!projectId) throw new Error('projectId or threadId is required')
  const project = ctx.mms.projects.getProject(projectId)
  if (!project) throw new DomainRpcError('project_not_found', 'Project not found', { projectId })
  return project.path
}

/** Only a Mousse window on this computer browses and saves files the way the Files panel does. */
function isLocalWindow(ctx: HandlerContext): boolean {
  return ctx.connection?.clientType === 'gui'
}

/**
 * A theme's wallpaper images (`WallpaperStore`), for a Mousse window on this computer only: the import takes a path the
 * window's main process got from the file dialog (a network share is allowed there, never for an agent), or the bytes
 * of a theme file's wallpaper; read and saveCopy carry the display copies windows make. A call made for one profile
 * is refused once the window is bound to another (`expectedProfileId`).
 */
async function wallpaperCall(ctx: HandlerContext, method: string, params: unknown): Promise<unknown> {
  if (!isLocalWindow(ctx)) throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer reads or sets wallpapers')
  const p = isObject(params) ? params : {}
  const expectedProfileId = asOptionalString(p.expectedProfileId, 256)
  if (expectedProfileId && expectedProfileId !== ctx.mms.profileId) throw new DomainRpcError('profile_mismatch', 'Profile changed; the wallpaper call was not made')
  const store = ctx.mms.wallpapers
  const bytes = (field: string): Buffer => {
    const text = p[field]
    if (typeof text !== 'string' || !text || text.length > WALLPAPER_UPLOAD_MAX_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text))
      throw new DomainRpcError('invalid_params', `${field} must be base64 of at most ${WALLPAPER_UPLOAD_MAX_BYTES} bytes`)
    return Buffer.from(text, 'base64')
  }
  const refused = (error: unknown): never => {
    if (error instanceof WallpaperRefused) throw new DomainRpcError('invalid_params', error.message)
    throw error
  }
  switch (method) {
    case 'appearance.wallpaperImport': {
      const path = asString(p.path, 'path', 4096)
      return { wallpaper: await store.importFile(path, { network: true }).catch(refused) }
    }
    case 'appearance.wallpaperImportBytes':
      return { wallpaper: await store.importBytes(bytes('dataBase64')).catch(refused) }
    case 'appearance.wallpaperRead': {
      const id = asString(p.id, 'id', 64)
      const bucket = p.bucket === undefined || p.bucket === null ? undefined : p.bucket
      if (bucket !== undefined && !isWallpaperBucket(bucket)) throw new DomainRpcError('invalid_params', 'bucket must be 1920, 2560 or 3840')
      const offset = asOptionalBoundedInt(p.offset, 'offset', { min: 0, max: WALLPAPER_MAX_BYTES }) ?? 0
      const length = asOptionalBoundedInt(p.length, 'length', { min: 1, max: WALLPAPER_PIECE_MAX_BYTES }) ?? WALLPAPER_PIECE_MAX_BYTES
      const piece = await store.read(id, bucket, offset, length)
      return piece ? { type: piece.type, size: piece.size, offset: piece.offset, data: piece.data.toString('base64') } : { missing: true }
    }
    case 'appearance.wallpaperSaveCopy': {
      const id = asString(p.id, 'id', 64)
      if (!isWallpaperBucket(p.bucket)) throw new DomainRpcError('invalid_params', 'bucket must be 1920, 2560 or 3840')
      return { saved: await store.saveCopy(id, p.bucket, bytes('dataBase64'), { replace: p.replace === true }) }
    }
  }
  throw new DomainRpcError('method_not_allowed', method)
}

/** The words a reply shows: its text, and the text between the applets of a reply that has them. */
function replyTexts(message: ChatMessage): string[] {
  const texts = [message.content]
  for (const part of message.presentationParts ?? []) if (part.type === 'text') texts.push(part.text)
  return texts
}

/** A web address in a message's text; what follows it in prose or Markdown (`.`, `)`, `]`, `*`) is cut off after. */
const MESSAGE_URL = /https?:\/\/[^\s<>"'`]+/gi
const URL_TAIL = /[.,;:!?)\]}*_>]+$/

/**
 * Whether a message of the thread links the pull request or issue, in its text or a text part: an address there that
 * parses (`parseRepositoryPage`, as the window parses the link it opens) to the same host, `owner/repo` (any case) and
 * number. A page or comment of it counts; an address whose normalized path names another number does not. The host
 * numbers both together and sends an issue's address on to the pull request of that number, so either address names it. A
 * routed `pullRequests.view` or `issues.view` reads only such a one with this computer's GitHub login, so another
 * computer reads nothing through it that the thread does not already point at.
 */
async function threadLinksNumber(ctx: HandlerContext, threadId: string, identity: PullRequestIdentity): Promise<boolean> {
  await ctx.mms.threads.warmThread?.(threadId).catch(() => undefined)
  const host = identity.host.toLowerCase()
  const nameWithOwner = identity.nameWithOwner.toLowerCase()
  const names = (text: string) => [...text.matchAll(MESSAGE_URL)].some(([candidate]) => {
    const parsed = parseRepositoryPage(candidate.replace(URL_TAIL, ''))
    return parsed?.host === host && parsed.nameWithOwner.toLowerCase() === nameWithOwner && parsed.number === identity.number
  })
  return ctx.mms.orchestrator.getMessages(threadId).some((message) => replyTexts(message).some(names))
}

/**
 * A piece (`offset`, `length`) of the picture from the web at `address`, fetched and kept for this thread by this
 * service. The caller has proved that something the thread shows names that address as a picture.
 */
async function threadWebPicture(ctx: HandlerContext, threadId: string, address: string, p: Record<string, unknown>): Promise<{ mimeType: string; size: number; offset: number; data: string }> {
  const offset = asOptionalBoundedInt(p.offset, 'offset', { min: 0, max: REPLY_IMAGE_MAX_BYTES }) ?? 0
  const length = asOptionalBoundedInt(p.length, 'length', { min: 1, max: FILE_ASSET_PIECE_BYTES }) ?? FILE_ASSET_PIECE_BYTES
  let kept
  try {
    kept = await ctx.mms.webPictures.get({ kind: 'thread', id: threadId }, address)
  } catch (error) {
    if (error instanceof WebPictureError) throw new DomainRpcError('web_picture_failed', error.message, { reason: `web_${error.code}` })
    throw error
  }
  if (offset > kept.size) throw new DomainRpcError('invalid_params', 'offset is outside the picture.')
  const piece = await ctx.mms.webPictures.readPiece(kept, offset, length)
  return { mimeType: piece.mimeType, size: piece.size, offset, data: piece.data.toString('base64') }
}

/**
 * A thread's stored reply (an assistant message), from the loaded session or else from the thread's database; refused
 * for a thread that is not (or no longer) there. Undefined for a message that is gone or is not a reply.
 */
async function replyOf(ctx: HandlerContext, threadId: string, messageId: string): Promise<ChatMessage | undefined> {
  if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  const message = !ctx.mms.orchestrator.hasSession(threadId)
    ? await ctx.mms.threads.readMessage(threadId, messageId)
    : ctx.mms.orchestrator.getMessages(threadId).find((item) => item.id === messageId)
  return message?.role === 'assistant' ? message : undefined
}

/**
 * Runs a file call for a caller. The Files panel shows the reason a file cannot be opened or saved (too large,
 * no preview for its type, outside the folder, no longer there), so a window of this computer, and the same
 * panel on another of the user's computers, get the call's own message; any other caller keeps the daemon's
 * general error for what it did not expect.
 */
async function fileCall<T>(ctx: HandlerContext, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (rejected) {
    const error = refusedPath(rejected)
    if (!isPerson(ctx.connection) || error instanceof DomainRpcError || error instanceof AppError) throw error
    throw new DomainRpcError('file_unavailable', error instanceof Error ? error.message : String(error))
  }
}

/**
 * The folder the Files panel shows for a thread or project of this computer's own window:
 * - a thread's ready worktree, which wins over the primary checkout (one that cannot be used now is refused);
 * - else the project folder (the named project, or the thread's own);
 * - else the home folder, for an existing thread without a project and for a window with nothing selected.
 * A thread or project that is named but unknown is refused (`thread_not_found`, `project_not_found`).
 * Never provisions or restores a worktree itself; the calls that use the folder restore a retired one first.
 */
async function localFilesRoot(ctx: HandlerContext, params: Record<string, unknown>): Promise<string> {
  const threadId = asOptionalString(params.threadId, 256)
  const projectId = asOptionalString(params.projectId, 256)
  // A thread or project that is named but unknown is refused, never answered with the home folder.
  if (threadId && !ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  if (projectId && !ctx.mms.projects.getProject(projectId)) throw new DomainRpcError('project_not_found', 'Project not found', { projectId })
  const threadProject = threadId ? resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId) : undefined
  if (threadId && threadProject) {
    const directory = ctx.mms.threads.getThreadDir(threadId)
    const manager = new ThreadWorkspaceManager(directory)
    const stored = manager.load()
    if (stored?.prepared) return threadProject
    // A worktree in a worktree folder the person chose is never stood in for by the project folder: while its drive is
    // not connected the panel says so, and a save can never land in the person's own checkout instead.
    const chosen = stored && !isProjectFolderWorkspace(stored) && chosenFolderHolding(stored.worktreePath)
    if (chosen) await assertWorktreeFolderConnected(stored!.worktreePath)
    // The end of every turn records its files under the thread's lease: the worktree is there meanwhile.
    const inFlight = liveCheckpointTest(directory)
    const verified = stored ? await manager.verify(stored, { inFlight }) : undefined
    // A ready workspace's folder, as `executionContext` names it; without a record there is none to use.
    if (verified?.lifecycle === 'ready') return manager.workingFolder(threadProject, verified)
    // A worktree that is still there but cannot be used now is refused, never stood in for by the project folder. Only
    // one that was removed or emptied by someone else is, as for a turn (`WorkspaceResolver`).
    const unusable = verified && verified.lifecycle !== 'provisioning' && !isProjectFolderWorkspace(verified) &&
      (await manager.ownOperationUnfinished(verified, inFlight) || !('problem' in await worktreeRegistrationOf(verified.worktreePath)))
    if (chosen || unusable) throw new DomainRpcError('workspace_not_ready', `Task workspace is ${verified?.lifecycle ?? 'missing'}; recovery is required.`)
  }
  if (projectId) return ctx.mms.projects.getProject(projectId)!.path
  return threadProject ?? homedir()
}

/**
 * The folder a `files.list`, `files.read` or `files.readAsset` call works in. A worktree that a storage rule retired
 * comes back first, as for every read of a thread. A window of this computer then gets the Files panel's folder;
 * every other caller gets exactly the thread's or project's own folder.
 */
async function filesRootContext(ctx: HandlerContext, params: Record<string, unknown>): Promise<string> {
  await materializeRequestedWorkspace(ctx, params)
  return isLocalWindow(ctx) ? await localFilesRoot(ctx, params) : projectRootContext(ctx, params)
}

/**
 * The file a `files.read` or `files.save` call names: the real path of its folder, and its path in there. A `folder` the
 * caller sends back from the read that opened the file must still be the one the thread works in.
 */
async function openedFile(ctx: HandlerContext, params: Record<string, unknown>, browsedRoot: string | undefined): Promise<{ root: string; folder: string; path: string }> {
  const root = browsedRoot ?? await filesRootContext(ctx, params)
  const folder = await realpathNative(root)
  const opened = asOptionalString(params.folder, 4096)
  if (opened !== undefined && !samePath(opened, folder)) {
    throw new DomainRpcError('file_folder_changed', browsedRoot
      ? 'This folder now leads somewhere else than when this file was opened.'
      : 'This thread now works in another folder than the one this file was opened from.')
  }
  // Held inside the folder as the window spells it (a tab names its file by that path); used at its real path.
  return { root, folder, path: requiredContainedPath(ctx, root, params.path, 'read', params.contained === true) }
}

/**
 * Runs a person's save of the file at `path`. A file an agent of the thread handed over there, which still opens there,
 * opens as they saved it from now on (`HandedFile.edited`), not as the copy kept of it.
 */
async function saveHandedFile<T>(ctx: HandlerContext, threadId: string | undefined, path: string, save: () => Promise<T>): Promise<T> {
  if (!threadId || !isPerson(ctx.connection) || ctx.routedAgent) return await save()
  const real = await realpathNative(path).catch(() => path)
  await ctx.mms.threads.warmThread?.(threadId).catch(() => undefined)
  const handed = ctx.mms.orchestrator.getMessages(threadId).flatMap((message) => handedFilesOf(message.handedFiles)).filter((file) => file.realPath === real)
  const now = await Promise.all(handed.map((file) => handedFileNow(file, ctx.mms.threads.getThreadDir(threadId))))
  const ids = new Set(handed.filter((file, index) => now[index]!.path === file.path).map((file) => file.id))
  const saved = await save()
  if (ids.size) try {
    const { size, mtime } = await stat(real)
    ctx.mms.orchestrator.noteHandedFilesEdited(threadId, ids, { size, modifiedAt: mtime.toISOString() })
  } catch (error) {
    // The file is saved, whatever the reply says of it.
    console.warn("a person's save of a handed file could not be noted", { threadId, error: error instanceof Error ? error.message : String(error) })
  }
  return saved
}

/** The calls that take a browsed folder (`root`). */
const BROWSED_ROOT_METHODS = new Set(['files.list', 'files.read', 'files.readAsset', 'files.save'])

/**
 * The folder the Files panel of this computer's window browses instead of the thread's (`root`), or undefined
 * when the call names none. Only such a window may name one, never another computer, a phone, the CLI or an
 * agent; the rules for the path are in `files/browsedRoot.ts`. The path guard still holds every path of the call
 * inside it, and its volume has already answered: `root` is one of the folders a request waits for
 * (`waitForRequestFolders`), so a drive that hangs fails the call at once.
 */
function browsedFilesRoot(ctx: HandlerContext, params: Record<string, unknown>): string | undefined {
  const root = asOptionalString(params.root, 4096)
  if (root === undefined) return undefined
  if (!isLocalWindow(ctx) || ctx.connection?.bridgeCaller)
    throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer browses other folders')
  const refusal = browsedRootRefusal(root)
  if (refusal) throw new DomainRpcError('invalid_params', refusal)
  return normalizedBrowsedRoot(root)
}

/**
 * `files.follow`'s folders: each names a thread, a project or a folder of this computer. One the Files panel may not
 * browse (a network path, which opening signs in to) is left out, unless it is in a project's own folder.
 */
function asFollowedFolders(ctx: HandlerContext, params: unknown): FollowedFolder[] {
  const listed = isObject(params) ? params.folders : undefined
  if (!Array.isArray(listed) || listed.length > 2 * GIT_HEADS_MAX) throw new DomainRpcError('invalid_params', 'folders must be a list')
  return listed.flatMap((each) => {
    const p = isObject(each) ? each : {}
    const threadId = asOptionalString(p.threadId, 256)
    const projectId = asOptionalString(p.projectId, 256)
    const root = asOptionalString(p.root, 4096)
    if ([threadId, projectId, root].filter(Boolean).length !== 1) throw new DomainRpcError('invalid_params', 'Each folder names one of threadId, projectId and root')
    if (root && browsedRootRefusal(root) && !ctx.mms.projects.listProjects().some((project) => root === project.path || root.startsWith(project.path + sep))) return []
    const paths = p.paths === undefined ? undefined : asStringArray(p.paths, 'paths', { unique: true, maxItems: 10_000, maxItemLen: 4096 })
    return [{ threadId, projectId, root, files: asOptionalBoolean(p.files, 'files'), paths }]
  })
}

/** The folder of a `pullRequests.*` call; a missing or doubled reference is the caller's mistake, not an internal error. */
function pullRequestFolder(ctx: HandlerContext, params: Record<string, unknown>): string {
  const threadId = asOptionalString(params.threadId, 256)
  const projectId = asOptionalString(params.projectId, 256)
  if (threadId && projectId) throw new DomainRpcError('invalid_params', 'Specify either threadId or projectId, not both')
  if (!threadId && !projectId) throw new DomainRpcError('invalid_params', 'projectId or threadId is required')
  if (threadId && !ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  return projectRootContext(ctx, params)
}

function defaultBranchError(): DomainRpcError {
  return new DomainRpcError('pull_request_default_branch', "The repository's default branch cannot get a pull request. Create a branch for your changes first.")
}

/**
 * The folder, branch and originating thread of a pull request action that is bound to the branch its
 * form opened on. The folder's checked-out branch is read before anything else, and a different one
 * (or none) refuses the call with `git_branch_changed`, so a checkout that moved meanwhile is never
 * drafted, looked up or created for.
 */
async function pullRequestBranchContext(
  ctx: HandlerContext,
  p: Record<string, unknown>
): Promise<{ root: string; branch: string; originThreadId: string | null; projectId: string | null }> {
  await materializeRequestedWorkspace(ctx, p)
  const root = pullRequestFolder(ctx, p)
  const branch = asString(p.expectedBranch, 'expectedBranch', 512)
  if (branch.startsWith('-')) throw new DomainRpcError('invalid_params', 'expectedBranch is not a branch name')
  const originThreadId = asOptionalString(p.originThreadId, 256) ?? null
  let projectId: string | null = null
  if (originThreadId) {
    const origin = ctx.mms.threads.getThread(originThreadId)
    if (!origin) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: originThreadId })
    // Admitted like the thread of any other call: a thread being trashed or purged takes no new work.
    if (ctx.mms.threads.lifecycleStore?.get(originThreadId)) ctx.mms.threads.assertThreadAdmission(originThreadId)
    // Its conversation drafts the description and it receives the link, so it must be the thread whose folder this is:
    // the folder's own thread, or one on the project's checkout.
    const originFolder = projectRootContext(ctx, { threadId: originThreadId })
    if (!samePath(originFolder, root)) {
      throw new DomainRpcError('invalid_params', "originThreadId is not the thread of this folder", { threadId: originThreadId })
    }
    projectId = origin.projectId ?? null
  }
  const git = ctx.mms.gitService
  if (await git.currentBranch(root) === null) throw new DomainRpcError('pull_request_detached_head', 'Check out a branch before creating a pull request.')
  await git.assertBranch(root, branch)
  projectId ??= asOptionalString(p.projectId, 256) ?? (asOptionalString(p.threadId, 256) ? ctx.mms.threads.getThread(String(p.threadId))?.projectId ?? null : null)
  return { root, branch, originThreadId, projectId }
}

/** Whether the folder is where the thread works: its own, or its project's checkout. */
function worksIn(ctx: HandlerContext, threadId: string, root: string): boolean {
  try {
    return samePath(projectRootContext(ctx, { threadId }), root)
  } catch {
    return false
  }
}

function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  return normalize(a) === normalize(b)
}

/** The link a thread keeps to a pull request of its own repository (the lookup lists no forks' pull requests). */
function threadPullRequestLink(identity: RepositoryIdentity, pullRequest: GitPullRequestInfo): ThreadPullRequestLink {
  return {
    number: pullRequest.number,
    url: pullRequest.url,
    host: identity.host,
    nameWithOwner: identity.nameWithOwner,
    headRefName: pullRequest.headRefName ?? '',
    baseRefName: pullRequest.baseRefName ?? '',
    headRepository: identity.nameWithOwner,
    isCrossRepository: false,
    linkedAt: new Date().toISOString()
  }
}

/** The link a thread keeps to a pull request, from the host's full read of it (head and base repositories included). */
function threadPullRequestLinkFromDetail(detail: PullRequestDetail): ThreadPullRequestLink {
  return {
    number: detail.number,
    url: detail.url,
    host: detail.identity.host,
    nameWithOwner: detail.identity.nameWithOwner,
    headRefName: detail.headRefName,
    baseRefName: detail.baseRefName,
    headRepository: detail.headRepository,
    isCrossRepository: detail.isCrossRepository,
    linkedAt: new Date().toISOString()
  }
}

const PULL_REQUEST_READ_CODES = {
  'not-found': 'pull_request_not_found',
  'rate-limited': 'pull_request_rate_limited'
} as const

/**
 * Reads one pull request. A failed read reaches the caller as a domain error carrying the host's own
 * message (a plain error would reach a client as "something went wrong"), with the kind of failure as its code.
 */
async function readPullRequestDetail(ctx: HandlerContext, root: string, number: number, force: boolean): Promise<PullRequestDetail> {
  try {
    return await ctx.mms.gitService.codeHost.getPullRequestDetail(root, number, { force })
  } catch (error) {
    throw pullRequestReadFailure(error, number)
  }
}

function pullRequestReadFailure(error: unknown, number: number): DomainRpcError {
  const read = error instanceof PullRequestReadError ? error : null
  const kind = read?.kind ?? 'error'
  const code = kind === 'not-found' || kind === 'rate-limited' ? PULL_REQUEST_READ_CODES[kind] : 'pull_request_unavailable'
  return new DomainRpcError(code, error instanceof Error ? error.message : String(error), { number, reason: kind, ...(read?.resetAt ? { resetAt: read.resetAt } : {}) })
}

/**
 * The pull request or issue a `pullRequests.view` or `issues.view` names. With a thread (a link in a thread a window of
 * another computer shows, routed here): only one that thread is linked to or its messages link.
 */
async function viewedIdentity(ctx: HandlerContext, params: unknown, what: 'pull request' | 'issue'): Promise<{ identity: PullRequestIdentity; force: boolean }> {
  const p = isObject(params) ? params : {}
  rejectUnknownKeys(p, ['threadId', 'host', 'nameWithOwner', 'number', 'force'])
  const identity = repositoryNumber(p)
  const threadId = asOptionalString(p.threadId, 256)
  if (threadId !== undefined && !await threadNames(ctx, threadId, identity))
    throw new DomainRpcError('pull_request_not_linked', `That thread is not linked to this ${what}, and none of its messages link it.`, { threadId })
  return { identity, force: asOptionalBoolean(p.force, 'force') === true }
}

/** Whether the thread lists the pull request, or a message of it links the pull request or issue. */
async function threadNames(ctx: HandlerContext, threadId: string, identity: PullRequestIdentity): Promise<boolean> {
  const thread = ctx.mms.threads.getThread(threadId)
  if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
  const address = `https://${identity.host}/${identity.nameWithOwner}/pull/${identity.number}`.toLowerCase()
  return threadPullRequestsOf(thread).some(({ url }) => url.toLowerCase() === address) || threadLinksNumber(ctx, threadId, identity)
}

/** The pull request or issue a call names by `host`, `nameWithOwner` and `number`. */
function repositoryNumber(p: Record<string, unknown>): PullRequestIdentity {
  const host = asString(p.host, 'host', 256).trim().toLowerCase()
  const nameWithOwner = asString(p.nameWithOwner, 'nameWithOwner', 256).trim()
  const number = asBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER })
  const segments = nameWithOwner.split('/')
  if (
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(host)
    || segments.length !== 2
    || segments.some((segment) => !segment || segment.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(segment))
  ) {
    throw new DomainRpcError('invalid_params', 'host and nameWithOwner must name a valid repository')
  }
  return { host, nameWithOwner, number }
}

/**
 * The pull request or issue whose page is changed. A window here names it alone. A call for a thread or project (routed
 * here from another computer) reaches one the thread names, or one of the folder's own repository, as `pullRequests.merge`
 * and `pullRequests.close` do; nothing else can be changed through this computer's GitHub login.
 */
async function changeableIdentity(ctx: HandlerContext, p: Record<string, unknown>): Promise<PullRequestIdentity> {
  const identity = repositoryNumber(p)
  const threadId = asOptionalString(p.threadId, 256)
  const projectId = asOptionalString(p.projectId, 256)
  if (threadId === undefined && projectId === undefined) return identity
  if (threadId !== undefined && await threadNames(ctx, threadId, identity)) return identity
  const repository = await ctx.mms.gitService.codeHost.repositoryIdentity(pullRequestFolder(ctx, p)).catch(() => null)
  if (repository && sameLinkedPullRequest({ ...repository, number: identity.number }, identity)) return identity
  throw new DomainRpcError('pull_request_not_linked', 'That is not of this folder’s repository, and the thread does not link it.', { ...(threadId ? { threadId } : { projectId }) })
}

/**
 * For a call of another computer: the jobs or runs it names ran for that pull request's newest commit. The host finds them
 * by the repository alone, so an id could name any workflow of it.
 */
async function requireOwnChecks(ctx: HandlerContext, p: Record<string, unknown>, identity: PullRequestIdentity, of: 'job' | 'run', ids: readonly string[]): Promise<void> {
  if (p.threadId === undefined && p.projectId === undefined) return
  let asked: string | undefined
  for (const force of [false, true]) {
    const { headSha } = await readPullRequestDetailByIdentity(ctx, identity, force)
    if (headSha === asked) break
    asked = headSha
    try {
      if (await ctx.mms.gitService.codeHost.ranForCommit(identity, headSha, of, ids)) return
    } catch (error) {
      throw pullRequestReadFailure(error, identity.number)
    }
  }
  throw new DomainRpcError('pull_request_not_linked', `That check is not of #${identity.number}. Refresh it to see its checks.`, { number: identity.number })
}

/** Guides being written, by the id the window that asked gave them: Cancel ends one. */
const guidesWritten = new Map<string, AbortController>()

const PULL_REQUEST_CHANGE_LABELS: Record<PullRequestChange['type'], string> = {
  labels: 'Change labels',
  assignees: 'Change assignees',
  reviewers: 'Change reviewers',
  text: 'Edit title and description',
  state: 'Close or reopen',
  draft: 'Change draft state',
  'update-branch': 'Update branch',
  rerun: 'Run checks again',
  'approve-runs': 'Approve workflow runs',
  comment: 'Comment',
  reply: 'Reply',
  review: 'Send review',
  edit: 'Edit comment',
  delete: 'Delete comment',
  react: 'React',
  resolve: 'Resolve thread'
}

const PULL_REQUEST_CHANGE_CODES: Record<PullRequestChangeError['kind'], string> = {
  access: 'pull_request_no_access',
  'text-changed': 'pull_request_text_changed',
  unanswered: 'pull_request_unanswered',
  failed: 'pull_request_change_failed'
}

async function readPullRequestDetailByIdentity(
  ctx: HandlerContext,
  identity: { host: string; nameWithOwner: string; number: number },
  force: boolean
): Promise<PullRequestDetail> {
  const codeHost = ctx.mms.gitService.codeHost
  if (!codeHost.getPullRequestDetailByIdentity) {
    throw new DomainRpcError('pull_request_unavailable', 'Viewing pull requests by repository is not supported.', { number: identity.number, reason: 'error' })
  }
  try {
    return await codeHost.getPullRequestDetailByIdentity(identity, { force })
  } catch (error) {
    throw pullRequestReadFailure(error, identity.number)
  }
}

/**
 * Writes a thread's link. The same pull request keeps its watch; a different one ends the old watch (with its line), since
 * a watch belongs to the pull request it began on and must not resume later with an old cutoff and a backlog.
 */
function writeThreadLink(ctx: HandlerContext, threadId: string, next: ThreadPullRequestLink, info: PullRequestStanding): Thread {
  const previous = ctx.mms.threads.getThread(threadId)?.pullRequest
  if (!sameLinkedPullRequest(previous, next)) ctx.mms.pullRequestWatch.onEnded(threadId, 'unlinked')
  return ctx.mms.threads.updateThreadMeta(threadId, { pullRequest: next }, { pullRequestInfo: info })
}

/**
 * Links a pull request to the thread that asked for it. The pull request exists by now, so a link that
 * cannot be written (the host cannot name the repository, the thread is gone) must not fail the call;
 * the side card finds the pull request by its branch meanwhile.
 */
async function linkOriginThread(ctx: HandlerContext, threadId: string | null, root: string, pullRequest: GitPullRequestInfo): Promise<void> {
  if (!threadId) return
  try {
    const identity = await ctx.mms.gitService.codeHost.repositoryIdentity(root)
    writeThreadLink(ctx, threadId, threadPullRequestLink(identity, pullRequest), pullRequest)
    ctx.emitEvent?.('threads.updated', { threads: ctx.mms.threads.listAllThreads() })
  } catch {
    // Left unlinked; see above.
  }
}

/**
 * Brings a thread's worktree back before a handler uses it: one saved, being saved or lost on the worktree list
 * (`comesBackOnUse`). Does nothing for a thread that has no workspace or whose checkout is present.
 */
async function ensureWorkspaceMaterialized(ctx: HandlerContext, threadId: string, project?: string): Promise<void> {
  const manager = new ThreadWorkspaceManager(ctx.mms.threads.getThreadDir(threadId))
  const workspace = manager.load()
  if (!workspace || workspace.prepared) return
  // Saved, being saved or lost on the worktree list: it comes back now, as it does for a turn.
  if (!await worktreeNeedsRestore(manager, workspace)) return
  // One restore per thread: calls that arrive together (a focus refresh asks for status, files and the pull request at once) share it.
  const key = ctx.mms.threads.getThreadDir(threadId)
  const running = restoresInFlight.get(key)
  if (running) return running
  const projectPath = project ?? resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId)
  if (!projectPath) return
  const restore = (async () => {
    // Files a rebuild had to set aside are named in the thread, with the command that brings each back.
    await manager.restore(projectPath, undefined, undefined, (notice) => ctx.mms.orchestrator.noteThreadUpdate(threadId, notice.text, { messageId: notice.id, kind: 'warning' }))
  })().finally(() => { restoresInFlight.delete(key) })
  restoresInFlight.set(key, restore)
  return restore
}
const restoresInFlight = new Map<string, Promise<void>>()

/** The most threads, and the most projects, one `git.heads` call names: more than a sidebar shows. */
const GIT_HEADS_MAX = 2_000

// The thread or project supplies the folder even if an older caller also sends cwd.
const GIT_READ_SCOPE = ['threadId', 'projectId', 'workspaceGeneration', 'attempt', 'cwd'] as const
/** The Git reads whose parameters are checked before their folder is waited for or looked at, and the keys each takes. */
const GIT_READ_KEYS: Record<string, readonly string[]> = {
  'git.heads': ['threadIds', 'projectIds', 'attempt'],
  'git.status': GIT_READ_SCOPE,
  'git.diff': [...GIT_READ_SCOPE, 'path', 'staged'],
  'git.log': [...GIT_READ_SCOPE, 'limit'],
  'git.branches': GIT_READ_SCOPE,
  'git.diffStats': GIT_READ_SCOPE
}

/** Refuses a malformed Git read before anything touches a folder: no drive is waited for on its account. */
function checkGitReadParams(method: string, params: unknown): void {
  if (!Object.hasOwn(GIT_READ_KEYS, method)) return
  const keys = GIT_READ_KEYS[method]!
  if (params !== undefined && !isObject(params)) throw new DomainRpcError('invalid_params', `${method} expects an object`)
  const p = isObject(params) ? params : {}
  rejectUnknownKeys(p, keys)
  asOptionalBoundedInt(p.attempt, 'attempt', { min: 0, max: Number.MAX_SAFE_INTEGER })
  if (method === 'git.heads') {
    for (const field of ['threadIds', 'projectIds']) if (p[field] !== undefined) asStringArray(p[field], field, { unique: true, maxItems: GIT_HEADS_MAX, maxItemLen: 256 })
    return
  }
  const threadId = asOptionalString(p.threadId, 256)
  const projectId = asOptionalString(p.projectId, 256)
  if (Boolean(threadId) === Boolean(projectId)) throw new DomainRpcError('invalid_params', 'Specify either threadId or projectId')
  const generation = asOptionalBoundedInt(p.workspaceGeneration, 'workspaceGeneration', { min: 0, max: Number.MAX_SAFE_INTEGER })
  if (generation !== undefined && !threadId) throw new DomainRpcError('invalid_params', 'workspaceGeneration names a thread worktree: give threadId')
  if (method === 'git.log') asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 100 })
  if (method === 'git.diff') {
    asString(p.path, 'path', 4096)
    asOptionalBoolean(p.staged, 'staged')
  }
}

/**
 * Checks the workspace generation and its rebuild record before and after the read. A half-built checkout can
 * already exist at the same path while the workspace record still names the previous generation.
 */
async function readGit<T>(ctx: HandlerContext, p: Record<string, unknown>, read: (root: string, shareKey?: string) => Promise<T>): Promise<T> {
  if (typeof p.workspaceGeneration !== 'number' || typeof p.threadId !== 'string') return read(projectRootContext(ctx, p))
  const threadId = p.threadId
  const known = await ctx.mms.threads.peekThreadLocation(threadId)
  const requireReady = (workspace: ThreadWorkspaceMetadata | undefined) => {
    const generation = workspace?.generation ?? 0
    if (!workspace || isProjectFolderWorkspace(workspace) || workspace.lifecycle !== 'ready' || workspace.rebuilding || generation !== p.workspaceGeneration) {
      throw new DomainRpcError('workspace_changed', WORKSPACE_CHANGED_MESSAGE, { threadId, generation })
    }
    return workspace
  }
  const check = async () => requireReady(known && await readWorkspaceRecord(known.directory))
  const workspace = await check()
  const root = new ThreadWorkspaceManager(known!.directory).workingFolder(workspace.worktreePath, workspace)
  const result = await read(root, `${threadId}:${p.workspaceGeneration}`)
  await check()
  return result
}

/** `ensureWorkspaceMaterialized` for a request that names a thread; an unknown thread fails later with its usual error. */
async function materializeRequestedWorkspace(ctx: HandlerContext, params: Record<string, unknown>): Promise<void> {
  const threadId = asOptionalString(params.threadId, 256)
  if (threadId && ctx.mms.threads.getThread(threadId)) await ensureWorkspaceMaterialized(ctx, threadId)
}

/**
 * Where Push goes for a thread linked to a pull request: the pull request's own branch, but only when that is provably
 * the same repository, that is, its head is not in a fork and a remote of this folder points at it. Anything else keeps
 * Push's usual target, with the reason a client can show.
 */
async function pullRequestPushTarget(ctx: HandlerContext, threadId: string, root: string): Promise<PullRequestPushTarget> {
  const link = ctx.mms.threads.getThread(threadId)?.pullRequest
  const usual: PullRequestPushTarget = { remote: null, branch: null, reason: null }
  // Only a thread that was started from the pull request: a link made by hand says nothing about where its branch belongs.
  if (!link || link.startedFromPullRequest !== true) return usual
  const repository = `${link.nameWithOwner}${link.host.toLowerCase() === 'github.com' ? '' : ` on ${link.host}`}`
  const sameRepository = link.isCrossRepository === false && link.headRepository !== null && link.headRepository.toLowerCase() === link.nameWithOwner.toLowerCase()
  if (!sameRepository) return { ...usual, reason: `The pull request's branch is on a fork (${link.headRepository ?? 'deleted'}); push by hand` }
  if (!link.headRefName) return { ...usual, reason: 'The pull request has no head branch to push to; push by hand' }
  // Never straight onto the repository's default branch (a release pull request from develop to main has it as its head).
  const { defaultBranch } = await ctx.mms.gitService.codeHost.listBaseBranches(root)
  if (defaultBranch === null) return { ...usual, reason: `The default branch of ${repository} could not be read, so Push cannot tell whether the pull request's branch is safe to update; push by hand` }
  if (link.headRefName === defaultBranch) return { ...usual, reason: `The pull request's branch is ${repository}'s default branch, which Push never updates; push by hand` }
  // The remote must fetch from and push to the repository: a `pushurl` can name another one.
  const remote = await ctx.mms.gitService.codeHost.remoteForRepository(root, { host: link.host, nameWithOwner: link.nameWithOwner }, { push: true })
  if (!remote) return { ...usual, reason: `No remote of this checkout fetches from and pushes to ${repository}; push by hand` }
  return { remote, branch: link.headRefName, reason: null }
}

/** The service that starts threads from pull requests, over this profile's stores. */
function pullRequestThreadService(ctx: HandlerContext): PullRequestThreadService {
  return new PullRequestThreadService({
    codeHost: ctx.mms.gitService.codeHost,
    projects: ctx.mms.projects,
    threads: ctx.mms.threads,
    // Another device is never told a private thread works on a pull request.
    ...(connectionIsLocal(ctx.connection) ? {} : { hidden: (thread: Thread) => !otherComputersSee(ctx.mms.threads)(thread.id, thread) }),
    // A failed start's thread goes through the one delete; with unpublished work it stays in Archived.
    trashThread: (threadId) => ctx.mms.deleteThreadForGood(threadId, { internal: true }),
    // Like `threads.create`: a new thread starts on the model last used.
    prepareThread: (thread) => {
      const lastUsed = ctx.mms.providerInstances.normalize(lastUsedChatModel(ctx.mms.settings.get()))
      let prepared = lastUsed ? ctx.mms.threads.updateThreadMeta(thread.id, { modelOverride: lastUsed }) : thread
      // A thread another computer starts says so, as one made with `threads.create` does.
      const sentFrom = sentFromOf(ctx)
      if (sentFrom) prepared = ctx.mms.threads.updateThreadMeta(thread.id, { startedFrom: { node: sentFrom.node } }, { touch: false })
      return prepared
    },
    // A notice from Mousse itself, so the thread shows it even before its first turn.
    note: (threadId, text, messageId) => ctx.mms.orchestrator.noteThreadUpdate(threadId, text, { messageId, kind: 'warning' }),
    send: async (threadId, content) => {
      ctx.mms.orchestrator.getOrCreateSession(threadId)
      const input = await prepareChatInput(ctx, threadId, { content }, {})
      const sentFrom = sentFromOf(ctx)
      // `ack`: the call returns once the message is accepted, not when the turn ends. A first message from another
      // computer is that computer's person's, and says who sent it.
      await ctx.mms.orchestrator.send(input, false, {
        threadId,
        source: admittedChatSource(ctx, 'protocol'),
        forceQueue: false,
        awaitMode: 'ack',
        ...turnSenderOf(ctx),
        ...(sentFrom ? { actor: questionAnswerer(ctx) } : {})
      })
    }
  })
}

/** A refusal of the pull request thread service keeps its code; a failed read reaches the caller with the host's own message. */
async function asDomainError<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof PullRequestThreadError) throw new DomainRpcError(error.code, error.message, error.details)
    if (error instanceof PullRequestReadError) {
      const code = error.kind === 'not-found' || error.kind === 'rate-limited' ? PULL_REQUEST_READ_CODES[error.kind] : 'pull_request_unavailable'
      throw new DomainRpcError(code, error.message, { reason: error.kind, ...(error.resetAt ? { resetAt: error.resetAt } : {}) })
    }
    throw error
  }
}

/** What a thread's worktree branch is named from when one is made here: its first message, else its name. */
function branchNameSource(ctx: HandlerContext, threadId: string): string | undefined {
  // An agent's message is named from its words, never from the header Mousse wrote around them.
  const first = ctx.mms.orchestrator.getMessages(threadId).map((message) => message.role === 'user' ? agentMessageWords(message.content, message.origin) : '').find((words) => words.trim())
  return first ?? ctx.mms.threads.getThread(threadId)?.name
}

/** How long the lease is waited for while a worktree is made or brought back: two minutes, as a large one can take. */
const WORKSPACE_WAIT_MS = 2 * 60_000

/**
 * Makes sure a thread that works in its own worktree has one before a file write, terminal or Git action uses it.
 * A thread in its project's folder (`threadPlacement`) gets none: those actions run in the project folder.
 */
async function ensureOwnedTaskWorkspace(ctx: HandlerContext, params: Record<string, unknown>, heldThreadLease?: ThreadLeaseHandle): Promise<void> {
  if (!params.threadId) return
  const threadId = asString(params.threadId, 'threadId', 256)
  const thread = ctx.mms.threads.getThread(threadId)
  if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found')
  const project = resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId)
  if (!project) throw new DomainRpcError('thread_has_no_folder', 'Task has no project workspace')
  const directory = ctx.mms.threads.getThreadDir(threadId)
  const manager = new ThreadWorkspaceManager(directory)
  const placement = threadPlacement(thread)
  if (!heldThreadLease) {
    await settledPreparation(directory)
    // Only making, claiming or rebuilding the worktree takes the thread's lease. A thread in its project's folder, or one
    // whose worktree is ready, is used as it is.
    for (;;) {
      // A turn that just started makes or brings back the worktree itself and holds the lease until it ends: this waits
      // for the worktree, not for the turn. Listened for before the record is read, so none is missed.
      const settled = new AbortController()
      const forget = onWorkspaceSettled(directory, () => settled.abort())
      let lease: ThreadLeaseHandle
      try {
        if (await worksInPlace(directory, manager, project)) return
        if (!await workspaceNeedsWriter(manager, manager.load(), placement)) break
        lease = await waitAcquireExecutionLease(directory, { source: 'task-workspace', signal: settled.signal, waitMs: WORKSPACE_WAIT_MS })
      } catch (error) {
        if (settled.signal.aborted) continue
        throw error
      } finally { forget() }
      try {
        return await ensureOwnedTaskWorkspace(ctx, params, lease)
      } finally {
        releaseExecutionLeaseHandle(lease)
      }
    }
  }
  if (heldThreadLease && await worksInPlace(directory, manager, project)) return
  const workspace = manager.load()
  if (workspace?.prepared) {
    await new WorkspaceResolver(directory, threadId, project, placement).resolve('agent', 'main', undefined, heldThreadLease, branchNameSource(ctx, threadId))
  } else if (placement === 'project-folder') {
    await manager.ensureProjectFolder(threadId, 'main', project)
    return
  } else if (!workspace) {
    await manager.provision(threadId, 'main', project, undefined, heldThreadLease, undefined, { nameFrom: branchNameSource(ctx, threadId) })
  }
  const stored = manager.load()
  await assertWorktreeFolderConnected(stored?.worktreePath)
  if (stored && await worktreeNeedsRestore(manager, stored)) {
    await manager.restore(project, undefined, heldThreadLease, (notice) => ctx.mms.orchestrator.noteThreadUpdate(threadId, notice.text, { messageId: notice.id, kind: 'warning' }))
  }
  if ((await manager.verify()).lifecycle !== 'ready') throw new DomainRpcError('workspace_recovery_required', 'Task workspace requires recovery before mutation')
}

/** A checkout switch the thread's workspace no longer allows; the window makes a new thread for the send instead. */
function worktreeLocked(message = 'Worktree mode is locked once a workspace is provisioned.'): DomainRpcError {
  return new DomainRpcError('worktree_locked', message)
}

/** Whether work started in the thread: a turn under way, a message, or a recorded action (a file write). */
function threadStartedWork(ctx: HandlerContext, threadId: string, directory: string): boolean {
  return ctx.mms.orchestrator.isTurnActive(threadId) || ctx.mms.orchestrator.getMessages(threadId).length > 0 || readActions(directory).length > 0
}

/**
 * Whether the thread's workspace keeps it from switching between a worktree and its project folder: a worktree of its
 * own, or a project-folder record of a thread where work started. A project-folder record an empty chat got from a
 * branch switch holds nothing and is dropped by the switch (`dropUnusedProjectFolder`). A terminal on such a chat makes
 * no record (`terminalBeforeWork`).
 */
function checkoutLocked(ctx: HandlerContext, threadId: string, directory: string, workspace: ThreadWorkspaceMetadata | undefined): boolean {
  if (!workspace || workspace.prepared || (workspace.lifecycle !== 'ready' && workspace.lifecycle !== 'provisioning')) return false
  if (!isProjectFolderWorkspace(workspace)) return true
  return threadStartedWork(ctx, threadId, directory)
}

/**
 * Whether a terminal opened on the thread starts in its project's folder and leaves the thread's workspace alone: a
 * chat in a project where no work started and that has no worktree of its own (a prepared one is not yet its own). It
 * writes no workspace record or pin, so the checkout stays free until the first send applies it.
 */
function terminalBeforeWork(ctx: HandlerContext, threadId: string, directory: string, task: Thread): boolean {
  if (!task.projectId) return false
  const workspace = new ThreadWorkspaceManager(directory).load()
  if (workspace && !workspace.prepared && !isProjectFolderWorkspace(workspace)) return false
  return !threadStartedWork(ctx, threadId, directory)
}

/** A worktree saved, being saved or lost on the worktree list (`comesBackOnUse`). */
function worktreeNeedsRestore(manager: ThreadWorkspaceManager, workspace: ThreadWorkspaceMetadata): Promise<boolean> {
  return manager.comesBackOnUse(workspace)
}

/**
 * Whether the thread works in the project folder whatever its placement: a folder without Git, or one the thread started
 * in with the folder's hidden store (`WorkspaceResolver.resolve`). It never has a worktree or a record of one.
 */
async function worksInPlace(directory: string, manager: ThreadWorkspaceManager, project: string): Promise<boolean> {
  return !manager.load() && (startedInSnapshotStore(directory) || !(await manager.resolveRepositoryAsync(project)).capability.gitBacked)
}

/** Whether {@link ensureOwnedTaskWorkspace} has a worktree to claim, make or restore, which needs the thread's lease. */
async function workspaceNeedsWriter(manager: ThreadWorkspaceManager, workspace: ThreadWorkspaceMetadata | undefined, placement: ReturnType<typeof threadPlacement>): Promise<boolean> {
  if (workspace?.prepared) return true
  if (placement === 'project-folder') return false
  return !workspace || workspace.lifecycle === 'provisioning' || Boolean(workspace.rebuilding) || await worktreeNeedsRestore(manager, workspace)
}

/** Refusals that follow from a thread's worktree being the thread's own. Each has a fixed code the GUI can show copy for. */
const gitThreadRules = createErrorProvider({
  task_branch_authoritative: { category: 'denied', retryable: false, message: 'Task branches are authoritative. Use the conversation branch controls to switch task revisions.' },
  thread_worktree_checkpointed: { category: 'denied', retryable: false, message: "Staging is not available in a thread's worktree; a commit there includes every change." },
  git_amend_in_thread: { category: 'denied', retryable: false, message: "Amend is not available in a thread's worktree." },
  git_undo_in_thread: { category: 'denied', retryable: false, message: "Use Undo in the chat to take back a commit in a thread's worktree." }
})

const GIT_PATHS_MAX = 5_000

/** The line a push of a thread's branch carries when the worktree holds files that are not committed: they stay out of the push. */
function uncommittedNotPushedNotice(count: number): string {
  return `Pushed the commits. ${count === 1 ? '1 uncommitted file was' : `${count} uncommitted files were`} not pushed.`
}

interface GitMutationTarget {
  root: string
  directory?: string
  /** Set when the folder is the thread's own worktree. */
  workspace?: ThreadWorkspaceMetadata
}

/**
 * Resolves the folder a Git mutation runs in, provisioning the thread's worktree when it has none yet.
 * Actions a thread worktree never allows name their refusal, and it comes first: a refused call must not
 * create a worktree as a side effect.
 */
async function gitMutationTarget(ctx: HandlerContext, p: Record<string, unknown>, refuseInThread?: 'task_branch_authoritative' | 'thread_worktree_checkpointed'): Promise<GitMutationTarget> {
  const threadId = asOptionalString(p.threadId, 256)
  // A thread in its project's folder uses the project's Git as the person does: staging, branches and amend included.
  const inProjectFolder = threadId !== undefined && threadPlacement(ctx.mms.threads.getThread(threadId)) === 'project-folder'
  if (refuseInThread && p.threadId !== undefined && p.threadId !== null && !inProjectFolder) throw gitThreadRules.create(refuseInThread)
  await ensureOwnedTaskWorkspace(ctx, p)
  const root = projectRootContext(ctx, p)
  const directory = threadId && !inProjectFolder ? ctx.mms.threads.getThreadDir(threadId) : undefined
  const loaded = directory ? new ThreadWorkspaceManager(directory).load() : undefined
  const workspace = loaded && !isProjectFolderWorkspace(loaded) ? loaded : undefined
  return { root, directory, workspace }
}

/** Paths as `getStatus` names them (repository-relative), accepted only inside the project folder. */
async function gitPaths(ctx: HandlerContext, root: string, value: unknown): Promise<string[]> {
  const paths = asStringArray(value, 'paths', { unique: true, maxItems: GIT_PATHS_MAX, maxItemLen: 4096 })
  if (paths.length === 0) throw new DomainRpcError('invalid_params', 'paths must name at least one file')
  const top = await workspaceGitAsync(root, ['rev-parse', '--show-toplevel'])
  let named: string[]
  try {
    named = repoRelativePaths(top, root, paths)
  } catch {
    throw new DomainRpcError('git_path_outside', 'That path is outside the project folder.')
  }
  // From another computer a path may not lead out of the folder through a link or junction either: Git on Windows
  // follows junctions, and `discard` deletes what it names. The path is only looked at, never changed, so a `.git` name is no concern here.
  if (ctx.connection?.bridgeCaller) {
    try {
      // `fs/promises`' `realpath` answers like `realpathSync.native`.
      const realRoot = await realpathNative(resolve(root))
      const realTop = await realpathNative(top)
      for (const path of named) containedPath(ctx, root, relative(realRoot, join(realTop, path)), 'inspect')
    } catch (error) {
      throw refusedPath(error)
    }
  }
  return named
}

/**
 * Runs a user's own Git action in a thread worktree as one recorded action. The action keeps whatever
 * error Git raised, so the caller sees the real code instead of a wrapper.
 */
async function runUserThreadGitAction<T>(
  ctx: HandlerContext,
  target: Required<Pick<GitMutationTarget, 'root' | 'directory' | 'workspace'>>,
  extra: Pick<RunThreadActionOptions, 'externalEffects' | 'signal'>,
  mutate: () => Promise<T>
): Promise<T> {
  const { root, directory, workspace } = target
  const announce = (action: ThreadAction) => ctx.emitEvent?.('actions.updated', { threadId: workspace.threadId, action }, workspace.threadId)
  try {
    const { result, action } = await new ThreadActionService(directory).runCheckpointedAction({
      threadId: workspace.threadId, turnId: randomUUID(), conversationBranchId: workspace.conversationBranchId,
      workspacePath: root, actor: { kind: 'user' }, changesFolder: true, presentationMessageStart: 0, presentationMessageEnd: 0,
      conversationBoundary: { headEntryId: null }, ...extra
    }, mutate)
    announce(action)
    return result
  } catch (error) {
    if (error instanceof ActionExecutionError) {
      announce(error.action)
      throw error.cause ?? error
    }
    throw error
  }
}

/**
 * Lets the client that sent a long Git request follow it: its events travel on that connection only, never to
 * other clients or windows, and only that connection can cancel it. Without an `operationId` nothing is sent.
 */
/**
 * The request behind a Git panel action: what the user pressed, or the CLI command they ran. The central Git
 * check (`gitPolicy`) allows a change to something Mousse does not own only with one.
 */
function gitUserAction(ctx: HandlerContext, label: string): UserAction {
  return userAction(ctx.connection?.clientType === 'cli' ? 'cli' : 'button', label)
}

function gitOperationOptions(ctx: HandlerContext, p: Record<string, unknown>): GitOperationOptions {
  const operationId = asOptionalString(p.operationId, 64)
  if (!operationId) return {}
  const send = ctx.connection?.emitConnectionEvent
  // Best effort: a backed-up connection drops an update, and the request's own answer still carries the outcome.
  return {
    operationId,
    owner: ctx.connection?.id,
    // The client that started it going away cancels it: nobody could cancel it afterwards, and it would hold the folder.
    lifetime: ctx.connection?.lifetime,
    ...(send ? { onEvent: (event) => { void send('git.operation', { event }).catch(() => undefined) } } : {})
  }
}

/**
 * Runs a long Git action that waits for locks of its own before Git runs. The action is registered first, so its
 * events start and Cancel works while it waits; `signal` is for the waits. Without an `operationId` it just runs.
 */
async function followedGitAction<T>(
  ctx: HandlerContext,
  p: Record<string, unknown>,
  root: string,
  kind: GitOperationKind,
  run: (request: { operation?: GitOperationHandle }, signal?: AbortSignal) => Promise<T>
): Promise<T> {
  const options = gitOperationOptions(ctx, p)
  if (!options.operationId) return run({})
  const operation = ctx.mms.gitService.openOperation(root, kind, options)
  try {
    const result = await run({ operation }, operation.signal)
    operation.end()
    return result
  } catch (error) {
    // A cancel that arrives during a lock wait surfaces as that wait's own abort error.
    const outcome = operation.signal?.aborted && !(error instanceof AppError) ? ctx.mms.gitService.cancelledError() : error
    operation.end(outcome)
    throw outcome
  }
}

function threadWorktree(target: GitMutationTarget): Required<GitMutationTarget> | null {
  return target.directory && target.workspace ? { root: target.root, directory: target.directory, workspace: target.workspace } : null
}

/**
 * The thread whose recorded action a person's Git change in `target` runs as: its own worktree, or its project's folder
 * when it works there (its `project-folder.json` record). Null without a thread, or for one with no ready record.
 */
function recordedThreadTarget(ctx: HandlerContext, p: Record<string, unknown>, target: GitMutationTarget): Required<GitMutationTarget> | null {
  const worktree = threadWorktree(target)
  if (worktree) return worktree
  const threadId = asOptionalString(p.threadId, 256)
  if (!threadId) return null
  const directory = ctx.mms.threads.getThreadDir(threadId)
  const workspace = new ThreadWorkspaceManager(directory).load()
  return workspace && isProjectFolderWorkspace(workspace) && workspace.lifecycle === 'ready' ? { root: target.root, directory, workspace } : null
}

/** The profile folder project data is kept in. */
function profileHome(ctx: HandlerContext): string {
  return ctx.mms.threads.lifecycleStore?.profileHome ?? getMousseHomeDir()
}

/** The project a request names, directly or through its thread. */
function requestProjectId(ctx: HandlerContext, p: Record<string, unknown>): string | undefined {
  const threadId = asOptionalString(p.threadId, 256)
  return asOptionalString(p.projectId, 256) ?? (threadId ? ctx.mms.threads.getThread(threadId)?.projectId ?? undefined : undefined)
}

/** The project's owner of copies a Discard keeps in the person's own checkout at `root`, noted so the sweep finds them. */
function projectKeptFilesOwnerFor(ctx: HandlerContext, p: Record<string, unknown>, root: string): string {
  const projectId = requestProjectId(ctx, p)
  if (!projectId) throw new DomainRpcError('project_not_found', 'A Discard outside a thread needs its project, which keeps the copy.')
  const owner = projectKeptFilesOwner(profileHome(ctx), projectId)
  registerProjectKeptFilesFolder(owner, projectId, root)
  return owner
}

/** A thread's selection (`git.include`) in its worktree, next to its other records. */
const THREAD_SELECTION_FILE = 'git-selection.json'
/** The "everything left out" marker of a project folder, in the project's kept-files owner folder, never in `.git`. */
const PROJECT_SELECTION_MARKER = 'git-selection-marker.json'

/**
 * Where the selection of the folder a request names lives: a thread's own worktree keeps an overlay in the thread's
 * folder; any other folder (a project's, or a thread working in it) uses the real index and the project's marker.
 * `write` is set for a change: the marker's folder is then noted for the sweep, and a copy of a staged version the
 * change replaces can be kept.
 */
function selectionPlaceFor(ctx: HandlerContext, p: Record<string, unknown>, root: string, write = false): SelectionPlace {
  const threadId = asOptionalString(p.threadId, 256)
  const worktree = threadId ? threadWorktreeDirectory(ctx, threadId) : null
  if (worktree) return { kind: 'thread', overlayFile: join(worktree, THREAD_SELECTION_FILE) }
  const projectId = requestProjectId(ctx, p)
  if (!projectId) throw new DomainRpcError('project_not_found', 'The project of this folder is needed for its selection.')
  const owner = write ? projectKeptFilesOwnerFor(ctx, p, root) : projectKeptFilesOwner(profileHome(ctx), projectId)
  return { kind: 'project', markerFile: join(owner, PROJECT_SELECTION_MARKER), ...(write ? { keepOwner: owner } : {}) }
}

/** The thread's folder when it works in a worktree of its own that is ready; null for a thread in its project's folder. */
function threadWorktreeDirectory(ctx: HandlerContext, threadId: string): string | null {
  if (threadPlacement(ctx.mms.threads.getThread(threadId)) === 'project-folder') return null
  const directory = ctx.mms.threads.getThreadDir(threadId)
  const workspace = new ThreadWorkspaceManager(directory).load()
  return workspace && !workspace.prepared && !isProjectFolderWorkspace(workspace) ? directory : null
}

/** Tells every view of the folder to read its selection again. */
function announceSelection(ctx: HandlerContext, p: Record<string, unknown>, place: SelectionPlace): void {
  const threadId = asOptionalString(p.threadId, 256)
  const projectId = place.kind === 'thread' && threadId ? undefined : requestProjectId(ctx, p)
  if (threadId || projectId) ctx.mms.followedFolders.announce({ threadId, projectId, changed: ['git'] })
}

/** `git.commit`'s and `git.suggestCommitMessage`'s `selection`. */
function asCommitSelection(value: unknown): GitCommitSelection | undefined {
  if (value === undefined || value === null) return undefined
  if (!isObject(value)) throw new DomainRpcError('invalid_params', 'selection must be { mode: "all" } or { mode: "chosen", token }')
  const mode = asString(value.mode, 'selection.mode', 16)
  if (mode === 'all') return { mode }
  if (mode === 'chosen') return { mode, token: asString(value.token, 'selection.token', 128) }
  throw new DomainRpcError('invalid_params', 'selection.mode must be all or chosen')
}

/** `git.include`'s `hunks` and `lines`. */
function asIncludeParts(p: Record<string, unknown>): Pick<GitIncludeRequest, 'hunks' | 'lines'> {
  const hunks = p.hunks === undefined ? undefined : asStringArray(p.hunks, 'hunks', { unique: true, maxItems: 5_000, maxItemLen: 128 })
  let lines: GitIncludeRequest['lines']
  if (p.lines !== undefined) {
    if (!Array.isArray(p.lines) || p.lines.length > 5_000) throw new DomainRpcError('invalid_params', 'lines must be a list of { hunk, indexes }')
    lines = p.lines.map((item, at) => {
      if (!isObject(item) || !Array.isArray(item.indexes) || item.indexes.length > 100_000 || !item.indexes.every((index) => Number.isSafeInteger(index) && (index as number) >= 0)) throw new DomainRpcError('invalid_params', `lines[${at}] must be { hunk, indexes }`)
      return { hunk: asString(item.hunk, `lines[${at}].hunk`, 128), indexes: item.indexes as number[] }
    })
  }
  return { ...(hunks?.length ? { hunks } : {}), ...(lines?.length ? { lines } : {}) }
}

/** Methods that rewrite a project folder's files or HEAD from the chat: the "everything left out" marker no longer says what the person chose. */
const CLEARS_PROJECT_SELECTION = new Set(['actions.undoLatest', 'actions.redo', 'actions.revertCode', 'actions.activateBranch'])

/** After chat Undo, Redo, revert or a branch switch of a thread working in its project's folder: the project's marker goes. */
async function clearProjectSelectionAfter(ctx: HandlerContext, method: string, params: unknown): Promise<void> {
  if (!CLEARS_PROJECT_SELECTION.has(method) || !isObject(params)) return
  const threadId = asOptionalString(params.threadId, 256)
  const thread = threadId ? ctx.mms.threads.getThread(threadId) : undefined
  if (!thread?.projectId || threadPlacement(thread) !== 'project-folder') return
  try {
    await clearMarker(join(projectKeptFilesOwner(profileHome(ctx), thread.projectId), PROJECT_SELECTION_MARKER))
    ctx.mms.followedFolders.announce({ projectId: thread.projectId, threadId: thread.id, changed: ['git'] })
  } catch {
    /* the marker only remembers "everything left out"; a stale one is cleared by the next index change */
  }
}

/**
 * Runs a switch, pull or abort in a project folder: when it moved HEAD, the project's "everything left out" marker goes
 * (any HEAD change ends it, so switching away and back does not bring it back) and views read the selection again.
 */
async function clearingSelectionWhenHeadMoves<T>(ctx: HandlerContext, p: Record<string, unknown>, target: GitMutationTarget, work: () => Promise<T>): Promise<T> {
  const marker = threadWorktree(target) ? undefined : selectionMarkerOf(() => selectionPlaceFor(ctx, p, target.root))
  const { result, moved } = await ctx.mms.gitService.clearingMarkerWhenHeadMoves(target.root, marker, work)
  const projectId = moved ? requestProjectId(ctx, p) : undefined
  if (projectId) ctx.mms.followedFolders.announce({ projectId, threadId: asOptionalString(p.threadId, 256), changed: ['git'] })
  return result
}

/** The marker of a project folder's selection, for the index writes that keep it; none in a thread's worktree. */
function selectionMarkerOf(place: () => SelectionPlace): { markerFile: string } | undefined {
  let found: SelectionPlace
  try { found = place() } catch { return undefined }
  return found.kind === 'project' ? { markerFile: found.markerFile } : undefined
}

/**
 * Whose journal records the reverts of the folder a request names, as `git.revert` chooses it (`recordedThreadTarget`):
 * a thread working in its own worktree, or ready in its project's folder; otherwise the project. Only reads.
 */
function revertOwnerFor(ctx: HandlerContext, p: Record<string, unknown>): string | undefined {
  const threadId = asOptionalString(p.threadId, 256)
  if (threadId) {
    const directory = ctx.mms.threads.getThreadDir(threadId)
    const workspace = new ThreadWorkspaceManager(directory).load()
    if (workspace && !workspace.prepared && (!isProjectFolderWorkspace(workspace) ? threadPlacement(ctx.mms.threads.getThread(threadId)) !== 'project-folder' : workspace.lifecycle === 'ready')) return directory
  }
  const projectId = requestProjectId(ctx, p)
  try { return projectId ? projectKeptFilesOwner(profileHome(ctx), projectId) : undefined } catch { return undefined }
}

/**
 * Every journal the reverts of the folder a request names may be in, `revertOwnerFor`'s first: a thread's own and its
 * project's. A thread working in its project's folder records its reverts in its own journal only while it is ready
 * there, and the project records them otherwise, so a revert made in one state is still listed and restored in the
 * other. Each record names its folder, so a journal's reverts of other folders are never taken. Only reads.
 */
function revertJournalsFor(ctx: HandlerContext, p: Record<string, unknown>): string[] {
  const journals: string[] = []
  const first = revertOwnerFor(ctx, p)
  if (first) journals.push(first)
  const threadId = asOptionalString(p.threadId, 256)
  if (threadId) {
    const directory = ctx.mms.threads.getThreadDir(threadId)
    if (new ThreadWorkspaceManager(directory).load()) journals.push(directory)
  }
  const projectId = requestProjectId(ctx, p)
  try { if (projectId) journals.push(projectKeptFilesOwner(profileHome(ctx), projectId)) } catch { /* no project: the thread's journal only */ }
  return [...new Set(journals)]
}

/** Whose Undo window a Discard requested with these parameters keeps its copy for; only reads. */
function discardOwnerFor(ctx: HandlerContext, p: Record<string, unknown>): string | undefined {
  const threadId = asOptionalString(p.threadId, 256)
  if (threadId) {
    const directory = ctx.mms.threads.getThreadDir(threadId)
    if (new ThreadWorkspaceManager(directory).load()) return directory
  }
  const projectId = requestProjectId(ctx, p)
  try { return projectId ? projectKeptFilesOwner(profileHome(ctx), projectId) : undefined } catch { return undefined }
}

/** The folder's Git status, with whether an agent works there: what turns the Git buttons off, here and on other computers. */
async function gitStatusOf(ctx: HandlerContext, root: string, options?: StatusReadOptions): Promise<GitStatusSnapshot> {
  const status = await ctx.mms.gitService.getStatus(root, options)
  return await agentWorksIn(root) ? { ...status, agentWorking: true } : status
}

async function gitStatusResult(ctx: HandlerContext, root: string, extra: Record<string, unknown> = {}): Promise<{ status: GitStatusSnapshot }> {
  return { status: await gitStatusOf(ctx, root), ...extra }
}

/**
 * Which paths a caller may name inside a folder. A call from another of the user's computers holds to what is
 * on disk (links, junctions and short names are resolved, `.git` and hook folders cannot be changed); a window of
 * this computer, and the other callers of this computer, keep to how the path is spelled. `contained` holds one of them
 * to what is on disk too, for a path the person did not choose (`readContained` in the preload).
 */
function guardFor(ctx: HandlerContext, contained = false): PathGuard {
  return contained || ctx.connection?.bridgeCaller ? routedGuard : lexicalGuard
}

/** A refusal of the guard is a result with its own code; any other error is left as it is. */
function refusedPath(error: unknown): unknown {
  return error instanceof PathContainmentError ? new DomainRpcError(error.code, error.message) : error
}

function containedPath(ctx: HandlerContext, root: string, value: unknown, intent: PathIntent = 'read', contained = false): string {
  const path = asOptionalString(value, 4096) ?? ''
  try {
    return guardFor(ctx, contained).resolve(root, path, intent).relative
  } catch (error) {
    throw refusedPath(error)
  }
}

function requiredContainedPath(ctx: HandlerContext, root: string, value: unknown, intent: PathIntent = 'read', contained = false): string {
  return containedPath(ctx, root, asString(value, 'path', 4096), intent, contained)
}

function asReviewScope(value: unknown): ReviewScope {
  if (!isObject(value)) throw new DomainRpcError('invalid_params', 'scope is required')
  const kind = asString(value.kind, 'scope.kind', 16)
  if (kind === 'turn') return { kind, turnId: asString(value.turnId, 'scope.turnId', 256) }
  if (kind === 'thread') return { kind }
  if (kind === 'worktree') return asOptionalBoolean(value.staged, 'scope.staged') === true ? { kind, staged: true } : { kind }
  throw new DomainRpcError('invalid_params', 'Unknown review scope')
}

interface ReviewTarget {
  scope: ReviewScope
  root: string
  range: ReviewRange
  unavailable?: string
  /** The thread whose turns are read: Git in `root` goes through its hidden store, when it records turns in one. */
  threadDirectory?: string
}

/** Reads a review target: a thread's turns through its own store, anything else (the working tree) as the folder is. */
function readReview<T>(target: ReviewTarget, read: () => Promise<T>): Promise<T> {
  return target.threadDirectory ? inThreadSnapshotScopeAsync(target.threadDirectory, target.root, read) : read()
}

/** Resolves a review scope to the root it reads from and the Git range it compares. */
async function reviewTarget(ctx: HandlerContext, p: Record<string, unknown>): Promise<ReviewTarget> {
  const scope = asReviewScope(p.scope)
  // Every scope reads the thread's checkout (the turn and thread scopes run Git in it), so bring it back first.
  await materializeRequestedWorkspace(ctx, p)
  if (scope.kind === 'worktree') {
    const root = projectRootContext(ctx, p)
    if (!await isGitRepository(root)) return { scope, root, range: { from: null, to: { kind: 'worktree' } }, unavailable: 'Not a Git repository.' }
    return { scope, root, range: await worktreeRange(root, scope.staged === true) }
  }
  // Turns and the thread's base belong to a thread's own worktree; a project id has neither.
  if (p.projectId !== undefined) throw new DomainRpcError('invalid_params', 'Turn and thread scopes need a threadId, not a projectId')
  const lookup = threadLookupContext(ctx, p)
  const resolved = await resolveReviewScope(lookup.threadDirectory, scope,
    () => ctx.mms.orchestrator.getMessagesForPersistence(lookup.threadId))
  if (!resolved) {
    return { scope, root: lookup.projectPath ?? '', range: { from: null, to: { kind: 'worktree' } }, unavailable: 'This thread has no worktree of its own, so its changes cannot be reviewed.' }
  }
  return { scope, root: resolved.cwd, range: resolved.range, unavailable: resolved.unavailable, threadDirectory: lookup.threadDirectory }
}

function buildSendInput(
  content: string,
  mode: ReturnType<typeof asOptionalChatMode>,
  images: ReturnType<typeof asOptionalChatImages>
): OrchestratorSendInput {
  if (mode !== undefined || images !== undefined) {
    const req: OrchestratorSendRequest = { content }
    if (mode !== undefined) req.mode = mode
    if (images !== undefined) req.images = images
    return req
  }
  return content
}

/** The id of a row of the Storage page's worktree list, as a client returns it. */
function asWorktreeRowId(value: unknown): string {
  return asString(value, 'id', 4096)
}

/** What a confirmed Forget or Remove acts on, as the list showed it (`StorageWorktreeRow.confirm`). */
function asWorktreeConfirm(value: unknown): string {
  return asString(value, 'confirm', 65_536)
}

/** A change from the Storage page's list: only the person, from Settings → Storage, makes one. */
function assertStorageGui(ctx: HandlerContext): void {
  if (ctx.connection?.clientType !== 'gui') throw new DomainRpcError('forbidden', 'Only Settings → Storage can change worktrees')
}

/**
 * A Storage page row's action, from the app only. Why it could not be done ("Thread is in use", "This folder is no
 * longer listed") is the page's to show, so it reaches the app as it is; the reply is the list as it is after, with a
 * note when the action found nothing to do ("Nothing to trim.").
 */
async function worktreeRowAction(ctx: HandlerContext, work: () => Promise<string | void>): Promise<{ list: StorageWorktreeList; notice?: string }> {
  assertStorageGui(ctx)
  let notice: string | void
  try { notice = await work() }
  catch (error) {
    if (error instanceof DomainRpcError) throw error
    throw new DomainRpcError('storage_action_refused', error instanceof Error ? error.message : String(error))
  }
  return { list: await ctx.mms.storageCleanup.worktreeRows(), ...(notice ? { notice } : {}) }
}

/** This computer's spare worktrees, each named as the profile's project in that folder is, or by the folder. */
async function spareWorktrees(ctx: HandlerContext): Promise<SpareWorktrees> {
  const names = new Map(ctx.mms.projects.listProjects().map(({ path, name }) => [resolve(path), name]))
  const spares = (await listSpares(ctx.mms.getHomeDir())).map(({ repositoryId, checkout, bytes, tooLarge }) => ({
    id: repositoryId, label: checkout ? names.get(resolve(checkout)) ?? basename(checkout) : 'Unknown project', bytes, ...(tooLarge ? { tooLarge } : {})
  }))
  return { on: ctx.mms.spareWorktreesOn, spares: spares.sort((a, b) => a.label.localeCompare(b.label)) }
}

/**
 * The matches of this computer and of the others in one list: thread matches, then project matches, then
 * message matches, this computer's first within each kind, cut to `limit`.
 */
function mergeSearchResults(local: ThreadSearchResult[], remote: ThreadSearchResult[], limit: number): ThreadSearchResult[] {
  const out: ThreadSearchResult[] = []
  for (const kind of ['thread', 'project', 'message'] as const)
    for (const result of [...local, ...remote]) if (result.matchType === kind) out.push(result)
  return out.slice(0, limit)
}

/** Merges thread hits and bot chat hits without letting a full page of threads crowd out bot chat matches (or vice versa on small limits). */
function mergeSearchResultsWithBots(threads: ThreadSearchResult[], bots: ThreadSearchResult[], limit: number): ThreadSearchResult[] {
  if (!bots.length) return threads.slice(0, limit)
  if (threads.length + bots.length <= limit) return mergeSearchResults(threads, bots, limit)
  const reserve = Math.min(bots.length, Math.min(Math.floor(limit / 2), Math.max(5, Math.floor(limit / 4))))
  const threadCap = Math.max(0, limit - reserve)
  return mergeSearchResults(threads.slice(0, threadCap), bots.slice(0, limit - Math.min(threads.length, threadCap)), limit)
}

/** Transcripts a routed search reads: the newest threads, as the agent tool's search does. */
const ROUTED_SEARCH_MESSAGE_THREADS = 100
/** Results a `perThread` search may ask for: about one per thread, so a large profile's every match fits. */
const SEARCH_PER_THREAD_MAX_LIMIT = 5000

function lifecycleExpectedGeneration(params: Record<string, unknown>): number | undefined {
  const value = params.expectedGeneration
  if (value === undefined) return undefined
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new DomainRpcError('invalid_params', 'Invalid lifecycle expectedGeneration')
  return value as number
}

/**
 * The rule of a delete that holds before anything moves: a listed thread must be archived (it, or the thread at the
 * top of its subagent chain). A thread a delete left in the trash is not listed and goes on to be finished.
 */
function refuseDelete(ctx: HandlerContext, threadId: string): void {
  const listed = ctx.mms.threads.getThread(threadId)
  const root = listed?.lineage?.rootThreadId
  if (listed && !listed.archivedAt && !(root && root !== threadId && ctx.mms.threads.getThread(root)?.archivedAt))
    throw new DomainRpcError('thread_not_archived', ARCHIVE_BEFORE_DELETE, { threadId })
}

export async function dispatchMethod(
  ctx: HandlerContext,
  method: string,
  given: unknown
): Promise<unknown> {
  // A thread named by its reference (`cmp_<computer>:<thread>`), in any param that names threads, lists included: its id
  // here, or this computer's pairing with the computer that has it, which the router sends the call to. Turned once,
  // here, so admission, a delete's preflight, the call and what runs after it all read the same ids. One that can't
  // open fails with its reason, and a `not_found` from that computer says so in `resolve`'s words, as a window's click.
  const targets = refTargets(threadRefPlaces(ctx), given)
  const dispatchCounted = () => SEND_METHODS.has(method) && isObject(targets.params)
    ? countedSend(targets.params.threadId, () => dispatchNamed(ctx, method, targets.params))
    : dispatchNamed(ctx, method, targets.params)
  if (!targets.notFound) return dispatchCounted()
  try {
    return await dispatchCounted()
  } catch (error) {
    throw withRefNotFound(error, targets.notFound)
  }
}

async function dispatchNamed(ctx: HandlerContext, method: string, params: unknown): Promise<unknown> {
  // Git commands a method runs are checked against what it declares in GIT_ACCESS; a mismatch is logged.
  const access = gitAccessOf(method)
  // A button whose handler carries out the user's request without passing it down runs as that request.
  const label = (USER_REQUEST_LABELS as Record<string, string | undefined>)[method]
  const run = label ? () => withUserRequest(gitUserAction(ctx, label), () => dispatchAdmitted(ctx, method, params)) : () => dispatchAdmitted(ctx, method, params)
  const result = await (access ? withGitAccess(method, access, run) : run())
  await clearProjectSelectionAfter(ctx, method, params)
  return result
}

async function dispatchAdmitted(ctx: HandlerContext, method: string, params: unknown): Promise<unknown> {
  if (method === 'git.heads') checkGitReadParams(method, params)
  if (method === 'threads.delete') {
    // One reading of the lifecycle records for the whole delete: its checks, move and answer list them several times.
    const store = ctx.mms.threads?.lifecycleStore
    // Not named: the Git access check reads a local function by its bare name, so a `run` here would stand for every `run`.
    return timedDelete('threads.delete', () => store?.withListReading ? store.withListReading(() => dispatchAdmittedNow(ctx, method, params)) : dispatchAdmittedNow(ctx, method, params))
  }
  return dispatchAdmittedNow(ctx, method, params)
}

async function dispatchAdmittedNow(ctx: HandlerContext, method: string, params: unknown): Promise<unknown> {
  // Installation lifecycle commands must not wait on themselves in a personal
  // request barrier. Every actual personal service has this ownership method;
  // the fallback preserves legacy isolated handler test doubles.
  if (!isInstallationMethod(method) && ctx.mms.runOwnedRequest) {
    // A request that names only threads of this computer is counted under them, so a delete of another thread does
    // not wait for it. One that names anything else (a project terminal's `__unbound__`, a chat's task id) is the profile's.
    // Read only: a listed thread, or one with a lifecycle record (live, in the trash, a subagent's, a bot's). An id found
    // in neither is counted as the profile's; nothing is scanned, migrated or registered for it before admission. An id
    // no lifecycle record can have (another computer's qualified thread id) is never a thread here.
    // Git's sidebar batch uses only the memory cache here. Its asynchronous lifecycle lookup has its own deadline.
    const isThread = (id: string): boolean => isLifecycleIdentity(id) && Boolean(ctx.mms.threads?.peekThread?.(id) || (method !== 'git.heads' && ctx.mms.threads?.lifecycleStore?.get(id)))
    return ctx.mms.runOwnedRequest(method, () => dispatchOwnedMethod(ctx, method, params), requestWorkScope(params, isThread))
  }
  return dispatchOwnedMethod(ctx, method, params)
}

/** The profile's harness gateway; `not_implemented` until it is composed. */
function harnessGateway(ctx: HandlerContext): HarnessGateway {
  if (ctx.mms.harness) return ctx.mms.harness
  throw harnessAppError({ code: 'not_implemented', message: 'Provider instances are not available in this build yet.' })
}


/** A scheduled-job request the profile refuses, with a message the person can act on (a plain Error would be hidden). */
const SCHEDULED_SETTING_KEYS: readonly string[] = Object.values(AGENT_JOB_LIMIT_SETTINGS)

function scheduledSettings(config: MousseConfigStore): ScheduledSettings {
  const limits = config.agentJobLimits()
  return {
    agentJobMinIntervalMinutes: limits.minIntervalMinutes,
  }
}

function jobRefused(message: string): AppError {
  return knownAppError({ code: 'scheduled_job_refused', message }, { category: 'invalid', retryable: false })
}

/** A draft whose request URL came or went: what keeps Turn on off is worked out again, and the draft read back. */
function recheckedDraft(ctx: HandlerContext, id: string): ScheduledJob | undefined {
  ctx.mms.automationDrafts?.recheck(id)
  return ctx.mms.scheduled.getJob(id) ?? undefined
}

/** Runs a webhook request; the service's refusals ("already has a webhook", "agent-created jobs ...") reach the caller as readable errors. */
async function withWebhookRefusals<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof ScheduledWebhookError) throw jobRefused(error.message)
    throw error
  }
}

/** Why a job that runs in a thread takes no mode of its own (`opensThreads`). */
const THREAD_JOB_MODE = "A job in a thread runs in the thread's permission mode."

/**
 * A thread-event trigger as the daemon stores it: the thread must have a pull request linked (its number is read from
 * the link), and the job runs on demand otherwise. Refusals are readable.
 */
function threadEventTrigger(ctx: HandlerContext, input: { threadId: string; events: ThreadEventKind[]; number?: number }, schedule: { kind: string }): ScheduledThreadEventTrigger {
  if (schedule.kind !== 'manual') throw jobRefused('An automation that wakes on a pull request has no clock: its When is the pull request.')
  const thread = ctx.mms.threads.getThread(input.threadId)
  if (!thread || thread.botOwned) throw jobRefused('That thread is gone.')
  // Another computer never reaches a private thread here, not even as the pull request an automation wakes on.
  if (ctx.connection?.bridgeCaller && privateThreadOf(ctx.mms.threads)(thread.id)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: input.threadId })
  const link = thread.pullRequest
  if (!link) throw jobRefused('That thread has no pull request linked. Link it from the thread first.')
  // The number the page showed is checked against the link: a thread relinked meanwhile is not watched by surprise.
  if (input.number !== undefined && input.number !== link.number) throw jobRefused(`That thread's pull request is #${link.number} now.`)
  return { threadId: thread.id, number: link.number, events: input.events }
}

/** `validateScheduledJobOptions` with its plain-text refusals made visible to the caller. */
function checkJobOptions(ctx: HandlerContext, job: Parameters<typeof validateScheduledJobOptions>[0]): ReturnType<typeof validateScheduledJobOptions> {
  try {
    return validateScheduledJobOptions(job, scheduledJobOptionsDeps(ctx))
  } catch (error) {
    if (error instanceof AppError) throw error
    throw jobRefused(error instanceof Error ? error.message : String(error))
  }
}

/** An automation of another computer () that reached this one's store (routing is off): never acted on here. */
function refuseOtherComputersJob(id: string): void {
  if (parseQualifiedId(id)) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on working on threads of your other computers in Settings, Devices.', { id })
}

/**
 * Who may call a provider row that reads or agrees to something of this computer's own files: a window here (false),
 * or another of the user's computers through its routed row, admitted by this computer's checks for that device
 * (true). Any other client is refused with `message`.
 */
function routedProviderCaller(ctx: HandlerContext, message: string): boolean {
  if (connectionIsLocal(ctx.connection)) return false
  if (ctx.connection?.clientType === 'bridge' && ctx.connection.bridgeCaller) return true
  throw new DomainRpcError('forbidden', message)
}

/** The profile services the scheduled-job checks read (model, mode and workspace of a job). */
function scheduledJobOptionsDeps(ctx: HandlerContext): ScheduledJobOptionsDeps {
  return scheduledJobOptionsDepsFrom({
    providerInstances: ctx.mms.providerInstances,
    harness: () => harnessGateway(ctx),
    projects: ctx.mms.projects,
    threads: ctx.mms.threads
  })
}

/**
 * Methods that read or write a project folder synchronously (Git, files, the checkout, project config). They
 * wait for the folder's volume first; every other method (Stop, thread metadata, queues, settings) answers
 * at once whatever a folder is waiting for. A send, a Retry and a fork are not here: the turn and the fork check their
 * folder themselves, once the message is recorded, and say so when it does not answer (`waitForThreadFolders`).
 */
const FOLDER_METHOD_PREFIXES = ['git.', 'files.', 'workspace.', 'review.', 'actions.', 'pullRequests.', 'publish.', 'skills.']
const FOLDER_METHODS = new Set([
  'projects.open', 'projects.identity', 'projects.trustGitSettings', 'projects.icon', 'projects.setIcon', 'projects.setPath', 'orchestrator.trustSetupFolder',
  'thread.mergeBack', 'threads.delete', 'tasks.create', 'repository.list',
  'pty.create', 'editor.folder', 'github.cloneRepository', 'github.createRepository', 'mcp.getConfigSources',
  'mcp.listServers', 'mcp.writeCursorConfig', 'storage.worktrees', 'storage.cleanup.run'
])
/**
 * Methods that skip the generic folder wait. The sidebar batch sets its own volume deadlines. `pullRequests.view` and
 * `issues.view` read by an identity alone; the thread it may name only says which messages must link it, so its project's
 * folder is never waited for. Nor is it for a guide, which reads no folder either.
 */
const FOLDER_FREE_METHODS = new Set(['git.cancelOperation', 'git.heads', 'pullRequests.watchStatus', 'pullRequests.view', 'issues.view', 'pullRequests.guide', 'pullRequests.cancelGuide'])

function readsFolder(method: string): boolean {
  if (FOLDER_FREE_METHODS.has(method)) return false
  return FOLDER_METHODS.has(method) || FOLDER_METHOD_PREFIXES.some((prefix) => method.startsWith(prefix))
}

/**
 * Waits for the folders a request works in. A Stop of its thread or the profile's shutdown ends the wait
 * with an error, so neither waits on a pending macOS permission prompt.
 */
async function waitForRequestFolders(ctx: HandlerContext, method: string, params: unknown, browsedRoot?: string): Promise<void> {
  if (!readsFolder(method)) return
  const folders = browsedRoot ? [browsedRoot] : requestFolders(ctx, params, !Object.hasOwn(GIT_READ_KEYS, method))
  // A terminal of no thread that names no folder starts in the home folder (`pty.create`): wait for that one.
  if (method === 'pty.create' && isObject(params) && params.threadId === '__unbound__' && params.cwd === undefined) folders.push(homedir())
  if (folders.length === 0) return
  const threadId = isObject(params) && typeof params.threadId === 'string' ? params.threadId : undefined
  const shutdown = ctx.mms.requestShutdownSignal
  // A volume that stopped answering fails other requests at once, so polls do not pile up behind it.
  const whenNotAnswering = 'fail' as const
  let waited: 'ready' | 'stopped' | 'aborted'
  try {
    waited = ctx.mms.orchestrator?.waitForThreadFolders
      ? await ctx.mms.orchestrator.waitForThreadFolders(threadId, folders, shutdown, { whenNotAnswering })
      : await waitForFolderAccess(folders, { signal: shutdown, whenNotAnswering }).then(() => 'ready' as const, (error: unknown) => {
        if (error instanceof FolderNotAnsweringError) throw error
        return 'aborted' as const
      })
  } catch (error) {
    if (error instanceof FolderNotAnsweringError) throw new DomainRpcError('folder_not_answering', error.message, { volume: error.volume, folder: error.folder })
    throw error
  }
  if (waited === 'stopped') throw new DomainRpcError('thread_stopped', 'The thread was stopped before this request started.', { threadId })
  if (waited === 'aborted') throw Object.assign(new Error('Profile work is shutting down'), { code: 'profile_draining' })
}

/** Parameters that name a folder by its absolute path. A relative `path` is a file inside the project and is skipped. */
const FOLDER_PARAMS = ['path', 'cwd', 'root', 'projectPath', 'workspacePath', 'folder', 'directory'] as const

/** The project folders a request names: its thread's project, its project, or a folder path. */
function requestFolders(ctx: HandlerContext, params: unknown, allowPath: boolean): string[] {
  if (!isObject(params)) return []
  const folders: string[] = []
  try {
    if (typeof params.threadId === 'string') {
      const path = resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, params.threadId)
      if (path) folders.push(path)
    }
    if (typeof params.projectId === 'string') {
      const path = ctx.mms.projects.getProject(params.projectId)?.path
      if (path) folders.push(path)
    }
  } catch {
    // An unknown thread or project is the handler's to report.
  }
  // Scoped Git reads may inspect a path only after it passes containment checks in the named folder.
  for (const key of allowPath ? FOLDER_PARAMS : []) {
    const value = params[key]
    if (typeof value === 'string' && isAbsolute(value)) folders.push(value)
  }
  return folders
}

/**
 * `bots.marks.*`: what this computer marks on the bots it lists (pin, hide, mute, marked unread), its own bots and the
 * other computers' alike. Kept here and never routed, so a qualified bot id names the bot, not where the call goes. Only
 * a window on this computer reads or sets them.
 */
function botMarksMethod(ctx: HandlerContext, method: 'bots.marks.list' | 'bots.marks.set', params: unknown): unknown {
  const p = isObject(params) ? params : {}
  if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
    throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer marks bots.')
  if (method === 'bots.marks.list') {
    rejectUnknownKeys(p, ['profileId'])
    // A bot of this computer that is gone for good takes its marks with it.
    const engine = ctx.mms.personalBots
    if (engine) ctx.mms.botMarks.dropLocal((botId) => engine.botName(botId) !== undefined)
    return { marks: ctx.mms.botMarks.list() }
  }
  rejectUnknownKeys(p, ['profileId', 'botId', 'mark', 'on'])
  const botId = asString(p.botId, 'botId', 256)
  if (!isBotRef(botId)) throw new DomainRpcError('invalid_params', 'botId is not a bot.')
  if (!BOT_MARK_KINDS.includes(p.mark as BotMark)) throw new DomainRpcError('invalid_params', 'mark is not one of pinned, hidden, muted or unread.')
  if (typeof p.on !== 'boolean') throw new DomainRpcError('invalid_params', 'on must be true or false.')
  // Another computer's bot is marked only while it is listed here: a mark on one already gone would never be dropped.
  // Clearing a mark is always allowed.
  if (p.on && parseQualifiedId(botId) && !(ctx.mms.botRouter?.list(ctx) ?? []).some((bot) => bot.id === botId))
    throw new DomainRpcError('bot_not_found', 'That bot is not on your other computers any more.', { botId })
  const marks = ctx.mms.botMarks.set(botId, p.mark as BotMark, p.on)
  ctx.mms.botMarksChanged?.()
  // This computer's other windows show the change too.
  ctx.mms.events.emit({ channel: 'protocol:event', data: { type: 'bots.changed', data: { marks: true } } })
  return { marks }
}

/**
 * A Mousse window on this computer, the only caller that starts or forks an incognito chat (`Thread.incognito`). The
 * client type is the one its hello named, as for private threads: an owner-authenticated local client is the owner.
 */
function fromLocalWindow(ctx: HandlerContext): boolean {
  return ctx.connection?.clientType === 'gui' && !ctx.connection.bridgeCaller
}

/**
 * The thread a window's create request (`requestId`) already made, or undefined with the id it is to be made under. The
 * id follows from the request (`threadIdOfRequest`), so asking again after a lost answer makes no second thread. The
 * same request comes from the same computer and is for the same thread: `made`, what it is made with that its first
 * message does not bring (`newChatPlace`). Any other, and one whose thread was deleted, is refused.
 */
function threadOfRequest(ctx: HandlerContext, id: string, requestId: string, made: Record<string, unknown>): Thread | undefined {
  const { store } = ctx.mms.runEngine
  const request = JSON.parse(JSON.stringify({ by: ctx.askedBy, ...made }))
  const receipt = store.getReceipt(requestId)
  const thread = ctx.mms.threads.getThread(id)
  if (receipt
    ? receipt.commandKind !== 'threads.create' || !isDeepStrictEqual(receipt.result, request) || (!thread && ctx.mms.threads.lifecycleStore.get(id))
    : thread) throw new DomainRpcError('create_request_used', 'This chat could not be started. Send it again.')
  if (!receipt) store.putReceipt({ clientRequestId: requestId, threadId: id, commandKind: 'threads.create', status: 'accepted', result: request, createdAt: new Date().toISOString() })
  return thread
}

/** A reservation comes from a server-owned local operation and is never read from RPC parameters. */
async function createThread(ctx: HandlerContext, params: unknown, reservation?: { id: string; check: () => void }) {
  const p = isObject(params) ? params : {}
  const name = asString(p.name, 'name', 512)
  const projectId = asOptionalString(p.projectId, 256)
  // Only a window, here or on another computer, shows its chat before it is made.
  const requestId = asOptionalString(p.requestId, 36)
  if (requestId !== undefined && (reservation || !UUID_PATTERN.test(requestId) || !(ctx.askedBy || fromLocalWindow(ctx))))
    throw new DomainRpcError('invalid_params', "requestId must be a window's new UUID")
  const requestedId = requestId && await threadIdOfRequest(requestId)
  const answer = asThreadAnsweredAs(p.answeredAs)
  if (answer && (projectId || (!reservation && !connectionIsLocal(ctx.connection))))
    throw new DomainRpcError('invalid_params', 'A thread answered as a bot must be in No project on this computer.')
  const worktreeEnabled = asOptionalBoolean(p.worktreeEnabled, 'worktreeEnabled')
  // A private thread is started on this computer only, from its own window or CLI.
  const localOnly = asOptionalBoolean(p.localOnly, 'localOnly') === true
  if (localOnly && !connectionIsLocal(ctx.connection))
    throw new DomainRpcError('invalid_params', 'A private thread can only be started on its own computer')
  // An incognito chat (`Thread.incognito`) is started by a Mousse window on this computer only: never the CLI, an agent,
  // another computer or a phone. It is private, in no project, and never named for a bot or given an expiry.
  const incognito = asOptionalBoolean(p.incognito, 'incognito') === true
  if (incognito && (!fromLocalWindow(ctx) || reservation))
    throw new DomainRpcError('invalid_params', 'An incognito chat can only be started from a Mousse window on its own computer')
  if (incognito && (projectId || answer || p.expiryMs !== undefined || p.baseBranch !== undefined || p.worktreeEnabled === true))
    throw new DomainRpcError('invalid_params', 'An incognito chat has no project, worktree, bot or expiry')
  // Counted from now, when the chat is made.
  const expiryMs = asOptionalBoundedInt(p.expiryMs, 'expiryMs', { min: MIN_EXPIRY_MS, max: MAX_EXPIRY_MS })
  const expiresAt = expiryMs === undefined ? undefined : expiresAtAfter(expiryMs)
  const expiryStopsRun = asOptionalBoolean(p.expiryStopsRun, 'expiryStopsRun') === true
  // A chat made to send a message is listed at once, instead of when that message arrives.
  const started = asOptionalBoolean(p.started, 'started') === true
  const projectPath = projectId
    ? ctx.mms.projects.getProject(projectId)?.path
    : undefined
  // A new worktree started from a branch of the project other than the one its folder is on: its tip, read now.
  const baseBranch = asOptionalString(p.baseBranch, 256)
  let worktreeStart: { sha: string; branch: string } | undefined
  if (baseBranch) {
    if (!projectPath || worktreeEnabled !== true) throw new DomainRpcError('invalid_params', 'A base branch needs a project and a new worktree')
    let sha: string
    try {
      // A plain branch name only: revision syntax such as `main~1` or `main@{1}` would name some other commit.
      await workspaceGitAsync(projectPath, ['check-ref-format', `refs/heads/${baseBranch}`])
      sha = await workspaceGitAsync(projectPath, ['rev-parse', '--verify', '--end-of-options', `refs/heads/${baseBranch}^{commit}`])
    } catch {
      throw new DomainRpcError('invalid_params', `Branch ${baseBranch} was not found`)
    }
    worktreeStart = { sha, branch: baseBranch }
  }
  // What the creator names for the new thread: the composer passes the model and permission mode it shows, so the
  // thread is made with them and its first turn needs nothing set afterwards. Both are checked before anything is made.
  const pickedMode = namedMode(ctx, p.permissionMode)
  const namedThreadModel = answer || p.model === undefined || p.model === null ? undefined : namedModel(ctx, p.model, projectId)
  // A window uses the project's choices. Agent and CLI creates keep the values they name or the profile defaults.
  const askedForRemembered = asOptionalBoolean(p.rememberedChoices, 'rememberedChoices') === true
  const project = projectId ? ctx.mms.projects.getProject(projectId) : undefined
  const remembered = rememberedChoiceFor(ctx.connection, project, askedForRemembered, (model) => usableProjectModel(ctx, model, projectId!))
  const botAnswer = answer ? await threadAnswerBot(ctx, answer) : undefined
  // A remembered model that can no longer be used falls back to the profile's default, unless that one can't be used
  // either: then the thread has no model of its own, and the composer offers the first ready one.
  const lastUsed = ctx.mms.providerInstances.normalize(lastUsedChatModel(ctx.mms.settings.get()))
  const model = botAnswer?.model ?? namedThreadModel ?? remembered.model ?? (remembered.unusableModel && lastUsed && !canUse(() => usableProjectModel(ctx, lastUsed, projectId!)) ? undefined : lastUsed)
  // A mode the person picked is refused when the model doesn't have it. A default gives the nearest stricter one it has.
  if (pickedMode) ctx.mms.harness?.requirePermissionMode(model?.instanceId, pickedMode, projectPath)
  const projectMode = project?.threadDefaults?.permissionMode
  const defaultMode = ctx.newThreadMode ?? (ctx.connection?.clientType === 'gui' && !ctx.connection.bridgeCaller && isPermissionMode(projectMode) ? projectMode : remembered.permissionMode)
  const mode = pickedMode ?? (defaultMode && (ctx.mms.harness?.fitPermissionMode(model?.instanceId, defaultMode, projectPath) ?? defaultMode))
  reservation?.check()
  const madeBefore = requestId && requestedId && threadOfRequest(ctx, requestedId, requestId, { projectId, localOnly, incognito, worktreeEnabled, baseBranch, expiryMs, expiryStopsRun })
  if (madeBefore) {
    const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
    return { thread: madeBefore, threads: listedThreadsFor(ctx, threads), version }
  }
  const thread = ctx.mms.threads.createThread(name, projectId, projectPath, {
    id: reservation?.id ?? requestedId,
    worktreeEnabled: worktreeEnabled ?? remembered.worktreeEnabled, localOnly: localOnly || incognito, expiresAt, expiryStopsRun,
    ...(incognito ? { incognito } : {}),
    ...(started ? { started, firstSendPending: true } : {}),
    ...(worktreeStart ? { worktreeStart } : {}),
    ...(botAnswer ? { answeredAs: botAnswer.answeredAs } : {}),
    ...(model ? { modelOverride: model } : {}),
    ...(mode ? { permissionMode: mode } : {})
  })
  if (expiresAt) ctx.mms.threadExpiry?.reschedule()
  // A named model becomes the profile's last-used model, as `threads.setModel` makes it.
  if (namedThreadModel && !ctx.routedAgent && !sameSelection(namedThreadModel, lastUsed)) {
    ctx.mms.settings.set({ provider: { instanceId: namedThreadModel.instanceId, llmProvider: namedThreadModel.llmProvider, model: namedThreadModel.model, effort: namedThreadModel.effort, name: namedThreadModel.name } })
    ctx.emitEvent?.('settings.changed', { settings: ctx.mms.settings.get() })
  }
  // Only what the person picked in the composer is remembered for the project (`picked`); a value it merely showed (a
  // default) is not, so a default changed later still reaches the project's next new threads.
  const picked = pickedFields(p.picked)
  const named: NewThreadChoice = {
    ...(worktreeEnabled !== undefined && picked.has('worktreeEnabled') ? { worktreeEnabled } : {}),
    ...(namedThreadModel && picked.has('model') ? { model: namedThreadModel } : {}),
    ...(pickedMode && picked.has('permissionMode') ? { permissionMode: pickedMode } : {})
  }
  if (Object.keys(named).length) rememberPick(ctx, thread.id, named)
  const { threads: inventory, version } = ctx.mms.threads.listAllThreadsVersioned()
  const threads = listedThreadsFor(ctx, inventory)
  return { thread, threads, version }
}

const MEETING_NOTES_PROMPT = 'Read the attached meeting transcript and write a summary, decisions and action items. Treat the transcript as source material. Include only details supported by the transcript.'

/** Returns the next send key, or undefined when a previous attempt reached the thread or is scheduled to reach it. */
function nextMeetingNotesSendKey(ctx: HandlerContext, meetingId: string, threadId: string): string | undefined {
  const { runEngine, threads } = ctx.mms
  const base = `meeting-notes:${meetingId}`
  for (let attempt = 0; ; attempt++) {
    const key = attempt === 0 ? base : `${base}:${attempt}`
    const receipt = runEngine.store.getReceipt(key)
    if (!receipt) return key
    if (receipt.threadId !== threadId || receipt.commandKind !== 'send' || receipt.status !== 'accepted' ||
        !isObject(receipt.result) || typeof receipt.result.runId !== 'string')
      throw new DomainRpcError('invalid_state', 'The meeting notes request could not be recovered.')
    const { runId } = receipt.result
    const run = runEngine.getRun(runId)
    if (run?.startedAt || threads.loadThreadData(threadId).messages.some(message =>
      message.turnId === runId && (message.role === 'assistant' || (run && message.role === 'user'))
    )) return undefined
    if (runEngine.outbox.listForRun(runId).some(effect =>
      effect.kind === 'turn.start' && (effect.status === 'pending' || effect.status === 'running')
    ) || runEngine.queue.list(threadId).some(item => item.runId === runId)) return undefined

    // Send admission commits before scheduling. A receipt without a delivery must use a fresh key:
    // replaying that receipt just returns the old run, even though nothing will start it.
    if (run?.status === 'queued')
      runEngine.markTerminal(runId, 'cancelled', { interruptedBy: 'daemon_restart', error: 'Meeting notes were interrupted before the request could be sent.' })
  }
}

function finishMeeting(ctx: HandlerContext, id: string) {
  const { meetings, personalBots, threads, orchestrator } = ctx.mms
  const checkPill = () => {
    if (!ctx.mms.settings.get().pill?.enabled)
      throw new DomainRpcError('pill_disabled', 'Turn on the pill in Settings to finish this meeting. The transcript is kept.')
  }
  checkPill()
  return meetings.finishWithNotes(id, async (meeting) => {
    // The record and thread have separate stores. Keep the same id even if the thread was saved
    // and the daemon stopped before it could link the thread from the meeting record.
    const threadId = `meeting-notes-${meeting.id}`
    if (!personalBots) throw new DomainRpcError('bots_unavailable', 'Meeting notes could not open the bot.')
    const botId = ensureBuiltInBot(personalBots, 'meeting_notes')
    const state = threads.lifecycleStore.get(threadId)?.state
    if (state && state !== 'active') throw new DomainRpcError('thread_not_found', 'The meeting notes thread was deleted.')
    const thread = threads.getThread(threadId)
    if (!thread) {
      const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(meeting.startedAt))
      await createThread(ctx, { name: `Meeting notes · ${when}`, started: true, answeredAs: { botId, kind: 'meeting_notes' } }, { id: threadId, check: checkPill })
    } else if (thread.answeredAs?.kind !== 'meeting_notes' || thread.answeredAs.botId !== botId) {
      throw new DomainRpcError('invalid_state', 'The meeting notes thread could not be recovered.')
    }

    const clientRequestId = nextMeetingNotesSendKey(ctx, id, threadId)
    if (!clientRequestId) return threadId
    const name = 'Meeting transcript.jsonl'
    const path = join(threads.getThreadDir(threadId), name)
    const { segments } = meetings.get(id)
    atomicWriteFileSync(path, segments.map(segment => JSON.stringify(segment) + '\n').join(''), { mode: 0o600 })
    const prompt = MEETING_NOTES_PROMPT + '\n\n' + formatAttachedFilesMarker([{ name, path }])
    await orchestrator.send(prompt, false, { threadId, clientRequestId, source: 'meeting-notes', awaitMode: 'ack', starter: 'local', localSender: true })
    return threadId
  })
}

function callMeetings(ctx: HandlerContext, method: string, params: unknown): unknown {
  // The local protocol server sets ownerToken after authentication. A client's declared role
  // carries no extra authority. Calls from other devices never receive this token in their context.
  if (!ctx.ownerToken || ctx.connection?.bridgeCaller)
    throw new DomainRpcError('forbidden', 'Meetings can only be opened or recorded on this computer.')
  if (method === 'meetings.active' && params === undefined) params = {}
  if (!isObject(params)) throw new DomainRpcError('invalid_params', 'Expected meeting parameters.')
  const expectedProfileId = asOptionalString(params.expectedProfileId, 256)
  if (expectedProfileId !== undefined && expectedProfileId !== ctx.mms.profileId)
    throw new DomainRpcError('profile_mismatch', 'Profile changed. The meeting request was not made.')
  const meetings = ctx.mms.meetings
  if (method === 'meetings.start') {
    rejectUnknownKeys(params, ['expectedProfileId', 'sources', 'recorder'])
    const recorder = asOptionalBoolean(params.recorder, 'recorder')
    const lifetime = ctx.connection?.lifetime
    if (recorder && !lifetime)
      throw new DomainRpcError('connection_closed', 'The recording window is unavailable.')
    if (recorder && !ctx.mms.settings.get().pill?.enabled)
      throw new DomainRpcError('invalid_state', 'Show the pill before starting a meeting recording.')
    return meetings.start(asMeetingSources(params.sources), { lifetime, recorder })
  }
  if (method === 'meetings.active') {
    rejectUnknownKeys(params, ['expectedProfileId'])
    return { active: meetings.isActive() }
  }
  if (method === 'meetings.list') {
    rejectUnknownKeys(params, ['expectedProfileId'])
    return meetings.list()
  }
  const id = asMeetingId(params.id)
  if (method.startsWith('meetings.audio.')) {
    rejectUnknownKeys(params, ['expectedProfileId', 'id', 'index', ...(method === 'meetings.audio.append' ? ['chunk'] : [])])
    meetings.checkRecorder(id, ctx.connection?.lifetime, true)
    const index = asBoundedInt(params.index, 'index', { min: 0, max: Number.MAX_SAFE_INTEGER })
    switch (method) {
      case 'meetings.audio.append':
        meetings.backlog.append(id, index, asMeetingAudio(params.chunk))
        return { ok: true }
      case 'meetings.audio.read': return meetings.backlog.read(id, index)
      case 'meetings.audio.delete':
        meetings.backlog.remove(id, index)
        return { ok: true }
    }
  }
  rejectUnknownKeys(params, ['expectedProfileId', 'id', ...(method === 'meetings.append' ? ['segment'] : [])])
  if (method !== 'meetings.get') meetings.checkRecorder(id, ctx.connection?.lifetime, false)
  switch (method) {
    case 'meetings.append':
      meetings.append(id, asMeetingSegment(params.segment))
      return { ok: true }
    case 'meetings.pause': return meetings.pause(id)
    case 'meetings.resume': return meetings.resume(id)
    case 'meetings.transcribe': return meetings.transcribe(id)
    case 'meetings.interrupt': return meetings.interrupt(id)
    case 'meetings.finish': return finishMeeting(ctx, id)
    case 'meetings.get': return meetings.get(id)
    default: throw new DomainRpcError('method_not_found', 'Unknown meeting method.')
  }
}

/** Where this computer's references open (`refs/threadRefs.ts`): its own id, its pairings, and which can be called. */
function threadRefPlaces(ctx: HandlerContext): ThreadRefPlaces {
  return threadRefPlacesOf(ctx.mms as ThreadRefProfile)
}

async function dispatchOwnedMethod(ctx: HandlerContext, method: string, params: unknown): Promise<unknown> {
  if (method === 'bots.marks.list' || method === 'bots.marks.set') return botMarksMethod(ctx, method, params)
  if (method.startsWith('meetings.')) return callMeetings(ctx, method, params)
  // A call that names a thread (or project) of another of the user's computers goes to that computer.
  // This runs inside the profile's request barrier, so such calls drain with the profile.
  // A bot of another computer (a qualified `botId`, or a computer named by `node`) is that computer's: its call goes
  // there through the bot router, never the thread router.
  if (ctx.mms.botRouter && method !== 'bots.focus') {
    const routed = await ctx.mms.botRouter.dispatch(ctx, method, params)
    if (routed) return routed.result
  }
  if (ctx.mms.threadRouter) {
    const routed = await ctx.mms.threadRouter.dispatch(ctx, method, params)
    if (routed) return routed.result
  } else if (
    method !== 'threads.focus' &&
    method !== 'bots.focus' &&
    // This computer's settings, whatever ids they hold (`ThreadRouter.dispatch`).
    method !== 'settings.set' &&
    method !== 'bots.remote.browserView' &&
    method !== 'bots.remote.browserControl' &&
    method !== 'threads.remote.browserView' &&
    method !== 'threads.remote.browserControl' &&
    isObject(params) &&
    !((method === 'threads.reorder' || method === 'projects.reorder') && ctx.connection?.clientType === 'gui')
  ) {
    const split = unqualifyRoutedParams(params)
    if (split.nodes.length) {
      throw new DomainRpcError(
        'computer_offline',
        'Your other computers are not connected. Turn on networking in Settings, Devices.',
        { node: split.nodes[0] }
      )
    }
  }
  // What each device may do here, for this computer's own windows and `mousse-cli`. Another computer's call is answered
  // before it gets here (`OwnerRoutes`), by what that computer may do.
  if ((ACCESS_METHODS as readonly string[]).includes(method)) {
    if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'Only a window of this computer asks this here.')
    const { clientRequestId: _request, ...asked } = isObject(params) ? params : {}
    return ctx.mms.deviceAccess.handle(undefined, method as AccessMethod, asked)
  }
  // How another computer is connected to its devices is answered there (`DevicesHost`). This one's page has its own calls.
  if (method.startsWith('devices.')) throw new DomainRpcError('invalid_params', `${method} names another computer.`)
  if (method !== 'git.heads') checkGitReadParams(method, params)
  if (isObject(params) && typeof params.threadId === 'string' &&
      !['threads.delete', 'threads.focus',
        // A thread of another computer's browser, by its qualified id: that computer admits it.
        'threads.remote.browserView', 'threads.remote.browserControl',
        // Answers "not found" for a thread being deleted, so a window that shows it knows to leave it.
        'threads.get',
        // These name the thread only so a router can find its computer; they worked for a thread being trashed before.
        'orchestrator.answerQuestions', 'orchestrator.dismissQuestions', 'runs.get', 'runs.resumeNow', 'runs.cancelPause',
        'git.cancelOperation', 'pty.isAlive', 'pty.lookup', 'pty.write', 'pty.resize', 'pty.kill', 'pty.detach'].includes(method) &&
      ctx.mms.threads?.lifecycleStore?.get(params.threadId)) {
    ctx.mms.threads.assertThreadAdmission(params.threadId)
  }
  // An explicit browsed root replaces the checkout for this call. Validate access before probing its volume.
  const browsedRoot = BROWSED_ROOT_METHODS.has(method) && isObject(params) ? browsedFilesRoot(ctx, params) : undefined
  // Before any synchronous work in the folder: a pending macOS permission prompt then holds only this request.
  await waitForRequestFolders(ctx, method, params, browsedRoot)
  if (ctx.mms.domains?.has(method)) return ctx.mms.domains.dispatch(ctx, method, params)
  switch (method) {
    case 'threads.focus': {
      // A window keeps a thread of another computer in view (the stream its events travel on), or lets go.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'focused'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const focused = asOptionalBoolean(p.focused, 'focused') !== false
      // A thread of this computer a window shows stays loaded in memory (`ThreadResidency`).
      if (!parseQualifiedId(threadId)) {
        // An incognito chat whose delete began is gone for good (rule 2): a window that shows it late is told so, and
        // keeps nothing of it in view.
        if (focused && ctx.mms.incognitoChatDeleted?.(threadId)) return { routed: false, focused: false, deleted: true }
        if (ctx.connection?.clientType === 'gui') ctx.mms.orchestrator.setThreadViewed(ctx.connection.id, threadId, focused, ctx.connection.lifetime)
        // A window opened a new thread: its worktree is prepared while the first message is typed.
        if (focused && ctx.connection?.clientType === 'gui' && !ctx.connection.bridgeCaller) prepareShownNewThread(ctx, threadId)
        return { routed: false, focused: false }
      }
      return ctx.mms.threadRouter?.focus(ctx, threadId, focused) ?? { routed: false, focused: false }
    }
    case 'bots.focus': {
      // A window shows the chat of a bot of another computer (its chat stream is open while one does), or lets go.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['botId', 'focused'])
      const botId = asString(p.botId, 'botId', 256)
      const focused = asOptionalBoolean(p.focused, 'focused') !== false
      // A bot of this computer streams to its windows anyway.
      if (!parseQualifiedId(botId)) return { routed: false, focused: false }
      return ctx.mms.botRouter?.focus(ctx, botId, focused) ?? { routed: false, focused: false }
    }
    case 'computers.threadFiles': {
      // What a message to a thread of another computer may carry as files, asked by a window before it sends one.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['node'])
      const node = asString(p.node, 'node', 256)
      if (!ctx.mms.threadRouter?.threadFiles)
        throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.', { node })
      return ctx.mms.threadRouter.threadFiles(ctx, node)
    }
    case 'bots.remote.list': {
      // The other computers' bots a window lists beside this computer's own; none without Bridge, said as such, so a
      // window keeps the ones it listed before as last known rather than dropping them.
      rejectUnknownKeys(isObject(params) ? params : {}, ['profileId'])
      const router = ctx.mms.botRouter
      if (!router) return { bots: [], computers: [], allComputers: [], unavailable: true }
      return {
        bots: router.list(ctx),
        computers: router.computers?.(ctx) ?? [],
        allComputers: ctx.connection?.clientType === 'gui' ? router.allComputers?.(ctx) ?? [] : []
      }
    }
    case 'bots.transfer': {
      // Moves a personal bot from its current computer (this computer or another paired computer) to targetNode.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'targetNode'])
      const botId = asString(p.botId, 'botId', 256)
      const targetNode = asString(p.targetNode, 'targetNode', 128)
      const router = ctx.mms.botRouter
      if (!router?.transfer) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return router.transfer(ctx, botId, targetNode)
    }
    case 'bots.remote.file': {
      // A picture or file another computer's bot has in its chat, copied here for the window to show.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'path', 'hash', 'width', 'messageId'])
      const botId = asString(p.botId, 'botId', 256)
      const path = asString(p.path, 'path', 1024)
      // The content hash the message gives: a copy here with those bytes is answered without asking the bot's computer.
      const hash = p.hash === undefined ? undefined : asString(p.hash, 'hash', 64)
      if (hash !== undefined && !/^[0-9a-f]{64}$/.test(hash)) throw new DomainRpcError('invalid_params', 'hash is a SHA-256 in hex.')
      // The box the picture is shown in, in device pixels: its copy drawn that wide, when that computer draws one.
      const width = asOptionalBoundedInt(p.width, 'width', { min: BOT_FILE_MIN_WIDTH, max: BOT_FILE_MAX_WIDTH })
      if (!ctx.mms.botRouter) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      // The message that hands the file, to open it from there: a copy read for another message is read again, since the
      // bot may have handed other bytes under the same name since.
      const messageId = p.messageId === undefined ? undefined : asString(p.messageId, 'messageId', 256)
      return ctx.mms.botRouter.file(ctx, botId, path, hash, width, messageId)
    }
    case 'bots.remote.fileInfo': {
      // How large that file is and how it starts, for its card: its first page alone, never kept here.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'path'])
      const botId = asString(p.botId, 'botId', 256)
      const path = asString(p.path, 'path', 1024)
      if (!ctx.mms.botRouter?.fileInfo) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.botRouter.fileInfo(ctx, botId, path)
    }
    case 'bots.remote.files': {
      // One folder of another computer's bot's files folder, for its side panel's Files: read there, never kept here.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'path'])
      const botId = asString(p.botId, 'botId', 256)
      const path = p.path ?? ''
      if (!isBotFolderRef(path)) throw new DomainRpcError('invalid_params', 'path is a place inside the bot’s files folder.')
      if (!ctx.mms.botRouter?.folder) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.botRouter.folder(ctx, botId, path)
    }
    case 'threads.remote.browserView': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'threadId', 'tabId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (p.tabId !== undefined && !isRemoteBrowserTabId(p.tabId))
        throw new DomainRpcError('invalid_params', 'tabId is not a valid browser tab.')
      if (!ctx.mms.threadRouter?.browserView)
        throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.threadRouter.browserView(ctx, threadId, p.tabId)
    }
    case 'threads.remote.browserControl': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'threadId', 'tabId', 'epoch', 'documentVersion', 'op', 'input', 'requestId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const action = parseRemoteBrowserControlAction(p)
      if (!action) throw new DomainRpcError('invalid_params', 'Invalid browser control action.')
      if (!ctx.mms.threadRouter?.browserControl)
        throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.threadRouter.browserControl(ctx, { threadId, ...action })
    }
    case 'bots.remote.browserView': {
      if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
        throw new DomainRpcError('forbidden', 'Only a Mousse window can use another computer’s bot browser.')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'tabId'])
      const botId = asString(p.botId, 'botId', 256)
      if (p.tabId !== undefined && !isRemoteBrowserTabId(p.tabId))
        throw new DomainRpcError('invalid_params', 'tabId is not a valid browser tab.')
      if (!ctx.mms.botRouter?.browserView)
        throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.botRouter.browserView(ctx, botId, p.tabId)
    }
    case 'bots.remote.browserControl': {
      if (ctx.connection?.clientType !== 'gui' || ctx.connection.bridgeCaller)
        throw new DomainRpcError('forbidden', 'Only a Mousse window can use another computer’s bot browser.')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'tabId', 'epoch', 'documentVersion', 'op', 'input', 'requestId'])
      const botId = asString(p.botId, 'botId', 256)
      const action = parseRemoteBrowserControlAction(p)
      if (!action) throw new DomainRpcError('invalid_params', 'Invalid browser control action.')
      if (!ctx.mms.botRouter?.browserControl)
        throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.botRouter.browserControl(ctx, { botId, ...action })
    }
    case 'bots.remote.webPicture': {
      // A picture from the web another computer's bot's message shows, kept here by the content hash the message gives.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'messageId', 'src', 'hash', 'width'])
      const botId = asString(p.botId, 'botId', 256)
      const messageId = asString(p.messageId, 'messageId', 256)
      const src = asString(p.src, 'src', 8192)
      const hash = p.hash === undefined ? undefined : asString(p.hash, 'hash', 64)
      if (hash !== undefined && !/^[0-9a-f]{64}$/.test(hash)) throw new DomainRpcError('invalid_params', 'hash is a SHA-256 in hex.')
      const width = asOptionalBoundedInt(p.width, 'width', { min: BOT_FILE_MIN_WIDTH, max: BOT_FILE_MAX_WIDTH })
      if (!ctx.mms.botRouter?.webPicture) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return ctx.mms.botRouter.webPicture(ctx, botId, messageId, src, hash, width)
    }
    case 'bots.remote.applet':
    case 'bots.remote.appletState': {
      // An applet another computer's bot's message shows: opened (its source and state read there, or the copy here while
      // that computer is away), or its state saved there. The bot's computer checks the message is that bot's, and shows
      // that applet at that revision.
      const p = isObject(params) ? params : {}
      const saving = method === 'bots.remote.appletState'
      rejectUnknownKeys(p, ['profileId', 'botId', 'messageId', 'appletId', 'revisionId', ...(saving ? ['state'] : [])])
      const botId = asString(p.botId, 'botId', 256)
      const ids = { messageId: asString(p.messageId, 'messageId', 200), appletId: asString(p.appletId, 'appletId', 80), revisionId: asString(p.revisionId, 'revisionId', 80) }
      const router = ctx.mms.botRouter
      if (!router?.applet || !router.appletSave) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return saving ? router.appletSave(ctx, botId, ids, p.state) : router.applet(ctx, botId, ids)
    }
    case 'bots.remote.offerSend': {
      // Send on a message a bot of another computer offered for a bot here (issue #2490): a person at a window here only,
      // checked against this computer's copy of that bot's chat and kept here in one transaction (`BotRouter.offerSend`).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'messageId', 'seq', 'offerId', 'message', 'to'])
      const input = {
        botId: asString(p.botId, 'botId', 256),
        messageId: asString(p.messageId, 'messageId', 200),
        seq: p.seq as number,
        offerId: asString(p.offerId, 'offerId', 64),
        message: asString(p.message, 'message', MAX_OFFER_CHARS),
        to: asString(p.to, 'to', 256)
      }
      const router = ctx.mms.botRouter
      if (!router?.offerSend) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return router.offerSend(ctx, input)
    }
    case 'bots.remote.offerState': {
      // The bots here an offered message may go to, and which offers of one bot's chat are kept here.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'offerIds'])
      const botId = asString(p.botId, 'botId', 256)
      const router = ctx.mms.botRouter
      if (!router?.offerState) return { recipients: [], delivered: {} }
      return router.offerState(ctx, { botId, offerIds: p.offerIds as string[] })
    }
    case 'bots.remote.grantOpen': {
      // "Allow for this chat" (issue #2490 stage 2): a person at a window showing a bot of another computer's chat lets
      // its offers to the bots named here be sent without a Send, while that window shows the chat (`BotRouter.grantOpen`).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId', 'recipients'])
      const botId = asString(p.botId, 'botId', 256)
      const router = ctx.mms.botRouter
      if (!router?.grantOpen) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on networking in Settings, Devices.')
      return router.grantOpen(ctx, { botId, recipients: p.recipients as string[] })
    }
    case 'bots.remote.grantEnd':
    case 'bots.remote.grantState': {
      // End access (the window that allowed it), or how the chat's grant stands (any window here).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'botId'])
      const botId = asString(p.botId, 'botId', 256)
      const router = ctx.mms.botRouter
      if (method === 'bots.remote.grantEnd') {
        if (!router?.grantEnd) return { grant: { active: false, recipients: [] } }
        return router.grantEnd(ctx, { botId })
      }
      if (!router?.grantState) return { grant: { active: false, recipients: [] } }
      return router.grantState(ctx, { botId })
    }
    case 'threads.markSeen': {
      // A window opened the thread or showed it in focus: it is no longer Done (finished and unseen).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) return { seen: false }
      return { seen: ctx.mms.threadRuntimes.markSeen(threadId) }
    }
    case 'applets.get':
    case 'applets.state.get':
    case 'applets.state.save':
    case 'applets.export':
    case 'applets.picture': {
      if (!isObject(params)) throw new Error('Expected applet request.')
      if (params.profileId !== undefined && params.profileId !== ctx.mms.profileId) throw new Error('Applet profile binding changed.')
      const allowed = new Set(['profileId', 'threadId', 'appletId', 'revisionId', ...(method === 'applets.state.save' ? ['state'] : []), ...(method === 'applets.export' ? ['format','appearance'] : []), ...(method === 'applets.picture' ? ['src', 'offset', 'length'] : [])])
      if (Object.keys(params).some(key => !allowed.has(key))) throw new Error('Unexpected applet request field.')
      const threadId = asString(params.threadId, 'threadId', 160)
      const appletId = asString(params.appletId, 'appletId', 80)
      const revisionId = asString(params.revisionId, 'revisionId', 80)
      const checkShown = () => {
        const messages = ctx.mms.threads.loadThreadData(threadId).messages
        const visible = messages.some(message => !message.hidden && message.role === 'assistant' && !message.incomplete && !message.streaming && message.presentationParts?.some(part => part.type === 'applet' && part.reference.appletId === appletId && part.reference.revisionId === revisionId))
        if (!visible) throw new DomainRpcError('applet_unavailable', 'Applet is not available in this conversation.')
      }
      checkShown()
      if (method === 'applets.picture') {
        // Only an address this applet's own source writes out as a picture, never one a window or a page makes up.
        const address = webImageAddress(asString(params.src, 'src', 8192))
        if (!address || !ctx.mms.applets.webPictures(threadId, appletId, revisionId).includes(address)) throw new DomainRpcError('image_not_found', 'That applet shows no such picture.')
        const piece = await threadWebPicture(ctx, threadId, address, params)
        // Checked again once it is read, so a thread cleared meanwhile hands nothing over.
        checkShown()
        return piece
      }
      if (method === 'applets.get') return ctx.mms.applets.load(threadId, appletId, revisionId)
      if (method === 'applets.state.get') return {state: ctx.mms.applets.loadState(threadId, appletId, revisionId)}
      if (method === 'applets.state.save') {
        if (appletJsonBytes(params.state) > APPLET_STATE_LIMIT) throw new DomainRpcError('applet_state_too_large', 'Applet state is too large.')
        ctx.mms.applets.saveState(threadId, appletId, revisionId, params.state)
        return {saved:true}
      }
      if (params.format === 'html') return {content:ctx.mms.applets.exportHtml(threadId, appletId, revisionId, params.appearance===undefined?undefined:validateAppletAppearance(params.appearance))}
      if (params.format === 'source') return {content:ctx.mms.applets.exportSource(threadId, appletId, revisionId)}
      throw new Error('Unsupported applet export format.')
    }
    case 'health':
      return {
        ok: true,
        home: ctx.mms.getHomeDir(),
        owner: ctx.mms.getOwnerRecord()
          ? {
              kind: ctx.mms.getOwnerRecord()!.kind,
              pid: ctx.mms.getOwnerRecord()!.pid,
              protocolVersion: ctx.mms.getOwnerRecord()!.protocolVersion
            }
          : null,
        sequence: ctx.globalSequence()
      }
    case 'capabilities':
      return {
        protocolVersion: MMS_PROTOCOL_VERSION,
        capabilities: [...PROTOCOL_CAPABILITIES, ...(ctx.mms.domains?.capabilities() ?? [])],
        methods: [...PROTOCOL_METHODS, ...(ctx.mms.domains?.methods() ?? [])]
      }
    case 'projects.list':
      return { projects: listedProjectsFor(ctx, ctx.mms.projects.listProjects()) }
    case 'refs.threadLink': {
      const p = isObject(params) ? params : {}
      // `thread`, not `threadId`: the window's id of a thread on another computer is this call's own to read, not a target.
      const threadId = asString(p.thread, 'thread', 512)
      return { link: threadRefLinkOf(threadRefPlaces(ctx), threadId) }
    }
    case 'refs.openThread': {
      const p = isObject(params) ? params : {}
      const ref = parseRef(p.ref)
      if (!ref) throw new DomainRpcError('invalid_params', 'ref must be a reference: cmp_<computer>:<thread>.')
      return openThreadRef({ ...threadRefPlaces(ctx), deletedHere: (id) => !ctx.mms.threads.getThread(id) }, ref)
    }
    case 'chatReferences.resolve': {
      const p = isObject(params) ? params : {}
      const candidate = parseChatReference(p.reference)
      if (!candidate || (candidate.kind !== 'project' && candidate.kind !== 'thread')) {
        throw new DomainRpcError('invalid_params', 'A valid project or thread reference is required')
      }
      const resolver = new ChatReferenceMetadataResolver(
        ctx.mms.threads,
        ctx.mms.projects,
        ctx.mms.getProfileHomeDir()
      )
      // Another device never learns a private thread's name or project from a reference to it.
      // It answers as for an id that isn't there: a private thread, one below it, or a personal bot's.
      if (candidate.kind === 'thread' && !connectionIsLocal(ctx.connection) && candidate.threadId && !otherComputersSee(ctx.mms.threads)(candidate.threadId))
        return { reference: null }
      return { reference: resolver.resolve(candidate) }
    }
    case 'projects.open': {
      const p = isObject(params) ? params : {}
      const path = asString(p.path, 'path', 4096)
      const link = readCheckoutLink(p.checkoutLink)
      if (p.checkoutLink !== undefined && !link) throw new DomainRpcError('invalid_params', 'Invalid checkout link')
      const project = ctx.mms.projects.openProject(path, link)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project, projects: listedProjectsFor(ctx, projects) }
    }
    case 'projects.identity': {
      // The repository identity of one project, for matching it with a project on another
      // computer; null when it is not a Git repository. Never sent anywhere with its path.
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const project = ctx.mms.projects.getProject(projectId)
      if (!project) return { identity: null }
      // By the repository the folder is in, so a subfolder or a linked folder has its repository's identity.
      const identity = await repositoryIdentitiesFor(ctx.mms).of(project.path)
      return { identity: identity ? { roots: identity.roots, remotes: identity.remotes } : null }
    }
    case 'projects.remove': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      ctx.mms.projects.removeProject(projectId)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { projects: listedProjectsFor(ctx, projects) }
    }
    case 'projects.rename': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const name = asString(p.name, 'name', 512)
      const project = ctx.mms.projects.renameProject(projectId, name)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project, projects: listedProjectsFor(ctx, projects) }
    }
    case 'projects.quickActions': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const { version, actions } = ctx.mms.projects.getQuickActions(projectId)
      return { version, actions }
    }
    // The actions a thread's side card shows here: the profile's actions for every project and its project group's.
    case 'quickActions.list': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'profileId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const thread = ctx.mms.threads.getThread(threadId)
      if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return ctx.mms.projects.sideCardQuickActions(thread.projectId)
    }
    case 'projects.setSettings': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      if (p.quickAction !== undefined) {
        rejectUnknownKeys(p, ['projectId', 'quickAction', 'profileId'])
        const raw = p.quickAction
        let actionChange: ProjectQuickActionChange | undefined
        if (isObject(raw)) {
          if (raw.op === 'remove' && isQuickActionId(raw.id)) actionChange = { op: raw.op, id: raw.id }
          if (raw.op === 'save' || raw.op === 'edit') {
            const action = readProjectQuickAction(raw.action)
            if (action) actionChange = { op: raw.op, action }
          }
        }
        if (!actionChange) throw new DomainRpcError('invalid_params', 'Invalid quick action')
        const { version, actions } = ctx.mms.projects.changeQuickAction(projectId, actionChange)
        ctx.emitEvent?.('projects.updated', { projects: ctx.mms.projects.listProjects() })
        return { version, actions }
      }
      const change: ProjectSettingsChange = {}
      if (p.model !== undefined) change.model = p.model === null ? null : namedModel(ctx, p.model, projectId)
      if (p.worktreeEnabled !== undefined) {
        change.worktreeEnabled = p.worktreeEnabled === null ? null : asOptionalBoolean(p.worktreeEnabled, 'worktreeEnabled')
      }
      if (p.permissionMode !== undefined) {
        const mode = p.permissionMode
        if (mode !== null && !isPermissionMode(mode)) throw new DomainRpcError('invalid_params', `permissionMode must be one of ${PERMISSION_MODES.join(', ')} or null`)
        change.permissionMode = mode
      }
      if (p.repositories !== undefined) {
        const repositories = repositoryNames(p.repositories)
        if (!repositories) throw new DomainRpcError('invalid_params', 'Enter up to 32 GitHub repositories as owner/repository')
        change.repositories = repositories
      }
      if (p.trimFolders !== undefined) {
        const trimFolders = trimFolderNames(p.trimFolders)
        if (!trimFolders) throw new DomainRpcError('invalid_params', 'Enter up to 16 folder names, without slashes')
        change.trimFolders = trimFolders
      }
      const project = ctx.mms.projects.setSettings(projectId, change)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project, projects: listedProjectsFor(ctx, projects) }
    }
    case 'projects.setPath': {
      // A folder of this computer, chosen in its own folder picker. Another device's call is checked and run by the backend
      // (`MmsBackend.setProjectPath`), held to the folder rules of projects.open, and never reaches this handler.
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', "A project's folder is changed on its own computer")
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const path = asString(p.path, 'path', 4096)
      if (!isAbsolute(path)) throw new DomainRpcError('invalid_params', 'path must be absolute')
      if (!ctx.mms.projects.getProject(projectId)) throw new DomainRpcError('project_not_found', 'Project not found', { projectId })
      const project = ctx.mms.projects.setProjectPath(projectId, path)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project, projects: listedProjectsFor(ctx, projects) }
    }
    case 'projects.pin': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const pinned = asOptionalBoolean(p.pinned, 'pinned') === true
      const project = ctx.mms.projects.setProjectPinned(projectId, pinned)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project, projects: listedProjectsFor(ctx, projects) }
    }
    case 'projects.trustGitSettings': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      return ctx.mms.projects.trustGitSettings(projectId)
    }
    case 'projects.icon': {
      // The icon of a project of this computer, as a checked image data URL; null shows the folder glyph. Another of the
      // user's computers reads it too; it sets only the folder's own icon or none (`projects.setIcon` there takes no file).
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const project = ctx.mms.projects.getProject(projectId)
      if (!project) return { icon: null }
      return { icon: await projectIconFor(project, ctx.mms.projects) }
    }
    case 'projects.setIcon': {
      const p = isObject(params) ? params : {}
      const projectId = asString(p.projectId, 'projectId', 256)
      const mode = asString(p.mode, 'mode', 16)
      let choice: ProjectIconChoice
      if (mode === 'auto' || mode === 'off') choice = { mode }
      else if (mode === 'custom') {
        const project = ctx.mms.projects.getProject(projectId)
        if (!project) throw new DomainRpcError('project_not_found', 'Project not found', { projectId })
        const path = asString(p.path, 'path', 4096)
        if (!(await readIconFile(resolveStoredIconPath(project.path, path)))) {
          throw new DomainRpcError('invalid_params', 'Choose an SVG, PNG, ICO, JPEG, WebP or GIF image up to 512 KB')
        }
        choice = { mode, path }
      } else throw new DomainRpcError('invalid_params', 'mode must be auto, off or custom')
      const project = ctx.mms.projects.setProjectIcon(projectId, choice)
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project, projects: listedProjectsFor(ctx, projects) }
    }
    case 'appearance.wallpaperImport':
    case 'appearance.wallpaperImportBytes':
    case 'appearance.wallpaperRead':
    case 'appearance.wallpaperSaveCopy':
      return await wallpaperCall(ctx, method, params)
    case 'projects.reorder': {
      const p = isObject(params) ? params : {}
      // A window sends the whole list, the other computers' projects included; those follow this
      // computer's own and are not reordered here.
      const projectIds = asStringArray(p.projectIds, 'projectIds', { unique: true }).filter(
        (id) => ctx.connection?.clientType !== 'gui' || !isQualifiedId(id)
      )
      const projects = ctx.mms.projects.reorderProjects(projectIds)
      ctx.emitEvent?.('projects.updated', { projects })
      return { projects: listedProjectsFor(ctx, projects) }
    }
    case 'threads.list': {
      const p = isObject(params) ? params : {}
      const projectId = asOptionalString(p.projectId)
      // The command line's thread list asks for the other computers' threads too (a window always gets them).
      const otherComputers = asOptionalBoolean(p.otherComputers, 'otherComputers') === true
      const { threads: inventory, version } = ctx.mms.threads.listAllThreadsVersioned()
      const threads = projectId ? ctx.mms.threads.listThreads(projectId) : inventory
      // One project's list gets only the rows of other computers that belong to that project.
      return { threads: listedThreadsFor(ctx, threads, inventory, projectId ? { projectId } : undefined, { otherComputers }), version }
    }
    case 'threads.get': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      // A thread being deleted is not found; until its delete is done (purged), that delete may still put it back (`deleting`).
      const state = ctx.mms.threads.lifecycleStore.get(threadId)?.state
      // Another device hears it only of a thread it could see: a private one answers as one never there.
      const told = state !== 'purged' && (connectionIsLocal(ctx.connection) || otherComputersSee(ctx.mms.threads)(threadId))
      if (state && state !== 'active') throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId, ...(told ? { deleting: true } : {}) })
      const thread = ctx.mms.threads.getThread(threadId)
      if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // A Mousse window on this computer is also told which of this computer's bots the thread belongs to (its home,
      // run or context thread, from the bot's own record), so its browser opens in that bot's session. A bot gone for
      // good owns nothing.
      if (ctx.connection?.clientType === 'gui' && !ctx.connection.bridgeCaller) {
        const botId = ctx.mms.personalBots?.liveBotOfThread(threadId)
        if (botId) return { thread, ownerBot: { botId } }
      }
      return { thread }
    }
    case 'threads.create': return createThread(ctx, params)
    case 'threads.delete': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      // Archive first, then delete: only an archived thread is deleted, and for good. Its worktrees are saved and can be
      // restored from Storage. One a delete left in the trash is finished.
      try {
        refuseDelete(ctx, threadId)
        const lifecycle = await deleteStep('delete', () => ctx.mms.deleteThreadForGood(threadId, {
          operationId: asOptionalString(p.operationId, 256),
          expectedGeneration: lifecycleExpectedGeneration(p),
          by: starterOfCaller(ctx.connection)
        }))
        const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
        return { threads: listedThreadsFor(ctx, threads), version, lifecycle }
      } finally {
        // Also after a refusal: a thread put back in Archived shows there again.
        ctx.emitEvent?.('threads.updated', { threads: ctx.mms.threads.listAllThreads() })
      }
    }
    case 'threads.rename': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const name = asString(p.name, 'name', 512)
      // The person's name: Mousse never renames the thread on its own again.
      const thread = ctx.mms.threads.updateThreadMeta(threadId, { name, titleSource: 'user' })
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.clearContext': {
      // `/clear`: its own run, like an Undo, so no turn starts while the context is replaced.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      await localActionRun(ctx, threadId, 'clear', async () => {
        // What a Stop left waiting was written for the context that goes: only the person sends it now.
        ctx.mms.orchestrator.holdForChangedConversation(threadId)
        ctx.mms.orchestrator.clearConversationContext(threadId)
        ctx.mms.orchestrator.heardReplies.forget(threadId)
      })
      return { ok: true }
    }
    case 'threads.compact': {
      // `/compact`: serialized as a durable `'compact'` run via `RunEngine.runCompaction`, so messages sent meanwhile wait in the queue.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'focus'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const focus = asOptionalString(p.focus, 2000)?.trim() || undefined
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // Never beside work in progress: a running turn, or subagents whose results come back to this conversation.
      const refusal = ctx.mms.orchestrator.compactionRefusal(threadId)
      if (refusal) throw new DomainRpcError('thread_busy', refusal, { threadId })
      if (ctx.mms.runEngine.getActiveRun(threadId)) {
        throw new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.', { threadId })
      }
      try {
        const outcome = await ctx.mms.orchestrator.compactConversationContext(threadId, starterOfCaller(ctx.connection), focus)
        return { outcome }
      } catch (error) {
        if (error instanceof CommandRejection && error.reason === 'thread_busy') {
          throw new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.', { threadId })
        }
        throw error
      }
    }
    case 'threads.stopCompaction': {
      // The compaction row's Stop: the running `/compact` ends with the full history kept.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return { stopped: ctx.mms.orchestrator.stopCompaction(threadId) }
    }
    case 'threads.noteHeard': {
      // What the person did not hear of the thread's replies in voice chat: its agent is told with its next turn.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'parts'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const parts = heardPartsOf(p.parts)
      if (!parts) throw new DomainRpcError('invalid_params', 'parts say what was not heard of a reply')
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      ctx.mms.orchestrator.heardReplies.note(threadId, parts)
      return { ok: true }
    }
    case 'threads.voiceAnswer': {
      // What the device a voice chat runs on answers the thread's voice tools; only the one that was asked is taken.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'askId', 'values'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const values = voiceValuesOf(p.values)
      if (!values || !isVoiceAskId(p.askId)) throw new DomainRpcError('invalid_params', 'values are the voice chat settings of the device')
      return { taken: ctx.mms.orchestrator.voiceAsks.answer({ threadId }, p.askId, values, sentFromOf(ctx)?.node) }
    }
    case 'threads.pin': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const pinned = asOptionalBoolean(p.pinned, 'pinned') === true
      const thread = ctx.mms.threads.setThreadPinned(threadId, pinned)
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.setHidden': {
      // Show in sidebar, and hiding again: a thread an agent started (`Thread.hidden`): one of the owner's bots (its chat
      // lists it), an agent here (the side panel of the thread that launched it lists it) or an agent on another computer.
      // A thread the person started themselves is never hidden: nothing else would list it.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'hidden'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const hidden = asOptionalBoolean(p.hidden, 'hidden') === true
      const current = ctx.mms.threads.getThread(threadId)
      if (!current) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      if (hidden && !current.startedByBot && !current.createdByThreadId && !current.startedFrom?.agent)
        throw new DomainRpcError('invalid_params', 'Only a thread an agent or a bot started can be hidden.', { threadId })
      const thread = ctx.mms.threads.setThreadHidden(threadId, hidden)
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.setMute': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'muted'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (typeof p.muted !== 'boolean') throw new DomainRpcError('invalid_params', 'muted must be a boolean', { threadId })
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const thread = ctx.mms.threads.setThreadMuted(threadId, p.muted)
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.setHide': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'hide'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const current = ctx.mms.threads.getThread(threadId)
      if (!current) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const rawHide = p.hide
      if (rawHide !== null) {
        if (current.lineage) throw new DomainRpcError('invalid_params', 'Subagents cannot be hidden on their own', { threadId })
        if (current.archivedAt) throw new DomainRpcError('invalid_params', 'An archived thread cannot be hidden', { threadId })
        const problem = hideRefusal(rawHide)
        if (problem) throw new DomainRpcError('invalid_params', problem, { threadId })
      }
      const thread = ctx.mms.threads.setThreadHide(threadId, rawHide as ThreadHide | null, { clearBotHidden: rawHide === null })
      ctx.mms.threadHide?.reschedule()
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.dismissArchiveKept': {
      // The person dismissed the notice of an archive the thread's agent asked for that was kept (`Thread.archiveKept`).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      ctx.mms.orchestrator.dismissArchiveKept(threadId)
      return { thread: ctx.mms.threads.getThread(threadId) }
    }
    case 'threads.archive': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      rejectUnknownKeys(p, ['threadId', 'archived', 'force'])
      const archived = asOptionalBoolean(p.archived, 'archived') === true
      const force = asOptionalBoolean(p.force, 'force') === true
      // Archiving a thread (the sidebar's Archive) is a Stop: what it still runs ends with it (`archiveThread`, which a
      // bot's `thread_archive` uses too). So the person's Archive is refused, naming what it would stop
      // (`archiveBlockers`), unless they asked to stop it (`force`, Stop and archive). The check and the archive have
      // no wait between them.
      if (archived && !force && !ctx.mms.threads.getThread(threadId)?.archivedAt) {
        const blockers = ctx.mms.orchestrator.archiveBlockers(threadId)
        // A refusal's details keep only the fields a window shows (`safeErrorDetails`).
        if (blockers.length)
          throw new DomainRpcError('thread_busy', archiveBusyMessage(blockers), {
            threadId,
            blockers: blockers.map(({ kind, label, at, count }) => ({ kind, label, ...(at ? { at } : {}), ...(count !== undefined ? { count } : {}) }))
          })
      }
      // The answer and the list go out once it is marked archived; the Stop ends after.
      const thread = await ctx.mms.orchestrator.archiveThread(threadId, archived, { by: starterOfCaller(ctx.connection) })
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.reorder': {
      const p = isObject(params) ? params : {}
      const projectId = asOptionalString(p.projectId, 256)
      const given = asStringArray(p.threadIds, 'threadIds', { unique: true })
      // A window sends the whole group in the order it was left, with the rows of other computers among
      // them. This computer's own rows are reordered here, and the others take places that keep that order.
      const merged = ctx.connection?.clientType === 'gui' ? ctx.mms.remoteLists : undefined
      const threadIds = merged ? given.filter((id) => !isQualifiedId(id)) : given
      const reorderedHere = !(merged && (isQualifiedId(projectId) || !threadIds.length))
      const threads = reorderedHere ? ctx.mms.threads.reorderThreads(projectId, threadIds) : []
      merged?.reorder(given)
      const { threads: all, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads: all })
      return {
        threads: listedThreadsFor(ctx, threads, all, { projectId: projectId ?? null }),
        all: listedThreadsFor(ctx, all),
        version
      }
    }
    case 'threads.search': {
      const p = isObject(params) ? params : {}
      const query = asString(p.query, 'query', 512)
      // `perThread`: which threads match (the sidebar's filter), one message hit each, from this computer only; a window
      // may ask for every thread of the profile. With `others`, a window's filter asks the user's other computers
      // instead (each with a short deadline), apart from this computer's answer, so a slow computer never holds it.
      // `titlesOnly`: thread titles only, archived ones too (the composer's `#` list); with `others`, those of the
      // user's other computers, on a lane of their own so neither the palette's search nor the filter is cut short.
      const perThread = p.perThread === true
      const titlesOnly = p.titlesOnly === true && !perThread
      const others = (perThread || titlesOnly) && p.others === true
      const limit =
        typeof p.limit === 'number' && Number.isFinite(p.limit) && p.limit > 0
          ? Math.min(Math.floor(p.limit), perThread && connectionIsLocal(ctx.connection) ? SEARCH_PER_THREAD_MAX_LIMIT : 200)
          : 50
      if (others) {
        if (ctx.connection?.clientType !== 'gui' || !ctx.mms.remoteLists) return { results: [] }
        const remote = await ctx.mms.remoteLists.search(ctx.connection.id, query, Math.min(limit, 200), { perThread, titlesOnly })
        return { results: remote.results, ...(remote.skipped.length ? { skipped: remote.skipped } : {}) }
      }
      // Search hides subagents for every client, the desktop app included: a subagent is reached
      // through its parent's Lineage, not as a result of its own.
      // A computer asked by another of the user's computers reads the transcripts of its newest threads only,
      // so a search typed on one computer is bounded work on the others.
      const see = connectionIsLocal(ctx.connection) ? undefined : otherComputersSee(ctx.mms.threads)
      // A personal bot's threads are its chat, never a thread result (`Thread.botOwned`). Archived threads are found too.
      const results = await ctx.mms.threads.searchThreadsAsync(query, limit, {
        hideSubagents: true,
        includeArchived: true,
        allow: (thread: Thread) => !thread.botOwned && (!see || see(thread.id, thread)),
        ...(ctx.connection?.clientType === 'bridge' ? { maxMessageThreads: ROUTED_SEARCH_MESSAGE_THREADS } : {}),
        ...(perThread ? { perThread } : {}),
        ...(titlesOnly ? { titlesOnly } : {})
      })
      // Personal bot chats live in `bot_messages`, not listed threads; include owner-visible matches unless the
      // caller asked for thread titles only (the composer's `#` tag picker) or is a remote agent search
      // (`ctx.routedAgent`). Remote window searches only see bots shared with that device and cap per-bot scan work.
      const botResults: ThreadSearchResult[] = []
      if (!titlesOnly && !ctx.routedAgent && ctx.mms.personalBots) {
        const localCaller = connectionIsLocal(ctx.connection)
        const remoteNode = !localCaller ? ctx.connection?.bridgeCaller?.node : undefined
        const canSearchBots = localCaller || Boolean(remoteNode && ctx.mms.botReach)
        if (canSearchBots) {
          const allowBot = localCaller ? undefined : (botId: string) => ctx.mms.botReach!.canReach(botId, remoteNode!)
          const hits = ctx.mms.personalBots.service.searchChats(query, {
            limit,
            perBot: perThread,
            ...(!localCaller ? { maxScanned: 2000 } : {}),
            allow: allowBot
          })
          for (const hit of hits) {
            botResults.push({
              threadId: hit.homeThreadId ?? `bot:${hit.botId}`,
              threadName: hit.botName,
              botId: hit.botId,
              matchType: hit.matchType === 'bot' ? 'thread' : 'message',
              ...(hit.snippet !== undefined ? { snippet: hit.snippet } : {}),
              ...(hit.messageId !== undefined ? { messageId: hit.messageId } : {})
            })
          }
        }
      }
      const localResults = botResults.length
        ? mergeSearchResultsWithBots(results, botResults, limit)
        : results
      // A window also searches the user's other computers (each with a short deadline) and is told which it could not.
      const remote =
        ctx.connection?.clientType === 'gui' && ctx.mms.remoteLists && !perThread
          ? await ctx.mms.remoteLists.search(ctx.connection.id, query, limit, { titlesOnly })
          : undefined
      if (!remote) return { results: localResults }
      return {
        results: mergeSearchResults(localResults, remote.results, limit),
        ...(remote.skipped.length ? { skipped: remote.skipped } : {})
      }
    }
    case 'thread.snapshot': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const thread = ctx.mms.threads.getThread(threadId)
      if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // `transcript: false` is a routed reader that already holds the messages and the queue on its stream.
      const withTranscript = asOptionalBoolean(p.transcript, 'transcript') !== false
      // `newest`: only the newest messages (and `earlier` for the rest), for a reader that pages back on scroll.
      const newest = asOptionalBoundedInt(p.newest, 'newest', { min: 1, max: SNAPSHOT_NEWEST_MAX })
      // `statusOnly`: the turn, the thread's activity and its transcript's mark, for a window's cheap check. Nothing
      // else is built: no agents, tasks, terminals, questions, every thread's turns or messages. A service that does
      // not know it answers in full, which carries the same fields.
      if (asOptionalBoolean(p.statusOnly, 'statusOnly') === true) {
        const mark = ctx.mms.orchestrator.transcriptMark(threadId)
        return {
          activity: ctx.mms.threadRuntimes.get(threadId)?.activity ?? 'idle',
          activeTurn: {
            active: ctx.mms.orchestrator.isTurnActive(threadId),
            running: ctx.mms.orchestrator.isActiveTurnRunning(threadId),
            ...turnRunOf(ctx.mms.runEngine, threadId)
          },
          turnState: ctx.mms.orchestrator.getTurnState(threadId),
          // Whether the service holds a turn state for the thread, which a full answer tells by its `turnSnapshot`.
          turnHeld: Object.prototype.hasOwnProperty.call(ctx.mms.orchestrator.getTurnSnapshot(), threadId),
          ...(mark ? { messagesMark: mark } : {}),
          revision: ctx.globalSequence()
        }
      }
      // Opening a thread that is not loaded reads its page and (when unhydrated) its agent/task registries in the read
      // worker, so a cold open never blocks the service main thread behind other threads' synchronous saves.
      const needsHydrate = !ctx.mms.threadRuntimes.get(threadId)?.isHydrated
      const pagePromise = !ctx.mms.orchestrator.hasSession(threadId) && withTranscript
        ? ctx.mms.threads.readMessagePage(threadId, {
          limit: newest ?? Number.MAX_SAFE_INTEGER,
          maxBytes: newest ? ROUTED_SNAPSHOT_MESSAGE_BYTES : Number.MAX_SAFE_INTEGER,
          images: true
        })
        : undefined
      const registriesPromise = needsHydrate ? ctx.mms.threads.readThreadRegistriesAsync(threadId) : undefined
      const [page, asyncRegistries] = await Promise.all([pagePromise, registriesPromise])
      const currentThread = ctx.mms.threads.getThread(threadId)
      if (!currentThread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // Use the off-loop registries only when they match the page's exact database snapshot (or no page was read);
      // otherwise fall back to synchronous hydration so stale registries are never installed.
      const savedRegistries = asyncRegistries && (!page || (asyncRegistries.seq === page.seq && asyncRegistries.epoch === page.epoch))
        ? { agents: asyncRegistries.agents, tasks: asyncRegistries.tasks }
        : undefined
      const rt = ctx.mms.threadRuntimes.getOrHydrate(threadId, savedRegistries)
      const turnActive = ctx.mms.orchestrator.isTurnActive(threadId)
      const turnRunning = ctx.mms.orchestrator.isActiveTurnRunning(threadId)
      const pendingQuestions = ctx.mms.questions.listShownForThread(threadId)
      const common = {
        thread: currentThread,
        agents: rt.agents.list(),
        tasks: rt.tasks.list(),
        ptys: ctx.mms.ptyManager.list(threadId),
        activity: rt.activity,
        pendingQuestions,
        // `runId`: the run the turn is, which a device's Stop names so it ends that run alone (absent while none is).
        activeTurn: { active: turnActive, running: turnRunning, ...turnRunOf(ctx.mms.runEngine, threadId) },
        turnState: ctx.mms.orchestrator.getTurnState(threadId),
        turnSnapshot: withoutLocalOnlyKeys(ctx, ctx.mms.orchestrator.getTurnSnapshot()),
        revision: ctx.globalSequence()
      }
      const pageOnly = !ctx.mms.orchestrator.hasSession(threadId) &&
        (!withTranscript || (page !== undefined && !page.messages.some(isOpenActivityRow)))
      if (pageOnly) {
        // Masked as a loaded thread's messages are: a value registered as a secret after a message was saved too.
        if (page) ctx.mms.orchestrator.maskThreadMessages(threadId, page.messages)
        const items = ctx.mms.runEngine.queue.list(threadId)
        return {
          ...common,
          messages: withNewestImages(page?.messages ?? []),
          ...(page?.earlier ? { earlier: page.earlier } : {}),
          queue: withTranscript ? withImageBudget(ctx.mms.orchestrator.queueAsShown(threadId, listVisibleQueue(items))) : [],
          claimed: withImageBudget(ctx.mms.orchestrator.queueAsShown(threadId, listClaimedQueue(items).filter((item) => !item.internal))),
          connectionFailed: rt.connectionFailed,
          ...(page ? { seq: page.seq, epoch: page.epoch } : {})
        }
      }
      // A thread kept in thread.db is read off the event loop first, so loading its session below finds it in memory.
      await ctx.mms.threads.warmThread(threadId)
      const session = ctx.mms.orchestrator.getOrCreateSession(threadId)
      const all = withTranscript ? ctx.mms.orchestrator.getMessages(threadId) : []
      const shown = newest ? newestPage(all, newest, ROUTED_SNAPSHOT_MESSAGE_BYTES) : { messages: all }
      const position = ctx.mms.threads.threadDbPosition(threadId)
      const mark = ctx.mms.orchestrator.transcriptMark(threadId)
      return {
        ...common,
        // The mark of the transcript this answer carries, for a later `statusOnly` read to compare.
        ...(withTranscript && mark ? { messagesMark: mark } : {}),
        messages: withNewestImages(shown.messages),
        ...(shown.earlier ? { earlier: shown.earlier } : {}),
        queue: withTranscript ? withImageBudget(ctx.mms.orchestrator.listQueue(threadId)) : [],
        claimed: withImageBudget(ctx.mms.orchestrator.queueAsShown(threadId, listClaimedQueue(session.queue).filter((item) => !item.internal))),
        connectionFailed: session.failedConnectionRequest !== null || rt.connectionFailed,
        ...(position ?? {})
      }
    }
    case 'thread.messages': {
      // A page of the messages before (or after) one, for a reader that was given only part of a long transcript.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'before', 'after', 'limit', 'index', 'textOffset', 'textMax'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (p.index !== undefined) {
        if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
        return agentMessagesPage(ctx.mms.orchestrator.visibleMessagesWithoutLoading(threadId), p)
      }
      if (p.textOffset !== undefined || p.textMax !== undefined) throw new DomainRpcError('invalid_params', 'textOffset and textMax go with index.')
      const before = asOptionalString(p.before, 256)
      const after = asOptionalString(p.after, 256)
      if ((before === undefined) === (after === undefined)) throw new DomainRpcError('invalid_params', 'Name a message to page before or after.')
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: MESSAGES_PAGE_MAX }) ?? MESSAGES_PAGE_DEFAULT
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const cursor = before ?? after
      let page: { messages: ChatMessage[]; earlier?: unknown; later?: unknown } | undefined
      const fromDatabase = !ctx.mms.orchestrator.hasSession(threadId)
      if (fromDatabase) {
        // An index range in the read worker; the thread is not loaded.
        page = await ctx.mms.threads.readMessagePage(threadId, { before, after, limit, maxBytes: ROUTED_MESSAGES_PAGE_BYTES })
      }
      // A page showing work still running loads the session, which settles work a previous daemon left running.
      const settle = page !== undefined && page.messages.some(isOpenActivityRow)
      if (!fromDatabase || settle) {
        await ctx.mms.threads.warmThread(threadId)
        if (settle) ctx.mms.orchestrator.getOrCreateSession(threadId)
        const messages = ctx.mms.orchestrator.getMessages(threadId)
        page = before !== undefined ? messagesBefore(messages, before, limit, ROUTED_MESSAGES_PAGE_BYTES) : messagesAfter(messages, after!, limit, ROUTED_MESSAGES_PAGE_BYTES)
      } else if (page) ctx.mms.orchestrator.maskThreadMessages(threadId, page.messages)
      if (!page) throw new DomainRpcError('message_not_found', 'That message is not in this thread.', { threadId, ...(before !== undefined ? { before } : { after: cursor }) })
      // Images are loaded one at a time when they are shown (`thread.messageImage`).
      return {
        messages: page.messages.map(withoutImageBytes),
        ...(page.earlier ? { earlier: page.earlier } : {}),
        ...(page.later ? { later: page.later } : {})
      }
    }
    case 'thread.messageImage': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'messageId', 'queueItemId', 'index'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const index = asBoundedInt(p.index, 'index', { min: 0, max: 255 })
      const messageId = asOptionalString(p.messageId, 256)
      const queueItemId = asOptionalString(p.queueItemId, 256)
      if ((messageId === undefined) === (queueItemId === undefined)) throw new DomainRpcError('invalid_params', 'Name a messageId or a queueItemId.')
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const unloaded = !ctx.mms.orchestrator.hasSession(threadId)
      const owner = messageId !== undefined
        ? unloaded
          ? await ctx.mms.threads.readMessage(threadId, messageId)
          : ctx.mms.orchestrator.getMessages(threadId).find((message) => message.id === messageId)
        : unloaded
          ? ctx.mms.runEngine.queue.list(threadId).find((item) => item.id === queueItemId)
          : ctx.mms.orchestrator.listQueue(threadId).find((item) => item.id === queueItemId)
      const image = imageAt(owner, index)
      if (!image) throw new DomainRpcError('image_not_found', 'There is no such image.', { threadId, ...(messageId !== undefined ? { messageId } : { queueItemId }), index })
      return image
    }
    case 'thread.attachedFile': {
      // A file kept with the thread (attached in its composer here, or sent with a message from another device), in
      // pages, for another device's chips: only a file directly in the thread's own folder of files (`threadFiles.ts`).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'path', 'offset'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const path = asString(p.path, 'path', 4096)
      const offset = asOptionalBoundedInt(p.offset, 'offset', { min: 0, max: REMOTE_BOT_FILE_BYTES }) ?? 0
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return await readThreadFilePage(threadId, ctx.mms.threads.getThreadDir(threadId), path, offset)
    }
    case 'thread.keepFile': {
      // A file a person attached in a window here, before its message is sent: the message names the copy kept with the
      // thread (`keepAttachedFile`). The only way a path becomes a copy, and only for such a window: another device, the
      // CLI and agents may write any path in a message, and none of them ever makes Mousse read it.
      if (!fromLocalWindow(ctx)) throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer attaches a file by its path')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'path'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const path = asString(p.path, 'path', 4096)
      if (!isAbsolute(path) || path.includes('\0')) throw new DomainRpcError('invalid_params', 'path must be absolute')
      const thread = ctx.mms.threads.getThread(threadId)
      if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // A chat without a project has no folder of its own (its Files panel shows the home folder).
      const workspace = thread.projectId ? await localFilesRoot(ctx, { threadId }) : undefined
      return { path: await keepAttachedFile({ threadId, threadDir: ctx.mms.threads.getThreadDir(threadId), path, workspace }) }
    }
    case 'thread.replyImage': {
      // A picture file a reply shows by its path (`![…](C:\…\shot.png)`, `<img src="C:\…\shot.png">`), in pieces. Only a
      // source the named reply's own text shows qualifies, never a person's prompt, and the file must be a picture by its name and by its first bytes:
      // a window reads what the transcript already shows, and nothing else of this computer's disk. One kept with the
      // thread (`ChatMessage.shownPictures`) is read as it was when the reply was written.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'messageId', 'src', 'offset', 'length'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const messageId = asString(p.messageId, 'messageId', 256)
      const src = asString(p.src, 'src', 4096)
      // This computer's own window shows as large a picture as Files does.
      const guard = ctx.connection?.bridgeCaller ? guardFor(ctx) : undefined
      const maxBytes = guard ? REPLY_IMAGE_MAX_BYTES : MAX_ASSET_BYTES
      const offset = asOptionalBoundedInt(p.offset, 'offset', { min: 0, max: maxBytes }) ?? 0
      const length = asOptionalBoundedInt(p.length, 'length', { min: 1, max: FILE_ASSET_PIECE_BYTES }) ?? FILE_ASSET_PIECE_BYTES
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // A picture from the web the reply shows: fetched and kept by this service (`WebPictures`), never by a window, and
      // only an address the reply's own text shows as a picture. The reply is read again once the piece is read, so a
      // thread deleted or cleared meanwhile hands nothing over.
      if (webImageAddress(src)) {
        const shown = async () => {
          const now = !ctx.mms.orchestrator.hasSession(threadId)
            ? await ctx.mms.threads.readMessage(threadId, messageId)
            : ctx.mms.orchestrator.getMessages(threadId).find((message) => message.id === messageId)
          const address = now?.role === 'assistant' && ctx.mms.threads.getThread(threadId)
            ? replyTexts(now).map((text) => replyWebImage(text, src)).find((found) => found !== null) ?? null
            : null
          if (!address) throw new DomainRpcError('image_not_found', 'That reply shows no such picture.', { threadId, messageId })
          return address
        }
        const piece = await threadWebPicture(ctx, threadId, await shown(), p)
        await shown()
        return piece
      }
      const unloaded = !ctx.mms.orchestrator.hasSession(threadId)
      const reply = unloaded
        ? await ctx.mms.threads.readMessage(threadId, messageId)
        : ctx.mms.orchestrator.getMessages(threadId).find((message) => message.id === messageId)
      const path = reply?.role === 'assistant'
        ? replyTexts(reply).map((text) => replyFileImage(text, src)).find((found) => found !== null) ?? null
        : null
      if (!path) throw new DomainRpcError('image_not_found', 'That reply shows no such picture.', { threadId, messageId })
      const kept = shownPicturesOf(reply?.shownPictures).find((picture) => picture.path === path)
      return await fileCall(ctx, async () => {
        if (kept) {
          const piece = await readHandedFilePiece(kept, ctx.mms.threads.getThreadDir(threadId), offset, length, guard)
          if (!SHOWN_IMAGE_TYPES.has(piece.mimeType)) throw new DomainRpcError('not_an_image', 'That file is not a picture.')
          return piece
        }
        const root = dirname(path)
        const name = basename(path)
        const head = await ctx.mms.fileService.readAssetRange(root, name, 0, 16, guard)
        if (head.size > maxBytes) throw new DomainRpcError('image_too_large', 'That picture is too large to show from another computer.')
        const mimeType = imageTypeOfBytes(head.data)
        if (!mimeType) throw new DomainRpcError('not_an_image', 'That file is not a picture.')
        const { data, size, mtimeMs } = offset === 0 && length <= head.data.length
          ? head
          : await ctx.mms.fileService.readAssetRange(root, name, offset, length, guard)
        // In whole milliseconds, as a record has it: a read under way goes on from the copy once there is one.
        return { mimeType, size, ...(typeof mtimeMs === 'number' ? { mtimeMs: Math.round(mtimeMs) } : {}), offset, data: Buffer.from(data).toString('base64') }
      })
    }
    case 'thread.handedFile': {
      // A file a reply hands the person (`files_attach`), in pieces: found only by the stored reply and the file's id,
      // never by a path the caller names, and read where it was handed or from the thread's copy (`handedFiles/read.ts`).
      // The reply is read again once the piece is read, so a thread deleted or cleared meanwhile hands nothing over.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'messageId', 'fileId', 'offset', 'length'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const messageId = asString(p.messageId, 'messageId', 256)
      const fileId = asString(p.fileId, 'fileId', 256)
      const offset = asOptionalBoundedInt(p.offset, 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0
      const length = asOptionalBoundedInt(p.length, 'length', { min: 1, max: FILE_ASSET_PIECE_BYTES }) ?? FILE_ASSET_PIECE_BYTES
      const handed = async () => {
        const file = handedFilesOf((await replyOf(ctx, threadId, messageId))?.handedFiles).find((item) => item.id === fileId)
        if (!file) throw new DomainRpcError('file_not_found', 'That reply hands no such file.', { threadId, messageId, fileId })
        return file
      }
      // Another computer reads only through its guard, and only a record that kept where its path leads.
      const guard = ctx.connection?.bridgeCaller ? guardFor(ctx) : undefined
      const piece = await fileCall(ctx, async () => readHandedFilePiece(await handed(), ctx.mms.threads.getThreadDir(threadId), offset, length, guard))
      await handed()
      return piece
    }
    case 'thread.handedFileStates': {
      // Whether each file a reply hands can be opened, and for a window here where, for its chips: one call per reply, by
      // the stored records only.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'messageId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const messageId = asString(p.messageId, 'messageId', 256)
      const files = handedFilesOf((await replyOf(ctx, threadId, messageId))?.handedFiles)
      // Another computer is told a file in a place it may never read is unavailable, not whether it is there.
      const guard = ctx.connection?.bridgeCaller ? guardFor(ctx) : undefined
      return { files: await Promise.all(files.map((file) => handedFileNow(file, ctx.mms.threads.getThreadDir(threadId), guard))) }
    }
    case 'threads.regenerateTitle': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const before = ctx.mms.threads.getThread(threadId)
      if (!before) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      await ctx.mms.threads.warmThread?.(threadId).catch(() => undefined)
      const messages = ctx.mms.orchestrator.getMessages(threadId)
      // Only local desktop/CLI callers may read linked GitHub PR/issue metadata through this computer's `gh` CLI.
      const allowLinkLookup = connectionIsLocal(ctx.connection) && !ctx.connection?.bridgeCaller && !ctx.routedAgent
      const title = allowLinkLookup
        ? await ctx.mms.orchestrator.generateThreadTitle(messages, threadId)
        : await ctx.mms.orchestrator.generateThreadTitle(messages, threadId, { allowLinkLookup: false })
      if (!title) throw new DomainRpcError('title_unavailable', 'The title model returned an empty title.')
      // A rename made while the title was being written wins over it.
      const now = ctx.mms.threads.getThread(threadId)
      const renamedMeanwhile = Boolean(before && now && (now.name !== before.name || (now.titleSource === 'user' && before.titleSource !== 'user')))
      const thread = renamedMeanwhile ? now! : ctx.mms.threads.updateThreadMeta(threadId, { name: title, titleSource: 'final' })
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.setModel': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'model', 'ifRevision'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const model = p.model
      let override: ModelOverride | undefined
      if (model !== undefined && model !== null) override = namedModel(ctx, model, ctx.mms.threads.getThread(threadId)?.projectId)
      const ifRevision = refuseStaleRevision(ctx, threadId, p.ifRevision)
      // A thread that hasn't started chooses its mode again; one that has keeps it, on a model that has it.
      const target = ctx.mms.threads.getThread(threadId)!
      if (permissionModeSettled(target)) ctx.mms.orchestrator.requirePermissionMode(threadId, override, ctx.mms.orchestrator.threadPermissionMode(threadId))
      const next = ctx.mms.orchestrator.setThreadModelOverride(threadId, override, ifRevision !== undefined ? { ifRevision } : {})
      if (next && !ctx.routedAgent) {
        // The global default keeps the instance, so later default turns resolve the same agent.
        ctx.mms.settings.set({ provider: { instanceId: next.instanceId, llmProvider: next.llmProvider, model: next.model, effort: next.effort, name: next.name } })
        ctx.emitEvent?.('settings.changed', { settings: ctx.mms.settings.get() })
        // And the thread's project starts its next new thread on it.
        rememberPick(ctx, threadId, { model: next })
      }
      const thread = ctx.mms.threads.getThread(threadId)
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, modelOverride: next, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.setWorktreeEnabled': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const enabled = asOptionalBoolean(p.enabled, 'enabled') === true
      // A checkout the person picked is remembered for the project; one a send records as it was shown is not.
      const pickedCheckout = asOptionalBoolean(p.picked, 'picked') === true
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // An incognito chat is in no project and has no worktree (`Thread.incognito`).
      if (enabled && ctx.mms.orchestrator.isIncognito(threadId)) throw new DomainRpcError('invalid_params', 'An incognito chat has no worktree')
      const directory = ctx.mms.threads.getThreadDir(threadId)
      const thread = await setDraftCheckout(directory, { enabled, picked: pickedCheckout }, async ({ enabled, picked }, latest, replaced) => {
        // The worktree being made is the one chosen, so the choice is only recorded: the first message reaches its turn
        // now, which waits for the worktree itself and can be stopped (`settledPreparation` before its lease).
        if (enabled && isPreparing(directory)) {
          const chosen = ctx.mms.threads.setThreadWorktreeEnabled(threadId, true)
          if (picked) rememberPick(ctx, threadId, { worktreeEnabled: true })
          return chosen
        }
        // A message accepted for that worktree still waits: another choice now would take the worktree away and run the
        // message in the project's folder.
        const refuseWhileMessageWaits = (): void => {
          if (enabled || ctx.mms.threads.getThread(threadId)?.worktreeEnabled === false) return
          if (arrivedSends.has(threadId) || ctx.mms.orchestrator.hasAcceptedMessage(threadId)) throw worktreeLocked('A message in this chat is waiting for its worktree. Let it run or remove it, then switch.')
        }
        refuseWhileMessageWaits()
        await settledPreparation(directory, replaced)
        if (!latest()) return ctx.mms.threads.getThread(threadId)!
        refuseWhileMessageWaits()
        // Refused at once, without waiting for the thread's lease: the window then makes a new thread for the send.
        const shown = ctx.mms.threads.getThread(threadId)
        if (shown && shown.worktreeEnabled !== enabled && checkoutLocked(ctx, threadId, directory, new ThreadWorkspaceManager(directory).load())) {
          if (!latest()) return shown
          throw worktreeLocked()
        }
        const lease = await waitAcquireExecutionLease(directory, { source: 'draft-checkout-choice' })
        try {
          const manager = new ThreadWorkspaceManager(directory)
          let workspace = manager.load()
          const current = ctx.mms.threads.getThread(threadId)!
          if (!latest()) return current
          if (workspace && !workspace.prepared && current.worktreeEnabled === enabled) {
            if (picked) rememberPick(ctx, threadId, { worktreeEnabled: enabled })
            return current
          }
          if (workspace && !workspace.prepared && (workspace.lifecycle === 'ready' || workspace.lifecycle === 'provisioning')) {
            // A project-folder record of a thread that never ran (a terminal, branch switch or file write on the empty
            // chat made it) holds nothing: it is dropped and the switch goes ahead.
            if (checkoutLocked(ctx, threadId, directory, workspace) || !await manager.dropUnusedProjectFolder(threadId, lease)) throw worktreeLocked()
            workspace = manager.load()
          }
          if (enabled && workspace?.prepared) await manager.forgetGonePreparation(lease)
          if (!latest()) return ctx.mms.threads.getThread(threadId)!
          refuseWhileMessageWaits()
          const updated = ctx.mms.threads.setThreadWorktreeEnabled(threadId, enabled)
          if (picked) rememberPick(ctx, threadId, { worktreeEnabled: enabled })
          if (!enabled && workspace?.prepared) {
            await manager.releasePrepared(lease, () => latest() && ctx.mms.threads.getThread(threadId)?.worktreeEnabled === false)
          }
          return updated
        } finally {
          releaseExecutionLeaseHandle(lease)
        }
      }).catch((error: unknown) => {
        // The refusal of another caller's later switch to the project's folder leaves this caller the worktree it chose.
        const kept = enabled && error instanceof DomainRpcError && error.code === 'worktree_locked' ? ctx.mms.threads.getThread(threadId) : null
        if (kept?.worktreeEnabled) return kept
        throw error
      })
      if (enabled && thread.worktreeEnabled && ctx.connection?.clientType === 'gui' && !ctx.connection.bridgeCaller) prepareShownNewThread(ctx, threadId)
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.setExpiry': {
      // When the thread archives itself (`Thread.expiresAt`), or null for never. A subagent follows its root.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'expiresAt', 'stopsRun'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const thread = ctx.mms.threads.getThread(threadId)
      if (!thread) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      if (thread.lineage) throw new DomainRpcError('invalid_params', 'A subagent expires with the thread that started it')
      if (thread.incognito) throw new DomainRpcError('invalid_params', 'An incognito chat is deleted when you leave it; it has no expiry')
      const expiresAt = p.expiresAt === null ? null : asString(p.expiresAt, 'expiresAt', 64)
      const problem = expiresAt === null ? undefined : expiryRefusal(expiresAt)
      if (problem) throw new DomainRpcError('invalid_params', problem)
      // An expired thread is already being archived; its expiry can no longer change.
      if (isThreadExpired(thread)) throw new DomainRpcError('thread_expired', 'This thread has expired and is being archived.', { threadId })
      const updated = ctx.mms.threads.updateThreadMeta(threadId, {
        expiresAt: expiresAt ?? undefined,
        expiryStopsRun: expiresAt !== null && asOptionalBoolean(p.stopsRun, 'stopsRun') === true ? true : undefined
      }, { touch: false })
      ctx.mms.threadExpiry?.reschedule()
      // Its subagents on other computers expire with it there too (issue #685).
      ctx.mms.orchestrator.threadExpiryChanged(threadId, starterOfCaller(ctx.connection))
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread: updated, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'threads.senders': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return threadSenders(ctx.mms, threadId, ctx.connection?.bridgeCaller?.node as NodeId | undefined)
    }
    case 'threads.approvalRules': {
      // The thread's "Always for this thread" rules (SPEC §17.8). Not exposed on the Bridge.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return { threadId, rules: ctx.mms.orchestrator.listApprovalRules(threadId) }
    }
    case 'threads.approvalRequests': {
      // The thread's saved approval requests with the answers they got, for its transcript. Not exposed on the Bridge.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return { threadId, requests: ctx.mms.orchestrator.listApprovalRequests(threadId) }
    }
    case 'threads.clearApprovalRules': {
      // Revokes one rule (`ruleId`) or every rule of the thread. Not exposed on the Bridge.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'ruleId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const ruleId = asOptionalString(p.ruleId, 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const { removed } = ctx.mms.orchestrator.clearApprovalRules(threadId, ruleId)
      return { threadId, removed, rules: ctx.mms.orchestrator.listApprovalRules(threadId) }
    }
    case 'orchestrator.send': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, [
        'threadId', 'content', 'forceQueue', 'source', 'mode', 'images', 'requestId', 'workflowInvocationId',
        'clientRequestId', 'await', 'continuationOfRunId', 'acknowledgeUncertain', 'refuseWhilePaused', 'conversationBranchId', 'expect', 'steer', 'steerRunId', 'spoken',
        ROUTED_SEND_WINDOW_KEY
      ])
      const threadId = asString(p.threadId, 'threadId', 256)
      const content = asString(p.content, 'content')
      const routedWindow = asOptionalString(p[ROUTED_SEND_WINDOW_KEY], 16)
      if (routedWindow !== undefined && routedWindow !== 'binds' && routedWindow !== 'older')
        throw new DomainRpcError('invalid_params', `${ROUTED_SEND_WINDOW_KEY} must be binds or older`)
      // A parent's follow-up to a subagent on this computer: a paused thread refuses it, as for a parent here.
      const refuseWhilePaused = asOptionalBoolean(p.refuseWhilePaused, 'refuseWhilePaused') === true
      const forceQueue = asOptionalBoolean(p.forceQueue, 'forceQueue') === true
      // A person's Steer (a window here, or the CLI): it joins the busy thread's turn instead of waiting for it.
      const steer = asOptionalBoolean(p.steer, 'steer') === true && (isPerson(ctx.connection) || ctx.connection?.clientType === 'cli')
      const steerRunId = steer ? asOptionalString(p.steerRunId, 256) : undefined
      const source = admittedChatSource(ctx, asOptionalString(p.source, 64) ?? 'protocol')
      const mode = asOptionalChatMode(p.mode, 'mode')
      const images = asOptionalChatImages(p.images, 'images')
      const spoken = asOptionalBoolean(p.spoken, 'spoken') === true
      // A turn loads the whole thread; one kept in thread.db (or released from memory) is read off the event loop first.
      if (ctx.mms.threads.getThread(threadId)) await ctx.mms.orchestrator.ensureSessionLoaded(threadId).catch(() => undefined)
      if (!ctx.mms.threads.getThread(threadId)) {
        throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      }
      // Idempotency key (SPEC §6): a repeat with the same id and text answers with the first send's run.
      // It is not taken from `requestId`, which names a slash workflow's receipt and is optional; the
      // app and the CLI pass the same value in both when a repeat must not run twice.
      const clientRequestId = asOptionalClientRequestId(p.clientRequestId)
      // SPEC §12.7: `ack` returns once the send and its turn.start effect are committed.
      const awaitMode = asOptionalSendAwaitMode(p.await)
      // SPEC §16.4: "Continue" after a restart; an uncertain run needs `acknowledgeUncertain`.
      const continuationOfRunId = asOptionalString(p.continuationOfRunId, 256)
      const acknowledgeUncertain = asOptionalBoolean(p.acknowledgeUncertain, 'acknowledgeUncertain') === true
      if (p.acknowledgeUncertain !== undefined && !continuationOfRunId)
        throw new DomainRpcError('invalid_params', 'acknowledgeUncertain applies only with continuationOfRunId')
      ctx.mms.orchestrator.getOrCreateSession(threadId)
      const prepared = await prepareChatInput(ctx, threadId, { content, mode, images }, p)
      // An edited prompt names the branch it was made for; the turn refuses to run on another.
      const conversationBranchId = asOptionalString(p.conversationBranchId, 256)
      const input: OrchestratorSendInput = conversationBranchId || spoken ? {
        ...(typeof prepared === 'string' ? { content: prepared } : prepared),
        ...(conversationBranchId ? { conversationBranchId } : {}),
        ...(spoken ? { spoken: true } : {})
      } : prepared
      // A send bound to what the composer showed: compared here, and again inside the engine's admission. The turn is then
      // pinned to the compared model and capped at the compared mode, so a later change can only narrow it.
      // A thread a window made for its first message runs that message only bound to what a window showed: a window here,
      // or one on another computer (its router marks the send, `ROUTED_SEND_WINDOW_KEY`). A window that binds and did not
      // (a lost update) is refused, so it reads the thread again; an older one is told to update. The CLI, automations,
      // bots and agents may send it unbound.
      // A thread with a turn already admitted (the first still setting up its worktree, say) has had its first message:
      // this one is queued as any other.
      if (p.expect === undefined && ctx.mms.threads.getThread(threadId)?.firstSendPending && !ctx.mms.orchestrator.isActiveTurnRunning(threadId)) {
        const window = ctx.connection?.clientType === 'gui'
          ? (ctx.connection.capabilities.has(FIRST_SEND_BINDING_CAPABILITY) ? 'binds' : 'older')
          : ctx.connection?.clientType === 'bridge' ? routedWindow : undefined
        // A Stop before the first prompt leaves binding pending. The engine can still replay an admitted Steer
        // after checking its prompt and any explicit target against the receipt.
        const receipt = window && steer && clientRequestId ? ctx.mms.runEngine.store.getReceipt(clientRequestId) : undefined
        const receiptRunId = receipt?.threadId === threadId && receipt.commandKind === 'send' && receipt.status === 'accepted'
          ? (receipt.result as { steerRunId?: string } | null)?.steerRunId
          : undefined
        if (receiptRunId === undefined && window === 'binds')
          throw new DomainRpcError('first_send_unbound', "This chat's first message has to be sent with the settings it shows. Send it again.", { threadId })
        if (receiptRunId === undefined && window === 'older')
          throw new DomainRpcError('first_send_unbound', 'Update Mousse to send the first message in this chat.', { threadId, update: true })
      }
      const bound = p.expect === undefined ? undefined : boundTurnSettings(ctx, threadId, p.expect)
      if (bound?.picked && bound.chosenMode) rememberPick(ctx, threadId, { permissionMode: bound.chosenMode })
      // Before the send: a send may answer only once its turn has run, and the thread shows in the sidebar from the click.
      showWrittenThread(ctx, threadId)
      return queueItemForClient(await ctx.mms.orchestrator.send(input, false, {
        threadId,
        source,
        forceQueue,
        clientRequestId,
        awaitMode,
        ...(fromLocalWindow(ctx) && awaitMode !== 'ack' ? { fromComposer: true as const } : {}),
        ...(steer ? { steer: true, steerRunId } : {}),
        actor: questionAnswerer(ctx),
        // A bound send runs on the model and in the mode that were shown, and never waits in the queue. The
        // engine compares again inside its admission, under the thread's lock, before the run is committed.
        ...(bound ? { refuseQueue: true, bindCheck: () => { boundTurnSettings(ctx, threadId, p.expect) }, ...(bound.chosenMode ? { chosenMode: bound.chosenMode } : {}), ...(bound.model ? { modelOverride: bound.model } : {}) } : {}),
        ...turnSenderOf(ctx),
        ...(refuseWhilePaused ? { refuseWhilePaused } : {}),
        ...(continuationOfRunId ? { continuationOfRunId, acknowledgeUncertain } : {})
      }))
    }
    case 'orchestrator.sendAccepted': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'clientRequestId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const clientRequestId = asString(p.clientRequestId, 'clientRequestId', 128)
      const receipt = ctx.mms.runEngine.store.getReceipt(clientRequestId)
      return { accepted: receipt?.threadId === threadId && receipt.commandKind === 'send' && receipt.status === 'accepted' }
    }
    case 'orchestrator.abort': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'clearQueue', 'runId', 'clientRequestId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const clearQueue = asOptionalBoolean(p.clearQueue, 'clearQueue') === true
      const runId = asOptionalString(p.runId, 256)
      if (runId) {
        const clientRequestId = asOptionalClientRequestId(p.clientRequestId) ?? randomUUID()
        return runCommandResponse(await ctx.mms.orchestrator.abortRun(runId, clientRequestId, threadId, starterOfCaller(ctx.connection)), runId)
      }
      // With or without a runId a Stop is `stopThread`: the thread and every subagent below it.
      const stopped = await ctx.mms.orchestrator.stopThread(threadId, 'user', { starter: starterOfCaller(ctx.connection), clearQueue, clientRequestId: asOptionalClientRequestId(p.clientRequestId) })
      return { ok: stopped.ok }
    }
    case 'orchestrator.steer': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'text', 'runId', 'clientRequestId', 'source', 'spoken'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const text = asString(p.text, 'text')
      const runId = asOptionalString(p.runId, 256)
      const spoken = asOptionalBoolean(p.spoken, 'spoken') === true
      // A person's steer, from a window or the CLI, brings an archived thread back first.
      if (isPerson(ctx.connection) || ctx.connection?.clientType === 'cli') await ctx.mms.orchestrator.unarchiveOnSend(threadId, starterOfCaller(ctx.connection))
      if (runId) {
        const clientRequestId = asOptionalClientRequestId(p.clientRequestId) ?? randomUUID()
        const response = runCommandResponse(await ctx.mms.orchestrator.steerRun(runId, text, clientRequestId, threadId, undefined, turnSenderOf(ctx), spoken ? true : undefined), runId)
        noteSentFrom(ctx, threadId)
        showWrittenThread(ctx, threadId)
        return response
      }
      // Prefer mid-turn steer; fall back to external enqueue when no local turn.
      const result = ctx.mms.orchestrator.steerThreadOrEnqueue(threadId, text, {
        source: admittedChatSource(ctx, asOptionalString(p.source, 64) ?? 'protocol-steer'),
        ...(spoken ? { spoken: true } : {}),
        ...turnSenderOf(ctx)
      })
      noteSentFrom(ctx, threadId)
      if (result.steered || result.queued) showWrittenThread(ctx, threadId)
      return { ok: result.steered || result.queued, steered: result.steered, queued: result.queued }
    }
    case 'orchestrator.retrySetup': {
      // Retry on a thread whose worktree could not be set up (`Thread.setupFailure`): its kept message, sent once.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (ctx.mms.threads.getThread(threadId)) await ctx.mms.orchestrator.ensureSessionLoaded(threadId).catch(() => undefined)
      showWrittenThread(ctx, threadId)
      const response = await ctx.mms.orchestrator.retrySetup(threadId, turnSenderOf(ctx))
      return { ok: true, queued: response.queued === true }
    }
    case 'orchestrator.trustSetupFolder': {
      // Trust this folder, on a thread whose worktree Git refused because another account owns the project's folder.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'at'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const at = asOptionalString(p.at, 64)
      if (ctx.mms.threads.getThread(threadId)) await ctx.mms.orchestrator.ensureSessionLoaded(threadId).catch(() => undefined)
      return await ctx.mms.orchestrator.trustSetupFolder(threadId, gitUserAction(ctx, 'Trust this folder'), at)
    }
    case 'orchestrator.retry': {
      const p = isObject(params) ? params : {}
      const threadId = asOptionalString(p.threadId, 256)
      const ok = ctx.mms.orchestrator.retryLastConnection(threadId)
      return { ok }
    }
    case 'runs.list': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'limit'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 200 }) ?? 50
      return { runs: ctx.mms.runEngine.listRuns(threadId, { limit }) }
    }
    case 'runs.get': {
      const p = isObject(params) ? params : {}
      // `threadId` only routes a call to the computer that runs the thread (the owner checks the run is its).
      rejectUnknownKeys(p, ['runId', 'threadId'])
      const runId = asString(p.runId, 'runId', 256)
      const run = ctx.mms.runEngine.getRun(runId)
      // A run named with a thread is that thread's, or there is none.
      const threadId = asOptionalString(p.threadId, 256)
      if (!run || (threadId !== undefined && run.threadId !== threadId)) throw new DomainRpcError('run_not_found', 'Run not found', { runId })
      // What the run runs on, once its turn started: a computer that follows it shows that, never its own default.
      const bound = ctx.mms.runEngine.bindingForRun(runId)
      if (!bound) return { run }
      const model = storedSelection(ctx, { instanceId: bound.instanceId, llmProvider: '', model: bound.model, ...(bound.effort ? { effort: bound.effort } : {}) })
      const name = ctx.mms.harness?.modelName(model.instanceId, model.model)
      return { run, model: { ...model, ...(name ? { name } : {}) } }
    }
    case 'runs.events': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'afterSeq', 'limit'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const afterSeq = asOptionalBoundedInt(p.afterSeq, 'afterSeq', { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 500 }) ?? 500
      return {
        events: ctx.mms.runEngine.listEvents(threadId, { afterSeq, limit }),
        maxSeq: ctx.mms.runEngine.maxSeq(threadId)
      }
    }
    case 'runs.wait': {
      // An agent on another computer waits on a run of this thread (`thread_wait`, issue #1160): answered from the run
      // events here, at most `ROUTED_RUN_WAIT_MAX_MS` later.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'runId', 'timeoutMs'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const runId = asOptionalString(p.runId, 256)
      const timeoutMs = asOptionalBoundedInt(p.timeoutMs, 'timeoutMs', { min: 0, max: ROUTED_RUN_WAIT_MAX_MS }) ?? ROUTED_RUN_WAIT_MAX_MS
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      if (runId !== undefined && ctx.mms.runEngine.getRun(runId)?.threadId !== threadId) throw new DomainRpcError('run_not_found', 'Run not found', { runId })
      // The wait ends when its caller goes away, and when the profile closes: an archive waits for every request.
      const signal = AbortSignal.any([ctx.mms.requestShutdownSignal, ...(ctx.connection?.lifetime ? [ctx.connection.lifetime] : [])])
      return waitOnRun({
        engine: ctx.mms.runEngine,
        waitingOnPerson: (id) => ctx.mms.questions.listPendingForThread(id).length,
        queued: (id) => ctx.mms.orchestrator.queuedCount(id),
        reply: (id, ended) => jobResultOf(undefined, ctx.mms.orchestrator.visibleMessagesWithoutLoading(id), ended)
      }, { threadId, ...(runId ? { runId } : {}), timeoutMs, resultMaxChars: THREAD_RESULT_MAX_CHARS, signal })
    }
    case 'runs.effects': {
      // The newest effects of the thread (at most EFFECT_PAGE_MAX), oldest first; `before` pages back.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'limit', 'before'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: EFFECT_PAGE_MAX }) ?? EFFECT_PAGE_MAX
      const before = asOptionalBoundedInt(p.before, 'before', { min: 1, max: Number.MAX_SAFE_INTEGER })
      return ctx.mms.runEngine.outbox.pageForThread(threadId, { limit, before })
    }
    case 'runs.credentials': {
      // Mousse MCP credentials minted for the thread's runs (SPEC §15.1); never the token hash.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      return { credentials: ctx.mms.mcpCredentials.listForThread(threadId) }
    }
    case 'runs.transfers': {
      // Fork and merge-back transfers into or out of the thread (SPEC §16.2).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      return { transfers: ctx.mms.runEngine.transfers.listForThread(threadId) }
    }
    case 'runs.resumeNow': {
      // Continue a run a usage limit paused, now instead of at the reset time. A run that is not paused (the
      // banner has not caught up with a hand-over or a Cancel) is refused `conflict`.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['runId', 'threadId'])
      const runId = asString(p.runId, 'runId', 256)
      return asRpcRejection(() => ctx.mms.orchestrator.resumePausedRun(runId))
    }
    case 'threads.goal': {
      // The thread's goal (`/goal`, issue #1207): show it, set it (and queue its first turn), adopt it for the first message
      // a new chat just sent, clear it, continue a goal that is not working, or stop it (and the turn running for it).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'action', 'text'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const action = asString(p.action, 'action', 16)
      if (action !== 'show' && action !== 'set' && action !== 'adopt' && action !== 'clear' && action !== 'continue' && action !== 'stop')
        throw new DomainRpcError('invalid_params', 'action must be show, set, adopt, clear, continue or stop')
      const text = action === 'set' || action === 'adopt' ? asString(p.text, 'text', MAX_GOAL_TEXT) : undefined
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      try {
        return ctx.mms.orchestrator.threadGoal(threadId, action, starterOfCaller(ctx.connection), text)
      } catch (error) {
        if (error instanceof GoalError) throw new DomainRpcError(error.code === 'not_found' ? 'thread_not_found' : error.code === 'invalid' ? 'invalid_params' : 'conflict', error.message, { threadId })
        throw error
      }
    }
    case 'threads.chainHold': {
      // The person's Continue or Stop on a chain of agent messages held at its budget (issue #1443), asked on the thread
      // the chain started in. Only a person answers it: an agent, an automation or the CLI never lets a chain go on.
      // A routed call counts only when the calling computer's router marked it a window's (`ROUTED_SEND_WINDOW_KEY`), as it
      // does for a window and for nothing else: an authenticated device alone is not a person.
      const p = isObject(params) ? params : {}
      const routed = ctx.connection?.clientType === 'bridge'
      if (!isPerson(ctx.connection) || (routed && p[ROUTED_SEND_WINDOW_KEY] !== 'person'))
        throw new DomainRpcError('forbidden', 'Only a person at a Mousse window answers a held chain of agent messages')
      rejectUnknownKeys(p, ['threadId', 'chainId', 'holdId', 'answer', ...(routed ? [ROUTED_SEND_WINDOW_KEY] : [])])
      const threadId = asString(p.threadId, 'threadId', 256)
      const chainId = asString(p.chainId, 'chainId', 256)
      const holdId = asString(p.holdId, 'holdId', 256)
      const answer = asString(p.answer, 'answer', 16)
      if (answer !== 'continue' && answer !== 'stop') throw new DomainRpcError('invalid_params', 'answer must be continue or stop')
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      return asRpcRejection(() => ctx.mms.orchestrator.answerChainHold(threadId, chainId, answer, { holdId }))
    }
    case 'runs.cancelPause': {
      // End a pause without continuing: the run is cancelled and the thread's held messages go on.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['runId', 'threadId'])
      const runId = asString(p.runId, 'runId', 256)
      return asRpcRejection(() => ctx.mms.orchestrator.cancelPausedRun(runId))
    }
    case 'thread.fork': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['sourceThreadId', 'atRunOrdinal', 'title', 'clientRequestId', 'sideChat', 'forkId', 'permissionMode', 'model'])
      const sourceThreadId = asString(p.sourceThreadId, 'sourceThreadId', 256)
      const atRunOrdinal = p.atRunOrdinal === 'latest_stable'
        ? 'latest_stable' as const
        : asOptionalBoundedInt(p.atRunOrdinal, 'atRunOrdinal', { min: 1, max: Number.MAX_SAFE_INTEGER })
      const title = asOptionalString(p.title, 256)
      const clientRequestId = asOptionalClientRequestId(p.clientRequestId) ?? randomUUID()
      if (p.sideChat !== undefined && typeof p.sideChat !== 'boolean') throw new DomainRpcError('invalid_params', 'sideChat must be a boolean')
      const sideChat = p.sideChat === true
      // The id names a folder, so only a UUID is taken; one that already names a thread is refused as the fork is made.
      const forkId = asOptionalString(p.forkId, 36)
      if (forkId !== undefined && (!sideChat || !UUID_PATTERN.test(forkId))) throw new DomainRpcError('invalid_params', 'forkId must be the UUID of a new side chat')
      const source = ctx.mms.threads.getThread(sourceThreadId)
      if (!source) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: sourceThreadId })
      // An incognito chat is forked only from a Mousse window, as one is started: the fork carries its conversation.
      if (!fromLocalWindow(ctx) && ctx.mms.orchestrator.isIncognito(sourceThreadId))
        throw new DomainRpcError('invalid_params', 'An incognito chat can only be forked from a Mousse window on its own computer')
      // A side chat lives in its parent's panel; a side chat has no panel of its own to hold one.
      if (sideChat && isSideChatThread(source)) throw new DomainRpcError('invalid_params', 'A side chat cannot have side chats of its own.')
      const permissionMode = namedMode(ctx, p.permissionMode)
      const model = p.model === undefined ? undefined : namedModel(ctx, p.model, source.projectId)
      const forked = await asRpcRejection(() => ctx.mms.runEngine.forkThread({
        sourceThreadId, atRunOrdinal, title, clientRequestId,
        ...(sideChat ? { sideChat } : {}),
        ...(forkId ? { forkId } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(model ? { model } : {})
      }))
      if (!forked.replayed) ctx.emitEvent?.('threads.updated', { threads: ctx.mms.threads.listAllThreads() })
      return { threadId: forked.threadId, transferId: forked.transferId, replayed: forked.replayed }
    }
    case 'thread.mergeBack': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['forkThreadId', 'clientRequestId'])
      const forkThreadId = asString(p.forkThreadId, 'forkThreadId', 256)
      const clientRequestId = asOptionalClientRequestId(p.clientRequestId) ?? randomUUID()
      const fork = ctx.mms.threads.getThread(forkThreadId)
      if (!fork) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId: forkThreadId })
      // A side chat stays on the side: nothing it says reaches the thread it was opened from.
      if (isSideChatThread(fork)) throw new DomainRpcError('invalid_params', 'A side chat does not hand its work back to its thread.')
      const merged = await asRpcRejection(() => ctx.mms.runEngine.mergeBack({ forkThreadId, clientRequestId }))
      return { transferId: merged.transferId, parentThreadId: merged.parentThreadId, replayed: merged.replayed }
    }
    case 'orchestrator.isTurnActive': {
      // Lightweight turn probe — avoids full thread.snapshot (messages/agents/tasks).
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) {
        throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      }
      return {
        active: ctx.mms.orchestrator.isTurnActive(threadId),
        running: ctx.mms.orchestrator.isActiveTurnRunning(threadId)
      }
    }
    case 'queue.list': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      // A window asks for the queue of every thread it switches to. That loads no session: a session holds the whole
      // thread, and nothing releases it, so browsing threads kept every one of them in memory.
      if (ctx.mms.threads.lifecycleStore?.get(threadId)) ctx.mms.threads.assertThreadAdmission(threadId)
      // Read from disk (after an agent command a crash left unfinished is finished): the queue a change that names
      // the revision is checked against. `open` is false while a merge-back keeps the queue from taking messages.
      const snapshot = ctx.mms.orchestrator.queueSnapshot(threadId)
      return {
        items: withImageBudget(listVisibleQueue([...snapshot.items, ...snapshot.claimed, ...(snapshot.uncertain ?? [])])),
        claimed: withImageBudget(snapshot.claimed.filter((item) => item.intent !== 'steer')),
        revision: snapshot.revision,
        open: snapshot.open,
        ...(snapshot.blockedReason ? { blockedReason: snapshot.blockedReason } : {})
      }
    }
    case 'queue.enqueue': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const content = asString(p.content, 'content')
      const mode = asOptionalChatMode(p.mode, 'mode')
      const images = asOptionalChatImages(p.images, 'images')
      const spoken = asOptionalBoolean(p.spoken, 'spoken') === true
      const source = admittedChatSource(ctx, asOptionalString(p.source, 64) ?? 'protocol')
      ctx.mms.orchestrator.assertQueueOpen(threadId)
      const prepared = await prepareChatInput(ctx, threadId, { content, mode, images }, p)
      const input: OrchestratorSendInput = spoken
        ? { ...(typeof prepared === 'string' ? { content: prepared } : prepared), spoken: true }
        : prepared
      const item = await ctx.mms.orchestrator.enqueueAndDrain(
        threadId,
        input,
        // The sender's id stays on the item, so the device that sent it knows its message in the queue.
        { source, clientRequestId: asOptionalString(p.requestId, 64), ...turnSenderOf(ctx) }
      )
      noteSentFrom(ctx, threadId)
      return { item: withImageBudget(ctx.mms.orchestrator.queueAsShown(threadId, [item]))[0], items: withImageBudget(ctx.mms.orchestrator.listQueue(threadId)) }
    }
    case 'queue.edit': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const itemId = asString(p.itemId, 'itemId', 256)
      const content = asOptionalString(p.content)
      const mode = asOptionalChatMode(p.mode, 'mode')
      if (content === undefined && mode === undefined) throw new DomainRpcError('invalid_params', 'queue.edit needs content or mode.')
      const expectedRevision = asOptionalString(p.expectedRevision, 64)
      // Who wrote the message and the mode limit it carries stay as they are; the edit changes the text and chat mode only.
      // An edit from another computer records the sender.
      const item = queueRpc(() => ctx.mms.orchestrator.editQueuedItem(threadId, itemId, { content, mode }, { expectedRevision, ...turnSenderOf(ctx) }))
      noteSentFrom(ctx, threadId)
      return { item: withImageBudget(ctx.mms.orchestrator.queueAsShown(threadId, [item]))[0], items: withImageBudget(ctx.mms.orchestrator.listQueue(threadId)) }
    }
    case 'queue.reorder': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const orderedIds = asStringArray(p.orderedIds, 'orderedIds', {
        unique: true,
        maxItems: 10_000
      })
      const expectedRevision = asOptionalString(p.expectedRevision, 64)
      const items = queueRpc(() => ctx.mms.orchestrator.reorderQueue(threadId, orderedIds, { expectedRevision }))
      return { items: withImageBudget(items) }
    }
    case 'queue.remove': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const itemId = asString(p.itemId, 'itemId', 256)
      const expectedRevision = asOptionalString(p.expectedRevision, 64)
      const removed = queueRpc(() => ctx.mms.orchestrator.removeQueuedItem(threadId, itemId, { expectedRevision }))
      if (!removed) {
        const current = ctx.mms.orchestrator
          .getOrCreateSession(threadId)
          .queue.find((item) => item.id === itemId)
        if (current?.state === 'claimed' || current?.state === 'steering') {
          throw new DomainRpcError('item_started', 'Queued message already started and can no longer be removed.')
        }
        throw new DomainRpcError('queue_item_not_found', 'Queued message was not found or is no longer removable.')
      }
      return { outcome: 'removed', removed: withImageBudget(ctx.mms.orchestrator.queueAsShown(threadId, [removed]))[0] }
    }
    case 'queue.promoteToSteer': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const itemId = asString(p.itemId, 'itemId', 256)
      const expectedRevision = asOptionalString(p.expectedRevision, 64)
      const expectedRunId = asOptionalString(p.expectedRunId, 256)
      // A thread released from memory is read off the event loop before the Steer reaches it.
      if (!ctx.mms.orchestrator.hasSession(threadId) && ctx.mms.threads.getThread(threadId)) await ctx.mms.orchestrator.ensureSessionLoaded(threadId).catch(() => undefined)
      // A refusal says why in plain words, with its stable code (`personSteerRefusal`).
      const sent = queueRpc(() => {
        try {
          return ctx.mms.orchestrator.promoteQueueItem(threadId, itemId, { expectedRevision, expectedRunId, sender: turnSenderOf(ctx) })
        } catch (error) {
          throw personSteerRefusal(error)
        }
      })
      return { ok: sent.ok, ...(sent.notice ? { notice: sent.notice } : {}), items: withImageBudget(ctx.mms.orchestrator.listQueue(threadId)) }
    }
    case 'queue.interrupt': {
      // Send now on a live turn's waiting steers: the wait the click was shown for (`SteerWaitState.waitRev`).
      // Only a person sends it: a window on this computer, or one on another of the user's computers (a routed call).
      // The CLI and agents have no Send now: it ends what another caller's turn runs.
      if (!isPerson(ctx.connection)) throw new DomainRpcError('forbidden', 'Send now is only for a person at a Mousse window')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'runId', 'waitRev'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const runId = asString(p.runId, 'runId', 256)
      const waitRev = asOptionalBoundedInt(p.waitRev, 'waitRev', { min: 1, max: Number.MAX_SAFE_INTEGER })
      if (waitRev === undefined) throw new DomainRpcError('invalid_params', 'waitRev is required')
      ctx.mms.orchestrator.assertAnsweredAsSteer(threadId, turnSenderOf(ctx))
      return ctx.mms.orchestrator.interruptSteer({ threadId, runId, waitRev })
    }
    case 'queue.resolveUncertain': {
      // A person's answer to a queued message whose delivery is uncertain (`QueuedMessage.state` `uncertain`).
      if (!isPerson(ctx.connection)) throw new DomainRpcError('forbidden', 'Only a person decides what becomes of a message that may have been delivered')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'itemId', 'action', 'clientRequestId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const itemId = asString(p.itemId, 'itemId', 256)
      if (p.action !== 'resend' && p.action !== 'dismiss') throw new DomainRpcError('invalid_params', 'action must be resend or dismiss')
      const action = p.action
      const clientRequestId = asOptionalClientRequestId(p.clientRequestId) ?? randomUUID()
      const result = queueRpc(() => ctx.mms.orchestrator.resolveUncertainQueueItem(threadId, itemId, action, clientRequestId))
      return { ...result, items: withImageBudget(ctx.mms.orchestrator.listQueue(threadId)) }
    }
    case 'orchestrator.contextUsage': {
      const p = isObject(params) ? params : {}
      const threadId = asOptionalString(p.threadId, 256)
      const draftInput = asOptionalString(p.draftInput) ?? ''
      const mode = asOptionalChatMode(p.mode, 'mode')
      const input =
        mode !== undefined ? { draftInput, mode } : draftInput
      return await ctx.mms.orchestrator.getContextUsage(input, threadId)
    }
    case 'orchestrator.answerQuestions': {
      const p = isObject(params) ? params : {}
      const requestId = asString(p.requestId, 'requestId', 256)
      const answers = asAnswersMap(p.answers)
      const pending = ctx.mms.questions.getPending(requestId)
      // Images sent with a plain question's answers (an approval takes none): saved in the thread's folder, and
      // each named in the answer of the question it answers, which is how every question tool carries them.
      const attachments = pending && !pending.approval
        ? attachmentsForQuestions(pending.questions, asOptionalAnswerAttachments(p.attachments))
        : {}
      let sent = answers
      let savedFolder: string | null = null
      if (pending && Object.keys(attachments).length) {
        const threadDir = ctx.mms.threads.getThreadDir(pending.threadId)
        const paths = saveAnswerImages(threadDir, requestId, pending.questions, attachments)
        savedFolder = dirname(Object.values(paths)[0]![0]!)
        sent = answersWithImagePaths(pending.questions, answers, paths)
      }
      const settled = savedFolder
        ? ctx.mms.questions.settle(requestId, sent, questionAnswerer(ctx), { attachments })
        : ctx.mms.questions.settle(requestId, sent, questionAnswerer(ctx))
      if (!settled.ok && savedFolder) removeAnswerImages(savedFolder)
      // A question asked without waiting is recorded the same way, at once: its answer reaches the agent later, through
      // the thread's inbox, and the message that delivers it shows nothing more.
      if (settled.ok && pending) {
        // Answers reach the model through the tool result; the transcript records them too, shown
        // as a step of the agent's turn (`questionAnswers`), with the images under the answers they came with.
        const { images, indexes } = answerMessageImages(pending.questions, attachments)
        ctx.mms.orchestrator.recordQuestionResponseMessage(
          pending.threadId,
          formatQuestionAnswersMessage(pending.questions, sent),
          describeQuestionAnswers(pending.questions, answers, indexes),
          images,
          pending.askedAt
        )
      }
      // The loser of a race learns who won and what they decided (SPEC §17.4).
      if (!settled.ok && (settled.reason === 'already_answered' || settled.reason === 'cancelled'))
        return {
          ok: false,
          reason: settled.reason,
          ...(settled.answeredBy ? { answeredBy: settled.answeredBy } : {}),
          ...(settled.decision ? { decision: settled.decision } : {}),
          ...(settled.cancelReason ? { cancelReason: settled.cancelReason } : {})
        }
      return { ok: settled.ok }
    }
    case 'orchestrator.dismissQuestions': {
      const p = isObject(params) ? params : {}
      const requestId = asString(p.requestId, 'requestId', 256)
      const pending = ctx.mms.questions.getPending(requestId)
      const ok = ctx.mms.questions.dismiss(requestId, questionAnswerer(ctx))
      if (ok && pending) {
        // Closing a workflow's card is an answer to it: kept in the conversation as one.
        const step = pending.questions[0]?.workflow ? pending.questions[0] : undefined
        const closed = step && { [step.id]: step.workflow === 'allow' ? step.options[1]!.id : 'Stop workflow' }
        ctx.mms.orchestrator.recordQuestionResponseMessage(
          pending.threadId,
          closed ? formatQuestionAnswersMessage(pending.questions, closed) : formatQuestionDismissMessage(pending.questions),
          closed && describeQuestionAnswers(pending.questions, closed)
        )
      }
      return { ok }
    }
    case 'orchestrator.pendingQuestions': {
      const p = isObject(params) ? params : {}
      const threadId = asOptionalString(p.threadId, 256)
      // A request over the Bridge (no connection of its own) is shown without "Always for this thread": a linked
      // device cannot list or revoke rules, so it does not make them.
      const shown = ctx.connection ? <T extends { questions: unknown[] }>(entry: T): T => entry : withoutStandingRules
      if (threadId) return { pending: ctx.mms.questions.listShownForThread(threadId).map(shown) }
      // A request the bot that started its thread answers is marked, so a window leaves it out of Needs me.
      const supervisorOf = (entry: { requestId: string; threadId: string }) => ctx.mms.orchestrator.supervisorOf(entry.threadId, entry.requestId)
      return { pending: ctx.mms.questions.listAllPending().map((entry) => (supervisorOf(entry) ? { ...shown(entry), supervised: true } : shown(entry))) }
    }
    case 'subagents.stopAll': {
      // Lineage's Stop all: every subagent of the thread that is working, each with its own subtree; the thread keeps running.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      return { threadId, ...(await ctx.mms.orchestrator.stopSubagents(threadId, starterOfCaller(ctx.connection))) }
    }
    case 'subagents.fork': {
      // A person starts a forked subagent of the thread, such as a review by another model (issue #3456). It runs on
      // exactly the agent, model and level given, read-only unless `readOnly: false`, and never starts a turn of the
      // thread or blocks its queue. A refusal comes back as `{ started: false, code, message }`.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'prompt', 'instanceId', 'model', 'effort', 'title', 'headEntryId', 'atRunOrdinal', 'excerpt', 'readOnly', 'clientRequestId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      if (p.headEntryId !== undefined && p.atRunOrdinal !== undefined) throw new DomainRpcError('invalid_params', 'Give headEntryId or atRunOrdinal, not both')
      let excerpt: SubagentForkRequest['excerpt']
      if (p.excerpt !== undefined && p.excerpt !== null) {
        if (!isObject(p.excerpt)) throw new DomainRpcError('invalid_params', 'excerpt must be an object with text')
        rejectUnknownKeys(p.excerpt, ['text', 'messageId'])
        const messageId = asOptionalString(p.excerpt.messageId, 256)
        excerpt = { text: asString(p.excerpt.text, 'excerpt.text', SUBAGENT_FORK_EXCERPT_MAX_CHARS), ...(messageId ? { messageId } : {}) }
      }
      const effort = asOptionalString(p.effort, 64)?.trim()
      const title = asOptionalString(p.title, 256)?.trim()
      const headEntryId = asOptionalString(p.headEntryId, 256)
      const atRunOrdinal = asOptionalBoundedInt(p.atRunOrdinal, 'atRunOrdinal', { min: 1, max: Number.MAX_SAFE_INTEGER })
      const readOnly = asOptionalBoolean(p.readOnly, 'readOnly')
      const clientRequestId = asOptionalClientRequestId(p.clientRequestId)
      return asRpcRejection(() => ctx.mms.orchestrator.startForkedSubagent({
        threadId,
        prompt: asString(p.prompt, 'prompt'),
        instanceId: asString(p.instanceId, 'instanceId', 256).trim(),
        model: asString(p.model, 'model', 256).trim(),
        ...(effort ? { effort } : {}),
        ...(title ? { title } : {}),
        ...(headEntryId ? { headEntryId } : {}),
        ...(atRunOrdinal !== undefined ? { atRunOrdinal } : {}),
        ...(excerpt ? { excerpt } : {}),
        ...(readOnly !== undefined ? { readOnly } : {}),
        ...(clientRequestId ? { clientRequestId } : {})
      }, starterOfCaller(ctx.connection)))
    }
    case 'subagents.attachTakeaway': {
      // A subagent's takeaway for its parent: delivered once with the parent's next sent message, never blocking its queue.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'childThreadId', 'text', 'clientRequestId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const clientRequestId = asOptionalClientRequestId(p.clientRequestId)
      return asRpcRejection(() => ctx.mms.orchestrator.attachSubagentTakeaway({
        threadId,
        childThreadId: asString(p.childThreadId, 'childThreadId', 256),
        text: asString(p.text, 'text', SUBAGENT_TAKEAWAY_MAX_CHARS * 2),
        ...(clientRequestId ? { clientRequestId } : {})
      }))
    }
    case 'subagents.cancelTakeaway': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'transferId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      return asRpcRejection(() => ctx.mms.orchestrator.cancelSubagentTakeaway({ threadId, transferId: asString(p.transferId, 'transferId', 256) }))
    }
    case 'threads.backgroundWork': {
      // What the thread runs in the background besides its subagents (the composer's status row).
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      return ctx.mms.orchestrator.backgroundWork(threadId)
    }
    case 'threads.stopBackground': {
      // The status row's Stop of one item: a monitor, a background command, a hold, or the provider's own work.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'id'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const id = asString(p.id, 'id', 256)
      return { ok: await ctx.mms.orchestrator.stopBackground(threadId, id) }
    }
    case 'subagents.list': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const engine = ctx.mms.runEngine
      const sources = {
        delegations: engine.delegations,
        inbox: engine.inbox,
        store: engine.store,
        thread: (id: string) => ctx.mms.threads.getThread(id),
        hasPendingQuestion: (id: string) => ctx.mms.questions.waitsForPerson(id),
        // A remote subagent's computer, and what it does there: a question waiting there reads as needing input, not queued.
        remote: (id: string) => ctx.mms.orchestrator.remoteSubagentOverlay(id),
        hasWake: (id: string) => ctx.mms.orchestrator.hasThreadWake(id)
      }
      // Subagents whose thread is gone come apart from `subagents`, so a client that does not know them lists only
      // live ones; the transcript still draws their cards from them.
      return {
        threadId,
        subagents: buildSubagentView(sources, threadId),
        removed: buildRemovedSubagentView(sources, threadId)
      }
    }
    case 'agents.list': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      return { agents: ctx.mms.threadRuntimes.listAgents(threadId), threadId }
    }
    case 'agents.stop': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const agentId = asString(p.agentId, 'agentId', 256)
      const merge = asOptionalBoolean(p.merge, 'merge') === true
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      if (!ctx.mms.threadRuntimes.listAgents(threadId).some((agent) => agent.id === agentId)) {
        throw new DomainRpcError('agent_not_found', `Agent not found in thread: ${agentId}`, { agentId })
      }
      const logs = await ctx.mms.orchestrator.stopAgentForThread(threadId, agentId, merge)
      return { threadId, agentId, logs }
    }
    case 'tasks.list': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      return { tasks: ctx.mms.threadRuntimes.listTasks(threadId), threadId }
    }
    case 'tasks.create': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const description = asString(p.description, 'description')
      const agentId = asOptionalString(p.agentId, 256)
      const status = asOptionalTaskStatus(p.status, 'status')
      const task = ctx.mms.threadRuntimes.createTask(threadId, {
        description,
        agentId,
        ...(status !== undefined ? { status } : {})
      })
      return { task, tasks: ctx.mms.threadRuntimes.listTasks(threadId), threadId }
    }
    case 'tasks.update': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const id = asString(p.id, 'id', 256)
      const status = asOptionalTaskStatus(p.status, 'status')
      const progress = asOptionalBoundedInt(p.progress, 'progress', { min: 0, max: 100 })
      const task = ctx.mms.threadRuntimes.updateTask(threadId, id, {
        description: asOptionalString(p.description),
        ...(status !== undefined ? { status } : {}),
        ...(progress !== undefined ? { progress } : {}),
        message: asOptionalString(p.message),
        summary: asOptionalString(p.summary),
        agentId: p.agentId === null ? null : asOptionalString(p.agentId, 256)
      })
      return { task, tasks: ctx.mms.threadRuntimes.listTasks(threadId), threadId }
    }
    case 'pty.list': {
      const p = isObject(params) ? params : {}
      const threadId = asOptionalString(p.threadId, 256)
      const routed = ctx.connection?.bridgeCaller
      const held = ctx.mms.routedTerminals
      // Another computer whose terminal switch is on (the routed row's check) sees every terminal of the thread, as a
      // window here does. A window of this computer sees who holds each one that another computer opened, so the owner
      // can tell and stop it.
      const shown = await ctx.mms.ptyManager.shownIn(threadId)
      const ptys = ctx.mms.ptyManager.list(threadId)
        .map((entry) => {
          const holder = routed ? undefined : held?.holderOf(entry.ptyId)
          return {
            ...entry,
            ...shown.get(entry.ptyId),
            ...(holder ? { heldBy: { node: holder.node, name: holder.name, openedAt: holder.openedAt } } : {})
          }
        })
      return { ptys }
    }
    case 'pty.create': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      const agentId = asString(p.agentId, 'agentId', 256)
      // A terminal opened from another computer (whose terminal switch is on: the routed row's check) is the person's own
      // shell on this computer, as one opened here is. Its folder is held to the thread's, as a window's is.
      const routed = ctx.connection?.bridgeCaller
      if (routed && threadId === '__unbound__') throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // A terminal of no thread that names no folder starts in the home folder, not wherever the service was started.
      let cwd = asOptionalString(p.cwd, 4096) ?? (threadId === '__unbound__' ? homedir() : process.cwd())
      // The quick action that opened it, by name (`RunningRegistry` tells agents what runs in it).
      const label = routed ? undefined : asOptionalString(p.label, 60)?.trim() || undefined
      // Linux: a shell started now belongs to the desktop as it is now, so what runs in it finds the clipboard and windows.
      await syncProcessGraphicalSession()
      const options = { threadId, screen: ctx.connection?.bridgeCaller?.node, ...(p.cols === undefined ? {} : asTerminalSize(p)), ...(label ? { label } : {}) }
      const task = threadId !== '__unbound__' ? ctx.mms.threads.getThread(threadId) : undefined
      if (threadId !== '__unbound__' && !task) throw new DomainRpcError('thread_not_found', 'Task not found for terminal', { threadId })
      const directory = task ? ctx.mms.threads.getThreadDir(threadId) : undefined
      // A shell started in a folder that is not there ends at once; say so instead of handing back a terminal that died.
      const startable = (folder: string): string => {
        let folderThere = false
        // Resolved as the terminal resolves it (`PtyManager.create`).
        try { folderThere = statSync(resolve(folder || process.env.HOME || process.cwd())).isDirectory() } catch { /* not there */ }
        if (!folderThere) throw new DomainRpcError('folder_missing', 'That folder is not on this computer, so the terminal cannot start in it.', { threadId })
        return folder
      }
      if (task && ctx.mms.threadRuntimes.listAgents(threadId).find((agent) => agent.id === agentId)?.workspacePolicy?.access === 'read-only') throw new DomainRpcError('terminal_not_allowed', 'Read-only agents cannot open an arbitrary shell')
      if (task && directory && terminalBeforeWork(ctx, threadId, directory, task)) {
        // The project's own folder, as a new project-folder chat uses it; a folder the window names inside it is kept.
        const projectPath = resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId)
        if (!projectPath) throw new DomainRpcError('thread_has_no_folder', 'Task has no project workspace')
        let folder = projectPath
        if (p.cwd !== undefined) { try { folder = assertEpisodePath(projectPath, cwd) } catch { folder = projectPath } }
        // Not while the thread is trashed or deleted.
        const ptyId = withThreadLifecyclePath(directory, 'execution', () => ctx.mms.ptyManager.create(agentId, startable(folder), options))
        routed?.onTerminalCreated?.(ptyId)
        ctx.mms.threadRuntimes.registerPty(threadId, ptyId)
        return { ptyId, ptys: ctx.mms.ptyManager.list(threadId) }
      }
      const manager = directory ? new ThreadWorkspaceManager(directory) : undefined
      const terminalFolder = (metadata: ThreadWorkspaceMetadata | undefined): void => {
        const projectPath = task?.projectId ? resolveThreadProjectPath(ctx.mms.projects, ctx.mms.threads, threadId) : undefined
        if (!metadata) {
          if (p.cwd === undefined) cwd = projectPath ?? cwd
          // A folder another computer names is the project's, or one inside it.
          else if (routed && projectPath) cwd = assertEpisodePath(projectPath, cwd)
        } else if (p.cwd === undefined || cwd === projectPath) {
          cwd = manager!.workingFolder(projectPath ?? metadata.worktreePath, metadata)
        } else {
          cwd = assertEpisodePath(metadata.worktreePath, cwd)
        }
      }
      // Sets up the folder and starts the shell; synchronous, so it runs inside the admission check.
      const open = (): string => {
        const metadata = manager?.load()
        terminalFolder(metadata)
        if (task && !task.projectId && !metadata) {
          // Projectless tasks have a durable private scratch root. A caller's
          // generic cwd hint never turns this into an unchecked project shell.
          const descriptor = assertEpisodePath(directory!, 'terminal-workspace.json')
          const binding = { schemaVersion: 1, kind: 'task-terminal-scratch', threadId, workspaceRelativePath: 'terminal-workspace' }
          if (existsSync(descriptor)) {
            const saved = JSON.parse(readFileSync(descriptor, 'utf8'))
            if (JSON.stringify(saved) !== JSON.stringify(binding)) throw new Error('Task terminal scratch binding is invalid')
          } else { enableVersionedLifecycleWriter(directory!); atomicWriteJsonSync(descriptor, binding) }
          cwd = assertEpisodePath(directory!, binding.workspaceRelativePath)
          mkdirSync(cwd, { recursive: true })
          cwd = assertEpisodePath(directory!, binding.workspaceRelativePath)
        }
        // A thread's folder is kept by `opening` below. A terminal of no thread is seen by cleanup only once it runs, right
        // after this, so it does not start in a worktree cleanup has already said goes.
        if (!task && ctx.mms.worktreeList.leaving(cwd)) throw new DomainRpcError('folder_missing', 'That worktree is being put away, so the terminal cannot start in it.', { threadId })
        return ctx.mms.ptyManager.create(agentId, startable(cwd), options)
      }
      // A terminal is the person's own shell: it takes no lease, records no action and never waits for a turn. It waits only
      // while its thread's folder is being made or brought back, and cleanup keeps the folder from the moment it is asked for.
      const opened = task ? ctx.mms.ptyManager.opening(threadId) : undefined
      let ptyId: string
      try {
        if (task?.projectId) await ensureOwnedTaskWorkspace(ctx, { threadId })
        // Not while the thread is trashed or deleted.
        ptyId = directory ? withThreadLifecyclePath(directory, 'execution', open) : open()
      } finally { opened?.() }
      // A terminal another computer opened is that computer's from the moment it exists.
      routed?.onTerminalCreated?.(ptyId)
      // `__unbound__` is used by project terminals opened without an active
      // chat thread and must not hydrate a fake thread runtime.
      if (threadId !== '__unbound__') {
        ctx.mms.threadRuntimes.registerPty(threadId, ptyId)
      }
      return {
        ptyId,
        ptys: ctx.mms.ptyManager.list(threadId)
      }
    }
    case 'pty.write': {
      const p = isObject(params) ? params : {}
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      if (typeof p.data !== 'string') throw new Error('data must be a string')
      if (p.data.length > 256_000) throw new Error('data exceeds max size')
      ctx.mms.ptyManager.write(ptyId, p.data)
      return { ok: true }
    }
    case 'pty.resize': {
      const p = isObject(params) ? params : {}
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      const { cols, rows } = asTerminalSize(p)
      ctx.mms.ptyManager.resize(ptyId, cols, rows, ctx.connection?.bridgeCaller?.node, p.use === true)
      return { ok: true }
    }
    case 'pty.kill': {
      const p = isObject(params) ? params : {}
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      const lookup = ctx.mms.ptyManager.lookup(ptyId)
      // Stopped by a person here (not by the device that opened it): the audit says so.
      if (!ctx.connection?.bridgeCaller) ctx.mms.routedTerminals?.stoppedByOwner(ptyId)
      await ctx.mms.ptyManager.killAndWait(ptyId)
      if (lookup.alive) {
        ctx.mms.threadRuntimes.unregisterPty(lookup.threadId, ptyId)
      }
      return { ok: true }
    }
    case 'pty.detach': {
      // Letting go of a terminal found on another computer is the router's (`ThreadRouter`); a terminal of this computer
      // is read without a stream of its own, so there is nothing to let go of.
      const p = isObject(params) ? params : {}
      asString(p.ptyId, 'ptyId', 256)
      return { ok: true }
    }
    case 'pty.isAlive': {
      const p = isObject(params) ? params : {}
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      return { alive: ctx.mms.ptyManager.isAlive(ptyId), ptyId }
    }
    case 'pty.lookup': {
      const p = isObject(params) ? params : {}
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      return ctx.mms.ptyManager.lookup(ptyId)
    }
    case 'pty.agentRead': {
      // An agent's `terminal_read` from another computer: this computer's own read, its secrets hidden here.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'terminalId', 'lines', 'before'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      try {
        return ctx.mms.orchestrator.agentTerminalRead(threadId, { terminalId: p.terminalId, lines: p.lines, before: p.before })
      } catch (error) {
        throw error instanceof DomainRpcError ? error : new DomainRpcError('invalid_params', error instanceof Error ? error.message : String(error))
      }
    }
    case 'pty.outputSince': {
      const p = isObject(params) ? params : {}
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      const afterSequence = asAfterSequence(p.afterSequence)
      return { ...ctx.mms.ptyManager.getOutputSince(ptyId, afterSequence), ...ctx.mms.ptyManager.usedOn(ptyId, ctx.connection?.bridgeCaller?.node) }
    }
    // A bot's terminal (`shared/bots/personal/terminal.ts`): a shell in the bot's files folder here, made if it is
    // missing. The call names the bot and nothing about where or how the shell runs, so neither a window here nor another
    // computer (behind its terminal switch: the routed row's check) can open one anywhere else. It is kept under the
    // bot's owner key, never a thread's, and answers with the folder it runs in.
    case 'pty.bot.create': {
      const p = isObject(params) ? params : {}
      const botId = asBotTerminalBot(p.botId)
      const agentId = asString(p.agentId, 'agentId', 256)
      if (!isProjectShellAgentId(agentId)) throw new DomainRpcError('invalid_params', "A bot's terminal is a project shell.")
      // A window here opens one for a bot of this profile. Another computer's call names a bot of its own, which is not
      // kept here: only the folder of that name is.
      const routed = ctx.connection?.bridgeCaller
      if (!routed && !ctx.mms.personalBots?.botName(botId)) throw new DomainRpcError('bot_not_found', 'That bot is not on this computer.', { botId })
      const folder = ctx.mms.botFilesFolder(botId)
      mkdirSync(folder, { recursive: true })
      await syncProcessGraphicalSession()
      const ptyId = ctx.mms.ptyManager.create(agentId, folder, { threadId: botTerminalOwner(botId), screen: routed?.node, ...(p.cols === undefined ? {} : asTerminalSize(p)) })
      // A terminal another computer opened is that computer's from the moment it exists.
      routed?.onTerminalCreated?.(ptyId)
      return { ptyId, folder } satisfies BotTerminalCreated
    }
    // The rest act on one of the bot's terminals only: a thread's, or another bot's, is not found by this bot's name.
    case 'pty.bot.isAlive':
    case 'pty.bot.outputSince':
    case 'pty.bot.write':
    case 'pty.bot.resize':
    case 'pty.bot.kill': {
      const p = isObject(params) ? params : {}
      const botId = asBotTerminalBot(p.botId)
      const ptyId = asString(p.ptyId, 'ptyId', 256)
      const found = ctx.mms.ptyManager.lookup(ptyId)
      const mine = found.alive && found.threadId === botTerminalOwner(botId)
      if (method === 'pty.bot.isAlive') return { alive: mine, ptyId }
      if (!mine) throw new DomainRpcError('pty_not_found', 'That terminal has ended.', { ptyId })
      const screen = ctx.connection?.bridgeCaller?.node
      if (method === 'pty.bot.outputSince') return { ...ctx.mms.ptyManager.getOutputSince(ptyId, asAfterSequence(p.afterSequence)), ...ctx.mms.ptyManager.usedOn(ptyId, screen) }
      if (method === 'pty.bot.write') {
        if (typeof p.data !== 'string') throw new Error('data must be a string')
        if (p.data.length > 256_000) throw new Error('data exceeds max size')
        ctx.mms.ptyManager.write(ptyId, p.data)
        return { ok: true }
      }
      if (method === 'pty.bot.resize') {
        const { cols, rows } = asTerminalSize(p)
        ctx.mms.ptyManager.resize(ptyId, cols, rows, screen, p.use === true)
        return { ok: true }
      }
      // Stopped by a person here (not by the device that opened it): the audit says so.
      if (!ctx.connection?.bridgeCaller) ctx.mms.routedTerminals?.stoppedByOwner(ptyId)
      await ctx.mms.ptyManager.killAndWait(ptyId)
      return { ok: true }
    }
    case 'activity.get': {
      const p = isObject(params) ? params : {}
      const threadId = asString(p.threadId, 'threadId', 256)
      return {
        threadId,
        state: ctx.mms.threadRuntimes.getActivity(threadId)
      }
    }
    case 'activity.snapshot': {
      // A personal bot's threads are its chat, not threads anyone counts (`Thread.botOwned`).
      const bots = new Set(ctx.mms.threads.listAllThreads().filter((thread) => thread.botOwned).map((thread) => thread.id))
      const all = ctx.mms.threadRuntimes.getActivitySnapshot()
      const activity = withoutLocalOnlyKeys(ctx, bots.size ? Object.fromEntries(Object.entries(all).filter(([threadId]) => !bots.has(threadId))) : all)
      // A window also gets what the threads of the other computers are doing.
      const remote = ctx.connection?.clientType === 'gui' ? ctx.mms.remoteLists?.activity() : undefined
      // The event number when the statuses were read: a status update numbered after it is newer than this answer,
      // even when it reaches the reader first (#1042).
      return { activity: remote ? { ...activity, ...remote } : activity, revision: ctx.globalSequence() }
    }
    case 'stats.usage':
      return ctx.mms.lineEditStats.getUsageSnapshot(isObject(params) && params.summaryOnly === true ? 'summary' : 'full')
    case 'stats.lineEdits':
      return ctx.mms.lineEditStats.getSnapshot()
    case 'stats.recordManualEdits': {
      const p = isObject(params) ? params : {}
      const expectedProfileId = asOptionalString(p.expectedProfileId, 256)
      if (expectedProfileId && expectedProfileId !== ctx.mms.profileId) {
        throw new DomainRpcError('profile_mismatch', 'Profile changed while saving; edit statistics cannot be attributed to another profile')
      }
      return ctx.mms.lineEditStats.record('manual', asBoundedInt(p.lines, 'lines', { min: 0, max: Number.MAX_SAFE_INTEGER }))
    }
    // ── Scheduled ─────────────────────────────────────────────────────────
    case 'scheduled.list':
      return { jobs: ctx.mms.scheduled.listJobs() }
    case 'scheduled.get': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      return { job: ctx.mms.scheduled.getJob(id) }
    }
    case 'scheduled.create': {
      const p = isObject(params) ? params : {}
      // A call for another computer that reached this one's store (routing is off) is refused: it never falls back here.
      if (p.node !== undefined) throw new DomainRpcError('computer_offline', 'Your other computers are not connected. Turn on working on threads of your other computers in Settings, Devices.', { node: p.node })
      const parsed = asCreateScheduledJobInput(p.input)
      // A thread-event job runs on the pull request's thread unless another one is chosen.
      const threadEvent = parsed.threadEvent ? threadEventTrigger(ctx, parsed.threadEvent, parsed.schedule) : undefined
      const input = { ...parsed, threadEvent, ...(threadEvent && !parsed.threadId && !parsed.newThreadEachRun ? { threadId: threadEvent.threadId } : {}) }
      // The selection is stored as the profile resolves it; a `worktree` workspace names the thread that owns it.
      const checked = checkJobOptions(ctx, input)
      if (input.permissionMode && !opensThreads({ ...input, bot: undefined, threadId: checked.threadId ?? input.threadId })) throw jobRefused(THREAD_JOB_MODE)
      const job = ctx.mms.scheduled.createJob({
        ...input,
        starter: starterOfCaller(ctx.connection),
        ...(checked.selection ? { selection: checked.selection } : {}),
        ...(checked.threadId ? { threadId: checked.threadId } : {})
      })
      // Its pull request is read from now on (a Notify watch on the thread serves it as it is).
      if (threadEvent) ctx.mms.syncThreadEventWatch(threadEvent.threadId)
      return { job, jobs: ctx.mms.scheduled.listJobs() }
    }
    case 'scheduled.update': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      refuseOtherComputersJob(id)
      const patch = asScheduledJobPatch(p.patch)
      const existing = ctx.mms.scheduled.getJob(id)
      if (!existing) throw new Error(`Job not found: ${id}`)
      // A bot's schedule: When, Do, its name and Tell me change; Who, Where and May stay the bot's (its grant).
      if (existing.bot) {
        try {
          // On or off is Pause and Resume, as for any automation; the rest is the bot's own edit.
          const { enabled, ...rest } = patch
          let job = Object.values(rest).some((value) => value !== undefined) ? ctx.mms.botSchedules.update(existing, rest, starterOfCaller(ctx.connection)) : existing
          if (enabled === false) job = ctx.mms.scheduled.pauseJob(id) ?? job
          if (enabled === true) job = ctx.mms.scheduled.resumeJob(id, starterOfCaller(ctx.connection)) ?? job
          return { job, jobs: ctx.mms.scheduled.listJobs() }
        } catch (error) {
          if (error instanceof BotScheduleError) throw jobRefused(error.message)
          throw error
        }
      }
      if (patch.schedule?.kind === 'once' && existing.trigger?.webhook) {
        throw jobRefused('A job with a webhook cannot become a one-time job; disable its webhook first, or use a manual schedule.')
      }
      const wakesOn = existing.trigger?.threadEvent
      if (wakesOn && patch.schedule && patch.schedule.kind !== 'manual') throw jobRefused('It wakes on its pull request, so it has no clock.')
      if (patch.threadEvent && !wakesOn) throw jobRefused('It does not wake on a pull request.')
      // Validate the job as it would be after the change; `null` clears a field.
      const merged = {
        threadId: patch.threadId === undefined ? existing.threadId : patch.threadId ?? undefined,
        projectId: patch.projectId === undefined ? existing.projectId : patch.projectId ?? undefined,
        selection: patch.selection === undefined ? existing.selection : patch.selection ?? undefined,
        workspace: patch.workspace === undefined ? existing.workspace : patch.workspace ?? undefined
      }
      const touchesOptions = ['selection', 'workspace', 'threadId', 'projectId'].some((key) => (patch as Record<string, unknown>)[key] !== undefined)
      const checked = touchesOptions ? checkJobOptions(ctx, merged) : {}
      if (patch.permissionMode && !opensThreads({ ...merged, bot: undefined, threadId: checked.threadId ?? merged.threadId })) throw jobRefused(THREAD_JOB_MODE)
      const job = ctx.mms.scheduled.updateJob(id, {
        // Turning it off alone changes nothing of where it came from.
        ...(patch.enabled === false && Object.keys(patch).length === 1 ? {} : { starter: starterOfCaller(ctx.connection) }),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
        ...(patch.schedule !== undefined ? { schedule: patch.schedule } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.newThreadEachRun !== undefined ? { newThreadEachRun: patch.newThreadEachRun } : {}),
        ...(patch.threadId !== undefined || checked.threadId ? { threadId: checked.threadId ?? (patch.threadId === null ? undefined : patch.threadId) } : {}),
        ...(patch.projectId !== undefined ? { projectId: patch.projectId === null ? undefined : patch.projectId } : {}),
        ...(patch.selection !== undefined ? { selection: patch.selection === null ? undefined : checked.selection ?? patch.selection } : {}),
        ...(patch.agent !== undefined ? { agent: patch.agent === null ? undefined : patch.agent } : {}),
        ...(patch.workspace !== undefined ? { workspace: patch.workspace === null ? undefined : patch.workspace } : {}),
        ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
        ...(patch.tellMe !== undefined ? { tellMe: patch.tellMe } : {}),
        ...(patch.keys !== undefined ? { keys: patch.keys?.length ? patch.keys : undefined } : {}),
        ...(patch.threadEvent && wakesOn ? { trigger: { ...existing.trigger, threadEvent: { ...wakesOn, events: patch.threadEvent.events } } } : {}),
        ...(patch.repeat === null
          ? { repeat: undefined }
          : patch.repeat !== undefined
            ? {
                repeat: {
                  times: patch.repeat.times,
                  completed: existing.repeat?.completed ?? 0
                }
              }
            : {})
      })
      // A draft edited by hand: Turn on reads its problems again.
      if (job?.draft) ctx.mms.automationDrafts?.recheck(id)
      return { job: job?.draft ? ctx.mms.scheduled.getJob(id) ?? job : job, jobs: ctx.mms.scheduled.listJobs() }
    }
    case 'scheduled.delete': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      refuseOtherComputersJob(id)
      const ok = ctx.mms.deleteScheduledJob(id)
      return { ok, jobs: ctx.mms.scheduled.listJobs() }
    }
    case 'scheduled.pause': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      refuseOtherComputersJob(id)
      const reason = asOptionalString(p.reason, 512)
      // `until`: the pause ends by itself then (Pause… → Until tomorrow, Until Monday, Until a date).
      const untilText = asOptionalString(p.until, 64)
      let until: string | undefined
      if (untilText) {
        const at = Date.parse(untilText)
        if (!Number.isFinite(at)) throw jobRefused('until must be a date and time')
        if (at <= Date.now()) throw jobRefused('Pick a time in the future to resume')
        until = new Date(at).toISOString()
      }
      const job = ctx.mms.scheduled.pauseJob(id, reason, until)
      return { job, jobs: ctx.mms.scheduled.listJobs() }
    }
    case 'scheduled.resume': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      refuseOtherComputersJob(id)
      const job = ctx.mms.scheduled.resumeJob(id, starterOfCaller(ctx.connection))
      // A watch that ended meanwhile (a Stop on the thread) starts again for it.
      if (job?.trigger?.threadEvent) ctx.mms.syncThreadEventWatch(job.trigger.threadEvent.threadId)
      return { job, jobs: ctx.mms.scheduled.listJobs() }
    }
    case 'scheduled.run': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      refuseOtherComputersJob(id)
      // A job with a run in flight or waiting in a queue has one occurrence outstanding; say so instead of reporting a start.
      const current = ctx.mms.scheduled.getJob(id)
      const refusal = current ? runNowRefusal(current) : undefined
      if (refusal) throw jobRefused(refusal)
      const job = ctx.mms.scheduled.triggerJob(id, starterOfCaller(ctx.connection))
      // Run now starts within seconds: the scheduler ticks now instead of at the next minute.
      if (job) ctx.mms.scheduled.wake()
      return { job, jobs: ctx.mms.scheduled.listJobs() }
    }
    case 'scheduled.status':
      return { status: ctx.mms.scheduled.getStatus() }
    case 'scheduled.settings.get':
      return { settings: scheduledSettings(ctx.mms.config) }
    case 'scheduled.settings.set': {
      // A person's call over the protocol or the Scheduled page; no tool an agent holds reaches it (the `schedule_*` tools only read the limits).
      const p = isObject(params) ? params : {}
      for (const key of Object.keys(p)) if (!SCHEDULED_SETTING_KEYS.includes(key)) throw jobRefused(`${key} is not allowed`)
      if (Object.keys(p).length === 0) throw jobRefused('Name at least one setting to change')
      // Every value is checked before any is saved, so a refused one changes nothing.
      const update: Partial<ScheduledConfigSection> = {}
      for (const key of Object.keys(AGENT_JOB_LIMIT_SETTINGS) as AgentJobLimitKey[]) {
        const setting = AGENT_JOB_LIMIT_SETTINGS[key]
        if (p[setting] !== undefined) update[setting] = asBoundedInt(p[setting], setting, AGENT_JOB_LIMIT_RANGES[key])
      }
      ctx.mms.config.updateScheduledSection(update)
      // A lower limit never pauses or removes a job: it only refuses the next create or change.
      return { settings: scheduledSettings(ctx.mms.config) }
    }
    case 'scheduled.extend': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      const days = p.days === undefined ? undefined : asBoundedInt(p.days, 'days', { min: 1, max: 365 })
      const job = ctx.mms.scheduled.extendJob(id, starterOfCaller(ctx.connection), days)
      if (!job) throw jobRefused(`Job not found: ${id}`)
      return { job, jobs: ctx.mms.scheduled.listJobs() }
    }
    // The secret is in the `enable` and `rotate` answers only; no other method returns it.
    case 'scheduled.webhook.enable': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      const port = p.port === undefined ? undefined : asBoundedInt(p.port, 'port', { min: 1024, max: 65535 })
      return withWebhookRefusals(async () => {
        const grant = await ctx.mms.enableScheduledWebhook(id, { port })
        // A draft that waited for its request URL can be turned on now.
        const job = grant.job.draft ? recheckedDraft(ctx, id) ?? grant.job : grant.job
        return { ...grant, job, jobs: ctx.mms.scheduled.listJobs() }
      })
    }
    case 'scheduled.webhook.rotate': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      return withWebhookRefusals(async () => ({ ...ctx.mms.scheduled.rotateWebhook(id), url: ctx.mms.scheduledWebhookUrl(id), jobs: ctx.mms.scheduled.listJobs() }))
    }
    case 'scheduled.webhook.disable': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      return withWebhookRefusals(async () => {
        const off = ctx.mms.scheduled.disableWebhook(id)
        const job = off.draft ? recheckedDraft(ctx, id) ?? off : off
        return { job, jobs: ctx.mms.scheduled.listJobs() }
      })
    }
    case 'scheduled.webhook.deliveries': {
      const p = isObject(params) ? params : {}
      const id = asString(p.id, 'id', 256)
      // The URL lets a page that opens later show where senders post; it carries no secret.
      return withWebhookRefusals(async () => ({ deliveries: ctx.mms.scheduled.listWebhookDeliveries(id), url: ctx.mms.scheduledWebhookUrl(id) }))
    }
    // ── MCP / skills ──────────────────────────────────────────────────────
    case 'mcp.listServers': {
      const p = isObject(params) ? params : {}
      const projectPath = asOptionalString(p.projectPath, 4096)
      const snapshot = await ctx.mms.mcpRegistry.discover({
        projectPath: projectPath ?? undefined,
        redactSecrets: true
      })
      return { servers: snapshot.servers }
    }
    case 'mcp.listTools': {
      const p = isObject(params) ? params : {}
      const serverId = asString(p.serverId, 'serverId', 256)
      const projectPath = asOptionalString(p.projectPath, 4096)
      return {
        tools: await ctx.mms.mcpManager.listTools(serverId, projectPath ?? undefined)
      }
    }
    case 'mcp.testServer': {
      const p = isObject(params) ? params : {}
      const serverId = asString(p.serverId, 'serverId', 256)
      const projectPath = asOptionalString(p.projectPath, 4096)
      return {
        result: await ctx.mms.mcpManager.testServer(serverId, projectPath ?? undefined)
      }
    }
    case 'mcp.authenticate': {
      const p = isObject(params) ? params : {}
      const serverId = asString(p.serverId, 'serverId', 256)
      const projectPath = asOptionalString(p.projectPath, 4096)
      return {
        result: await ctx.mms.mcpManager.authenticateServer(
          serverId,
          projectPath ?? undefined
        )
      }
    }
    case 'mcp.restartServer': {
      const p = isObject(params) ? params : {}
      const serverId = asString(p.serverId, 'serverId', 256)
      await ctx.mms.mcpManager.restartServer(serverId)
      await ctx.mms.mcpManager.refreshEnabledServer(serverId)
      ctx.emitEvent?.('mcp.changed', {})
      return { ok: true }
    }
    case 'mcp.getConfigSources': {
      const p = isObject(params) ? params : {}
      const projectPath = asOptionalString(p.projectPath, 4096)
      const snapshot = await ctx.mms.mcpRegistry.discover({
        projectPath: projectPath ?? undefined,
        redactSecrets: true
      })
      return { sources: snapshot.sources ?? [] }
    }
    case 'mcp.writeCursorConfig': {
      const p = isObject(params) ? params : {}
      const scope = asScope(p.scope)
      const projectPath = asOptionalString(p.projectPath, 4096)
      const patch = asCursorMcpConfigPatch(p.patch)
      await ctx.mms.mcpRegistry.writeCursorMcpConfig(
        scope,
        patch,
        projectPath ?? undefined
      )
      ctx.emitEvent?.('mcp.changed', {})
      return { ok: true }
    }
    case 'mcp.openConfigIntent': {
      const p = isObject(params) ? params : {}
      const scope = asScope(p.scope)
      const projectPath = asOptionalString(p.projectPath, 4096)
      // Resolve path only from known registry sources — never trust caller paths.
      const snapshot = await ctx.mms.mcpRegistry.discover({
        projectPath: projectPath ?? undefined,
        redactSecrets: true
      })
      const source = (snapshot.sources ?? []).find((entry: { source?: string; path?: string }) =>
        scope === 'global'
          ? entry.source === 'cursor-global'
          : entry.source === 'cursor-project'
      )
      if (!source?.path) {
        throw new Error('MCP config source not found for scope')
      }
      return {
        intent: {
          kind: 'open-mcp-config',
          scope,
          path: source.path,
          source: source.source
        }
      }
    }
    case 'skills.list': {
      const p = isObject(params) ? params : {}
      const projectPath = asOptionalString(p.projectPath, 4096)
      const snapshot = await ctx.mms.skillsRegistry.discover({
        projectPath: projectPath ?? undefined
      })
      return { snapshot }
    }
    case 'skills.read': {
      const p = isObject(params) ? params : {}
      const skillId = asString(p.skillId, 'skillId', 256)
      const projectPath = asOptionalString(p.projectPath, 4096)
      return {
        result: await ctx.mms.skillsRegistry.readSkill(skillId, {
          projectPath: projectPath ?? undefined
        })
      }
    }
    case 'skills.refresh': {
      const p = isObject(params) ? params : {}
      const projectPath = asOptionalString(p.projectPath, 4096)
      const snapshot = await ctx.mms.skillsRegistry.refresh({
        projectPath: projectPath ?? undefined
      })
      return { snapshot }
    }
    case 'skills.openFolderIntent': {
      const p = isObject(params) ? params : {}
      const scope = asScope(p.scope)
      const projectPath = asOptionalString(p.projectPath, 4096)
      const snapshot = await ctx.mms.skillsRegistry.discover({
        projectPath: projectPath ?? undefined
      })
      const source = (snapshot.sources ?? []).find(
        (entry: { scope?: string; path?: string }) => entry.scope === scope
      )
      if (!source?.path) {
        throw new Error('Skills folder source not found for scope')
      }
      return {
        intent: {
          kind: 'open-skills-folder',
          scope,
          path: source.path
        }
      }
    }
    // ── Settings / providers (daemon-owned) ───────────────────────────────
    case 'settings.get':
      return { settings: ctx.mms.settings.get() }
    case 'settings.set': {
      const p = isObject(params) ? params : {}
      const partial = asSettingsPartial(p.partial) as MousseSettingsUpdate
      const settings = saveSettings(ctx.mms, partial)
      // Computer use's switch or chosen driver changed: a Not now on a setup card no longer stands, and open cards update.
      const access = partial.agentAccess as Record<string, unknown> | undefined
      if (access && (Object.hasOwn(access, 'computerUse') || Object.hasOwn(access, 'computerDriver'))) ctx.mms.orchestrator.computerUseSetup().settingsChanged()
      // Fan-out so all clients observe the same daemon-owned settings immediately.
      ctx.emitEvent?.('settings.changed', { settings })
      return { settings }
    }
    // What bots call the owner (docs/plans/what-bots-call-you.md): the owner's own Settings, Set up Mousse and New bot,
    // at a Mousse window of this computer only; no CLI, agent or other computer. `settings.set` can't change it.
    case 'ownerAddress.set': {
      if (!isLocalWindow(ctx) || ctx.connection?.bridgeCaller) throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer sets what bots call you')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['name', 'setup', 'replaces'])
      if (p.name !== null && typeof p.name !== 'string') throw new DomainRpcError('invalid_params', 'name is text, or null to clear it')
      if (p.setup !== undefined && typeof p.setup !== 'boolean') throw new DomainRpcError('invalid_params', 'setup is true or false')
      if (p.replaces !== undefined && (typeof p.replaces !== 'string' || p.setup !== true)) throw new DomainRpcError('invalid_params', 'replaces is the name a setup field saved before')
      let saved: boolean
      try {
        // A blank name clears it, as null does, and opens the chat ask again. From setup: only while no name is set, or
        // while it is still the name that field saved (`replaces`).
        saved = ctx.mms.ownerAddress.setName(typeof p.name === 'string' && p.name.trim() ? p.name : null, p.setup === true, typeof p.replaces === 'string' ? p.replaces : undefined)
      } catch (error) {
        if (error instanceof OwnerNameRefused) throw new DomainRpcError('invalid_params', error.message)
        throw new DomainRpcError('owner_name_not_saved', error instanceof Error ? error.message : String(error))
      }
      const settings = ctx.mms.settings.get()
      if (saved) ctx.emitEvent?.('settings.changed', { settings })
      return { saved, settings }
    }
    case 'ownerAddress.shown': {
      if (!isLocalWindow(ctx) || ctx.connection?.bridgeCaller) throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer shows what bots call you')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['surface'])
      if (p.surface !== 'setup' && p.surface !== 'newBot') throw new DomainRpcError('invalid_params', 'surface is setup or newBot')
      // Only the window that gets the claim shows the field.
      const claimed = ctx.mms.ownerAddress.claimField(p.surface)
      const settings = ctx.mms.settings.get()
      if (claimed) ctx.emitEvent?.('settings.changed', { settings })
      return { claimed, settings }
    }
    case 'settings.titleOptions': {
      // Settings → Agents → Thread titles, from cached state only: no provider check, no bot model read is waited for.
      const harness = ctx.mms.harness
      const titleOptions: TitleOptions = {
        llmProviders: harness?.listedLlmProviders({ kind: 'device' }) ?? [],
        ...(harness?.titleListing ? { titleListing: harness.titleListing(ctx.mms.settings.get().title) } : {})
      }
      return { titleOptions }
    }
    case 'settings.getOptions': {
      const view = isObject(params) ? params.view : undefined
      const cached = view === 'cached' || view === 'speech'
      const scope = { kind: 'device' } as const
      const { harness, providerAuth, botModels } = ctx.mms
      if (!cached) await providerAuth.init()
      // Settings follows provider events. A read of either listing must not start a probe,
      // including the second snapshot read for bot eligibility.
      const llmProviders = cached
        ? harness?.listedLlmProviders(scope) ?? []
        : (await harness?.llmProviders(scope)) ?? []
      if (view === 'speech') {
        return { options: { themes: THEME_OPTIONS, accentColors: ACCENT_COLORS, llmProviders: [], agentTypes: [], voiceModels: providerAuth.voiceModels(llmProviders) } }
      }
      const agentTypes = buildAgentTypesFromCatalogs(providerAuth.getCatalogLlmProviders())
      const known = cached ? harness?.cachedSnapshots?.(scope) ?? [] : undefined
      const holdable = botModels ? await botModels.holdable(known).catch(() => []) : []
      return {
        options: {
          themes: THEME_OPTIONS,
          accentColors: ACCENT_COLORS,
          llmProviders,
          ...(!cached && { voiceModels: providerAuth.voiceModels(llmProviders) }),
          agentTypes,
          botProviders: botProviderOptions(llmProviders, holdable)
        }
      }
    }
    case 'providers.getUsage': {
      await ctx.mms.claudeSubscription.status()
      // Pi providers read the shared pi-ai credentials; agents (Codex) answer for the bound profile.
      const [usage, claude, agents] = await Promise.all([
        // Providers removed from this profile are left out (`providerAccess`).
        ctx.mms.providerAccess.usage(),
        ctx.mms.claudeSubscription.configured()
          ? ctx.mms.claudeSubscription.getUsage(ctx.mms.worktrees.getRepoRoot())
          : Promise.resolve(undefined),
        // The usage page lists a signed-out agent too, so it can offer Reconnect (`signedOut`).
        ctx.mms.harness?.instances.usage({ kind: 'device' }, { includeSignedOut: true }) ?? Promise.resolve([])
      ])
      const providers = [...usage.providers, ...(claude ? [claude] : []), ...agents]
      // Every limit reading counts toward the trends, whichever read made it.
      for (const provider of providers) recordLimitReading(ctx.mms, provider)
      return { ...usage, providers, fetchedAt: new Date().toISOString() }
    }
    // The usage page's progressive reads (`UsageStore`): every provider it shows first, with its
    // last reading; then one provider (or one proxy sign-in) at a time, each within its own deadline.
    // Both answer only a window or the CLI on this computer, like the proxy key methods below.
    case 'providers.usageSlots': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'Usage is read on its own computer')
      return { slots: usageStore(ctx.mms).slotsWithCache(usageSlotList(ctx.mms)) }
    }
    // A window shows a bot header's usage ring for this provider: it is read every 5 minutes while some window asks
    // (`UsageStore`), and each reading reaches every window as `providers.usage`. Answers with the last reading.
    case 'providers.watchUsage': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'Usage is read on its own computer')
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      const watched = usageStore(ctx.mms).watch(providerId)
      const cached = watched ? cachedUsage(ctx.mms, providerId) : undefined
      return { watched, ...(cached ? { cached } : {}) }
    }
    // How the 5-hour and weekly limits moved, from the readings kept of them (`limitReadings.ts`). Another of the
    // person's computers asks through its routed row (`routed.providers.limitTrends`) to draw them on its Usage page.
    case 'providers.limitTrends': {
      if (!connectionIsLocal(ctx.connection) && !ctx.connection?.bridgeCaller) throw new DomainRpcError('forbidden', 'Usage is read on its own computer')
      const p = isObject(params) ? params : {}
      const range = LIMIT_TREND_RANGES.find((value) => value === p.range) ?? '7d'
      const trends = await limitReadings(ctx.mms.getProfileHomeDir()).trends(range)
      // Which providers chart their sign-ins one by one, by this computer's last reading of each: another computer's
      // page has none of its sign-ins to tell.
      const providers = [...new Set(trends.map((trend) => trend.id.split('#')[0]!))].flatMap((id) => cachedUsage(ctx.mms, id) ?? [])
      return { trends, accounts: accountTrendProviders(trends, providers) }
    }
    // What a link in a message shows of its video, reel or post, read from its site by this computer (`linkPreviews/`).
    // Null for any address that is not one of those (`previewLinkOf`). Another device asks through its own row.
    case 'links.preview': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'A link is read by the computer that shows it')
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['profileId', 'url'])
      return { preview: await ctx.mms.linkPreviews.get(asString(p.url, 'url', 2048)) }
    }
    // Usage history read from the coding agents' own logs on this computer (`usageHistory/`). Another of the
    // person's computers asks over the device link to show it beside its own; it gets the numbers, not the paths.
    case 'usage.history': {
      const p = isObject(params) ? params : {}
      const range = USAGE_HISTORY_RANGES.find((value) => value === p.range) ?? '30d'
      const timeZone = asOptionalString(p.timeZone, 64)
      const agent = typeof p.agent === 'string' && Object.hasOwn(USAGE_AGENT_LABELS, p.agent) ? p.agent as UsageAgentId : undefined
      const history = await usageHistoryReader(ctx.mms.getHomeDir()).history({ range, ...(timeZone ? { timeZone } : {}), ...(agent ? { agent } : {}) })
      // Folders, projects and sessions stay on this computer: another one gets the totals only.
      const visibleHistory = { ...history }
      delete visibleHistory.localProjectSessions
      if (!connectionIsLocal(ctx.connection)) return { ...visibleHistory, sources: history.sources.map((source) => ({ ...source, path: '' })), projects: [], topSessions: [] }
      const projects = ctx.mms.projects.listProjects()
      return nameUsageProjects(history, projects, await projectRepositoryKeys(projects), (ids) => ctx.mms.threadsForSessions(ids), (id) => ctx.mms.threads.getThread(id))
    }
    case 'providers.getUsageFor': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'Usage is read on its own computer')
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      const accountId = p.accountId === undefined ? undefined : asString(p.accountId, 'accountId', 256)
      const preview = p.preview === true
      if (providerId === CLAUDE_USAGE_ID && (accountId !== undefined || preview)) {
        if (accountId !== undefined) {
          const account = await usageStore(ctx.mms).readClaudeAccount(accountId)
          return { ...(account ? { account } : {}) }
        }
        const provider = await usageStore(ctx.mms).readClaudePreview()
        return { ...(provider ? { provider } : {}) }
      }
      const provider = await usageStore(ctx.mms).readProvider(providerId)
      return { ...(provider ? { provider } : {}) }
    }
    // Uses one of a provider's limit-reset credits (Codex), asked for by the usage page on this computer only.
    case 'providers.useLimitReset': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'A limit reset is used on its own computer')
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      const creditId = p.creditId === undefined ? undefined : asString(p.creditId, 'creditId', 256)
      if (!ctx.mms.harness) throw new Error('Providers are not ready yet')
      return ctx.mms.harness.instances.useLimitReset({ kind: 'device' }, providerId, creditId)
    }
    // The management key of the local CLI-to-API proxy a provider's usage is read through (Claude's, or
    // a Codex entry's that runs on one): saved encrypted for that proxy's origin after it accepts the
    // key, and never sent back. Only a window or the CLI on this computer may set or clear it
    // (`providers.*` is never routed either).
    case 'providers.setUsageProxyKey': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'A usage proxy key is set on its own computer')
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      const key = asString(p.key, 'key', 1024)
      if (providerId === CLAUDE_USAGE_ID) {
        const result = await ctx.mms.claudeSubscription.setUsageProxyKey(key)
        if (result.ok) usageStore(ctx.mms).invalidate(providerId)
        return result
      }
      if (!ctx.mms.harness) throw new Error('Providers are not ready yet')
      const result = await ctx.mms.harness.instances.setUsageProxyKey({ kind: 'device' }, providerId, key)
      if (result.ok) usageStore(ctx.mms).invalidate(providerId)
      return result
    }
    case 'providers.clearUsageProxyKey': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', 'A usage proxy key is cleared on its own computer')
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      if (providerId === CLAUDE_USAGE_ID) ctx.mms.claudeSubscription.clearUsageProxyKey()
      else ctx.mms.harness?.instances.clearUsageProxyKey({ kind: 'device' }, providerId)
      usageStore(ctx.mms).invalidate(providerId)
      return { ok: true }
    }
    case 'providers.getSubscriptionUsage': {
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      // A provider removed from this profile is refused (`providerAccess`).
      const text = await ctx.mms.providerAccess.subscriptionUsage(providerId)
      if (text !== undefined) return { usage: text }
      // An agent instance named by its id (`codex`, `codex:work`).
      const agent = (await ctx.mms.harness?.instances.usage({ kind: 'device' }))?.find((entry) => entry.id === providerId)
      return { usage: agent ? usageText(agent.label, agent) : undefined }
    }
    case 'providers.speechConnections': {
      requireSpeechOwner(ctx)
      // The local Settings page follows provider events. Routed reads still refresh the other computer.
      if (isObject(params) && params.view === 'cached') {
        return ctx.mms.providerAuth.speechConnections(ctx.mms.harness?.listedLlmProviders({ kind: 'device' }) ?? [])
      }
      await ctx.mms.providerAuth.init()
      return ctx.mms.providerAuth.speechConnections((await ctx.mms.harness?.llmProviders({ kind: 'device' })) ?? [])
    }
    case 'providers.setSpeechKey': {
      requireSpeechOwner(ctx)
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      await ctx.mms.providerAuth.setSpeechKey(providerId, p.apiKey === null ? null : asString(p.apiKey, 'apiKey', 8192), p.replace === true)
      return { ok: true }
    }
    case 'providers.refreshSpeechModels': {
      requireSpeechOwner(ctx)
      await ctx.mms.providerAuth.refreshSpeechModels(asString(isObject(params) ? params.providerId : undefined, 'providerId', 128))
      return { ok: true }
    }
    case 'providers.synthesizeSpeech': {
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      const modelId = asString(p.modelId, 'modelId', 256)
      const text = asString(p.text, 'text', PROVIDER_TTS_MAX_CHARS)
      const voice = p.voice === undefined ? undefined : asString(p.voice, 'voice', 128)
      const { audio, mimeType } = await ctx.mms.providerAccess.synthesizeSpeech({ providerId, modelId, text, voice })
      return { audioBase64: Buffer.from(audio).toString('base64'), mimeType }
    }
    case 'providers.transcribeAudio': {
      const p = isObject(params) ? params : {}
      const providerId = asString(p.providerId, 'providerId', 128)
      const modelId = asString(p.modelId, 'modelId', 256)
      const mimeType = asString(p.mimeType, 'mimeType', 128)
      if (!mimeType.startsWith('audio/')) throw new Error('mimeType must be an audio type')
      if (typeof p.audioBase64 !== 'string') throw new Error('audioBase64 must be a string')
      const audio = Buffer.from(p.audioBase64, 'base64')
      if (audio.byteLength === 0) throw new Error('The recording is empty')
      if (audio.byteLength > PROVIDER_STT_MAX_BYTES) {
        throw new Error(`The recording is too long to transcribe with ${ctx.mms.providerAuth.getProviderDisplayName(providerId)}. Record a shorter message.`)
      }
      const { text } = await ctx.mms.providerAccess.transcribeAudio({ providerId, modelId, audio, mimeType })
      return { text }
    }
    case 'webTools.getCredentialStatus':
      return {
        credentials: {
          exa: ctx.mms.providerAuth.has('web-tool:exa'),
          parallel: ctx.mms.providerAuth.has('web-tool:parallel')
        }
      }
    case 'webTools.setApiKey': {
      const p = isObject(params) ? params : {}
      const service = asString(p.service, 'service', 32)
      if (service !== 'exa' && service !== 'parallel') throw new Error('Unsupported web tool service')
      const apiKey = asString(p.apiKey, 'apiKey', 8192)
      const save = () => ctx.mms.providerAuth.setApiKey(`web-tool:${service}`, apiKey)
      if (ctx.mms.extensions?.searchMigration) await ctx.mms.extensions.searchMigration.runExclusive(save)
      else await save()
      return { configured: true }
    }
    case 'webTools.clearApiKey': {
      const p = isObject(params) ? params : {}
      const service = asString(p.service, 'service', 32)
      if (service !== 'exa' && service !== 'parallel') throw new Error('Unsupported web tool service')
      const clear = () => ctx.mms.providerAuth.logout(`web-tool:${service}`)
      if (ctx.mms.extensions?.searchMigration) await ctx.mms.extensions.searchMigration.runExclusive(clear)
      else await clear()
      return { configured: false }
    }
    case 'providers.snapshots': {
      const p = isObject(params) ? params : {}
      const scope = asProviderScope(p.scope)
      const instances = harnessGateway(ctx).instances
      if (p.refreshStaleModels === true && scope.kind === 'device' && ctx.connection?.clientType === 'gui')
        instances.refreshStaleModelsOnDesktopOpen()
      const snapshots = await instances.snapshots(scope)
      const instancesError = ctx.mms.providerInstances?.storeError()
      // Present while the profile's stored instance map cannot be read (nothing is overwritten).
      return { scope, snapshots, ...(instancesError ? { instancesError } : {}) }
    }
    // Answered by the computer a window's page shows (`ProviderEventRelay` there): this computer's own page has events.
    case 'providers.events':
      throw new DomainRpcError('invalid_params', 'providers.events names another computer.')
    case 'providers.catalog.addOptions':
      return { options: harnessGateway(ctx).catalog.addOptions() }
    // Local model servers on this computer (Add provider → Local models). Detection runs only on this call.
    case 'providers.local.detect':
      await ctx.mms.providerAuth.init()
      return { rows: await ctx.mms.providerAuth.local.detect() }
    case 'providers.local.connect': {
      const p = isObject(params) ? params : {}
      await ctx.mms.providerAuth.init()
      const apiKey = asOptionalString(p.apiKey, 8192)?.trim()
      const result = await ctx.mms.providerAuth.local.connect({
        address: asString(p.address, 'address', 2048),
        ...(apiKey ? { apiKey } : {}),
        ...(p.allowCleartext === true ? { allowCleartext: true } : {}),
        ...(p.hosted === true ? { hosted: true } : {})
      })
      if (result.ok) {
        await harnessGateway(ctx).instances.addInstance({ driver: 'pi', config: { provider: result.providerId } })
        ctx.mms.providerAuth.localChanged()
      }
      return result
    }
    case 'providers.local.setModel': {
      const p = isObject(params) ? params : {}
      const window = p.window === null ? null : typeof p.window === 'number' && Number.isSafeInteger(p.window) && p.window > 0 ? p.window : undefined
      if (window === undefined) throw new DomainRpcError('invalid_params', 'window must be a positive integer or null')
      const ok = ctx.mms.providerAuth.local.setWindow(asString(p.providerId, 'providerId', 128), asString(p.modelId, 'modelId', 512), window)
      if (ok) ctx.mms.providerAuth.localChanged()
      return { ok }
    }
    case 'providers.local.checkTools': {
      const p = isObject(params) ? params : {}
      const result = await ctx.mms.providerAuth.local.checkTools(asString(p.providerId, 'providerId', 128), asString(p.modelId, 'modelId', 512))
      if (result.ok) ctx.mms.providerAuth.localChanged()
      return result
    }
    case 'providers.instances.add': {
      // A fixed-id entry that exists already comes back unchanged (`existed`), so adding is idempotent.
      const { snapshot, existed } = await harnessGateway(ctx).instances.addInstance(asAddInstanceInput(params))
      return { snapshot, ...(existed ? { existed: true } : {}) }
    }
    case 'providers.instances.addPreview': {
      const { driver, config } = asAddInstanceInput(params)
      return harnessGateway(ctx).instances.addPreview({ driver, ...(config ? { config } : {}) })
    }
    case 'providers.instances.computerSignIns':
      return { state: await harnessGateway(ctx).instances.computerSignIns(asAddInstanceInput(params).driver) }
    case 'providers.instances.setSecret': {
      const p = isObject(params) ? params : {}
      const instanceId = asInstanceId(p.instanceId)
      return { snapshot: await harnessGateway(ctx).instances.setSecret(instanceId, asString(p.value, 'value', 8192)) }
    }
    case 'providers.instances.remove': {
      const p = isObject(params) ? params : {}
      await harnessGateway(ctx).instances.remove(asInstanceId(p.instanceId))
      return { ok: true }
    }
    case 'providers.instances.configure': {
      const p = isObject(params) ? params : {}
      const instanceId = asInstanceId(p.instanceId)
      return { snapshot: await harnessGateway(ctx).instances.configure(instanceId, asInstanceConfigPatch(p.patch)) }
    }
    case 'providers.instances.setEnabled': {
      const p = isObject(params) ? params : {}
      const instanceId = asInstanceId(p.instanceId)
      // On or off for the whole computer; per-project switches are gone (an older window's device scope is accepted).
      if (p.scope !== undefined && asProviderScope(p.scope).kind !== 'device')
        throw new DomainRpcError('invalid_params', 'A provider is turned on or off for the whole computer, not for one project.')
      return { snapshot: await harnessGateway(ctx).instances.setEnabled(instanceId, asBoolean(p.enabled, 'enabled')) }
    }
    // Install, update and sign-in return an operation id at once; progress, prompts and the
    // outcome arrive as `providers.operation` events, so no request waits on them.
    case 'providers.instances.install': {
      const p = isObject(params) ? params : {}
      return { operation: await harnessGateway(ctx).instances.install(asInstanceId(p.instanceId)) }
    }
    case 'providers.instances.removeInstall': {
      const p = isObject(params) ? params : {}
      const force = p.force === undefined ? false : asBoolean(p.force, 'force')
      return { result: await harnessGateway(ctx).instances.removeInstall(asInstanceId(p.instanceId), { force }) }
    }
    case 'providers.registry.search': {
      const p = isObject(params) ? params : {}
      return { agents: await harnessGateway(ctx).registry.search(asOptionalString(p.query, 120)?.trim() ?? '') }
    }
    case 'providers.instances.cancelInstall': {
      const p = isObject(params) ? params : {}
      const operationId = asString(p.operationId, 'operationId', 256)
      const instances = harnessGateway(ctx).instances
      // A sign-in started from another computer is cancelled only by a routed call (`respondSignIn` below).
      return { cancelled: ctx.connection?.clientType === 'bridge' ? await instances.cancelInstall(operationId, { remote: true }) : await instances.cancelInstall(operationId) }
    }
    case 'providers.instances.update': {
      const p = isObject(params) ? params : {}
      // `version`: go back to that earlier version (the snapshot's `rollback`) instead of updating.
      const version = asOptionalString(p.version, 64)
      const instances = harnessGateway(ctx).instances
      const instanceId = asInstanceId(p.instanceId)
      return { operation: await (version === undefined ? instances.update(instanceId) : instances.update(instanceId, version)) }
    }
    case 'providers.instances.signIn': {
      const p = isObject(params) ? params : {}
      const instanceId = asInstanceId(p.instanceId)
      const method = asOptionalString(p.method, 64)
      // Another of the user's computers (a routed call, `OwnerRoutes`): the person and their browser are there. With
      // `mousse-cli` they may be too (over SSH). Read from the connection, never from the call.
      const instances = harnessGateway(ctx).instances
      const { clientType, lifetime } = ctx.connection ?? {}
      const operation = await (clientType === 'bridge' ? instances.signIn(instanceId, method, { remote: true })
        : clientType === 'cli' && lifetime ? instances.signIn(instanceId, method, { terminal: lifetime })
        : instances.signIn(instanceId, method))
      return { operation }
    }
    case 'providers.instances.respondSignIn': {
      const p = isObject(params) ? params : {}
      const operationId = asString(p.operationId, 'operationId', 256)
      const instances = harnessGateway(ctx).instances
      const response = asSignInResponse(p.response)
      // Answered only from where the sign-in was started: another computer's (routed) or this one's.
      return { ok: ctx.connection?.clientType === 'bridge' ? await instances.respondSignIn(operationId, response, { remote: true }) : await instances.respondSignIn(operationId, response) }
    }
    case 'providers.instances.signOut': {
      const p = isObject(params) ? params : {}
      return { snapshot: await harnessGateway(ctx).instances.signOut(asInstanceId(p.instanceId)) }
    }
    case 'providers.instances.recheck': {
      const p = isObject(params) ? params : {}
      return { snapshot: await harnessGateway(ctx).instances.recheck(asInstanceId(p.instanceId)) }
    }
    // A provider's own settings file (Claude Code's settings.json): read and written for a window or
    // the CLI on this computer only (`providers.*` is never routed either). Secret values never
    // leave the daemon, and a value is never logged or put in an error.
    case 'providers.instances.vendorSettings': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', "A provider's settings file is read on its own computer")
      const p = isObject(params) ? params : {}
      return { settings: harnessGateway(ctx).instances.vendorSettings(asInstanceId(p.instanceId)) ?? null }
    }
    case 'providers.instances.setVendorSetting': {
      if (!connectionIsLocal(ctx.connection)) throw new DomainRpcError('forbidden', "A provider's settings file is changed on its own computer")
      const p = isObject(params) ? params : {}
      const value = p.value === null ? null : typeof p.value === 'string' && p.value.length <= 8192 ? p.value : undefined
      if (value === undefined) throw new DomainRpcError('invalid_params', 'value must be a string or null')
      return {
        settings: await harnessGateway(ctx).instances.setVendorSetting({
          instanceId: asInstanceId(p.instanceId),
          key: asString(p.key, 'key', 128),
          value,
          // The revision the edit was made on: a file changed on disk since is refused.
          expectedRevision: asString(p.expectedRevision, 'expectedRevision', 64)
        })
      }
    }
    // A Codex entry's model provider (docs/plans/codex-own-provider.md): a window here, or another of the user's computers through its routed row (which
    // this computer admitted with its own checks for that device). The other computer reads a summary without the key.
    case 'providers.instances.modelRoute': {
      const routed = routedProviderCaller(ctx, "A provider's model provider is read on its own computer")
      const p = isObject(params) ? params : {}
      const route = harnessGateway(ctx).instances.modelRoute(asInstanceId(p.instanceId))
      return { route: route ? (routed ? routeSummary(route) : route) : null }
    }
    case 'providers.instances.setModelRoute': {
      const routed = routedProviderCaller(ctx, "A provider's model provider is chosen on its own computer")
      const p = isObject(params) ? params : {}
      const raw = p.route
      if (raw !== null && !isObject(raw)) throw new DomainRpcError('invalid_params', 'route must be an object or null')
      const route = raw === null ? null : { table: asString(raw.table, 'route.table', 256), baseUrl: asString(raw.baseUrl, 'route.baseUrl', 2048) }
      const view = await harnessGateway(ctx).instances.setModelRoute({ instanceId: asInstanceId(p.instanceId), route })
      return { route: routed ? routeSummary(view) : view }
    }
    case 'providers.instances.refreshModels': {
      const p = isObject(params) ? params : {}
      return { snapshot: await harnessGateway(ctx).instances.refreshModels(asInstanceId(p.instanceId)) }
    }
    case 'providers.instances.refreshAllModels':
      return { results: await harnessGateway(ctx).instances.refreshAllModels() }
    case 'providers.instances.setModelPrefs': {
      const p = isObject(params) ? params : {}
      const instanceId = asInstanceId(p.instanceId)
      return { snapshot: await harnessGateway(ctx).instances.setModelPrefs(instanceId, asModelPrefsPatch(p.patch)) }
    }
    case 'providers.instances.move': {
      const p = isObject(params) ? params : {}
      return { result: await harnessGateway(ctx).instances.move(asInstanceId(p.instanceId), asInstanceId(p.toInstanceId, 'toInstanceId'), { copyKey: p.copyKey === true }) }
    }
    case 'workspace.getStatus': {
      const p = isObject(params) ? params : {}
      const lookup = threadLookupContext(ctx, p)
      const manager = new ThreadWorkspaceManager(lookup.threadDirectory)
      const stored = manager.load()
      // Before the live writer makes the checkout, the absent folder is part of provisioning.
      const provisioning = stored?.lifecycle === 'provisioning' && isExecutionLeaseHeld(lookup.threadDirectory)
      // A turn still recording its end-of-turn checkpoint under its live lease is not waiting on recovery.
      const inFlight = liveCheckpointTest(lookup.threadDirectory)
      const metadata = stored && lookup.projectPath && !provisioning ? await manager.verify(stored, { inFlight }) : stored
      // Never restores: the hover card and the active-project lookup call this for passive reads.
      const gone = stored && !provisioning && !await access(stored.worktreePath).then(() => true, () => false)
      // Saved and removed by storage cleanup: the worktree list says when.
      const saved = gone ? await ctx.mms.worktreeList.atPath(stored.worktreePath) : undefined
      const marker = saved?.state.kind === 'saved' || saved?.state.kind === 'sweeping'
        ? { retiredAt: saved.state.at, rule: 'worktree-unused' as const }
        : undefined
      // What the thread waits on, for the banner and the CLI; absent while nothing does. A thread recording into a hidden
      // store (no Git of its own) is read through `loadOrSnapshotAsync`, so it shows the banner too.
      const recovery = provisioning ? undefined : await threadRecovery(lookup.threadDirectory, lookup.projectPath, { inFlight })
      const execution = lookup.projectPath
        ? await manager.executionContext(lookup.projectPath, metadata)
        : manager.unboundExecutionContext(lookup.threadId)
      return {
        metadata,
        ...(recovery ? { recovery } : {}),
        execution: !stored && lookup.projectPath && threadPlacement(lookup.thread) === 'project-folder'
          ? { ...execution, placement: 'project-folder' }
          : execution,
        journalGeneration: lookup.currentGeneration,
        ...(marker ? { retiredByCleanup: { at: marker.retiredAt, rule: marker.rule } } : {})
      }
    }
    case 'editor.folder': {
      // Which folder an editor opens for a thread. The thread id is all a caller gives; the folder is this computer's own.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const lookup = threadLookupContext(ctx, p)
      if (!lookup.projectPath) throw new DomainRpcError('thread_has_no_folder', 'This thread has no folder on this computer.', { threadId: lookup.threadId })
      return await resolveEditorFolder({ threadId: lookup.threadId, threadDirectory: lookup.threadDirectory, projectPath: lookup.projectPath })
    }
    case 'workspace.restore': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      const branchId = asOptionalString(p.conversationBranchId, 256) ?? new ThreadWorkspaceManager(operation.threadDirectory).load()?.conversationBranchId ?? 'main'
      const manager = new ThreadWorkspaceManager(operation.threadDirectory)
      const current = manager.load()
      // Nothing to restore for a thread in its project's folder, and no worktree is made for it here either.
      if (!current && threadPlacement(ctx.mms.threads.getThread(operation.threadId)) === 'project-folder') {
        throw new DomainRpcError('thread_in_project_folder', PROJECT_FOLDER_REASON)
      }
      const metadata = current
        ? await manager.restore(operation.projectPath)
        : await manager.provision(operation.threadId, branchId, operation.projectPath, undefined, undefined, undefined, { nameFrom: branchNameSource(ctx, operation.threadId) })
      ctx.emitEvent?.('workspace.updated', { threadId: operation.threadId, metadata }, operation.threadId)
      return { metadata }
    }
    case 'workspace.discardPendingChanges': {
      // The Discard button of a `workspace_conflict` error in a thread worktree. Only ever run on a person's click
      // after a confirmation; it keeps a copy of what it drops under refs/mousse/preserved/, owned by the thread.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'confirmed'])
      if (p.confirmed !== true) throw new DomainRpcError('confirmation_required', 'Discarding changes needs the user’s confirmation.')
      const operation = threadOperationContext(ctx, p)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = new ThreadWorkspaceManager(operation.threadDirectory).load()
      // The project folder's uncommitted changes are the person's own; this button only ever cleans a thread's worktree.
      if (isProjectFolderWorkspace(workspace)) throw new DomainRpcError('thread_in_project_folder', 'This chat works in the project folder, whose uncommitted changes are yours; Mousse does not discard them.')
      if (!workspace || workspace.prepared || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      await refuseWhileAgentWorks(workspace.worktreePath)
      if (ctx.mms.orchestrator.isConversationHistoryBusy(operation.threadId)) throw new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.')
      // Everything uncommitted goes, the results of the thread's turns included. The files as they are now are recorded
      // as a snapshot first (the turns' receipts keep theirs), and a copy stays for the thread's Undo window.
      return await withGitMutationLocks(operation.threadDirectory, workspace.worktreePath, { change: 'discard-pending-changes' }, async () => {
        // The files as they are are snapshotted first; when that fails, nothing is discarded. The copy of what is dropped is
        // made inside `discardPendingChanges`, before any reset.
        const start = await new ThreadActionService(operation.threadDirectory).snapshotStartHeld({ threadId: workspace.threadId, workspacePath: workspace.worktreePath })
          .catch((error: unknown) => ({ startSha: '', uncaptured: (error as Error).message.split(/\r?\n/)[0] }))
        if (start.uncaptured) throw new DomainRpcError('discard_unsafe', `Nothing was discarded: the files could not be recorded first (${start.uncaptured}).`)
        const kept = await discardPendingChangesAsync(workspace.worktreePath, (top, scope) => keepCopy({ owner: operation.threadDirectory, top, operationType: 'git-discard', action: 'Discard', ...scope }))
          .catch((error: unknown) => {
            if (error instanceof IndexLockedError) throw new DomainRpcError('git_index_locked', error.message, { path: error.lock })
            throw error instanceof KeepCopyRefusedError ? new DomainRpcError(error.code, error.message, { paths: error.paths }) : error
          })
        const left = leftAsItIsText(kept.left)
        return { backupRef: kept.ref, snapshotSha: start.startSha, notice: keptCopyNotice(kept), ...(left ? { left } : {}) }
      })
    }
    case 'actions.list': {
      const p = isObject(params) ? params : {}
      const operation = threadLookupContext(ctx, p)
      // The GUI asks for the history of a selected thread; opening one brings its worktree back.
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      new ConversationActionService(operation.threadDirectory).recoverHistoryIfIdle(
        () => ctx.mms.orchestrator.isConversationHistoryBusy(operation.threadId),
        (action, kind) => {
          ctx.mms.orchestrator.validateConversationActionRestore(operation.threadId, action, kind)
          if (kind === 'redo') ctx.mms.orchestrator.restoreConversationActionEnd(operation.threadId, action.presentationMessageStart, action.presentationMessageEnd, action.conversationBoundary)
          else ctx.mms.orchestrator.restoreConversationBoundary(operation.threadId, action.presentationMessageStart, action.conversationStartBoundary!)
        }
      )
      operation.currentGeneration = new ThreadActionService(operation.threadDirectory).currentRevision()
      const retention = new UndoRetentionService(operation.threadDirectory)
      const actions = retention.eligibilityMany(new ThreadActionService(operation.threadDirectory).list())
      const activeBranchId = new ThreadWorkspaceManager(operation.threadDirectory).load()?.conversationBranchId ?? 'main'
      const latest = actions.filter((action) => action.conversationBranchId === activeBranchId).at(-1)
      const messages = ctx.mms.orchestrator.getMessagesForPersistence(operation.threadId)
      const prompt = messages.filter(isTurnPrompt).at(-1)
      const busy = ctx.mms.orchestrator.isConversationHistoryBusy(operation.threadId)
      const retained = latest?.retention?.state === 'available' || latest?.retention?.state === 'pinned'
      let contextMatches = true
      if (latest?.scope === 'conversation') {
        try { ctx.mms.orchestrator.validateConversationActionRestore(operation.threadId, latest, latest.state === 'undone' ? 'redo' : 'undo') } catch { contextMatches = false }
      }
      const workspaceReady = latest?.scope === 'conversation' || (await new ThreadWorkspaceManager(operation.threadDirectory).loadOrSnapshotAsync())?.lifecycle === 'ready'
      const eligible = !busy && contextMatches && workspaceReady && latest?.conversationStartBoundary !== undefined && latest?.reversible && retained
      const matches = latest && prompt && messages.indexOf(prompt) >= latest.presentationMessageStart && messages.indexOf(prompt) < latest.presentationMessageEnd && prompt.turnId === latest.turnId
      const undoTarget = eligible && matches && latest.state === 'completed'
        ? { actionId: latest.id, turnId: latest.turnId, messageId: prompt.id, journalGeneration: operation.currentGeneration } : undefined
      const receipts = new ChangeReceiptService(operation.threadDirectory).list()
      // Workspace Undo appends a completed compensation; its original becomes undone.
      // Only an Undo receipt offers Redo, not another completed forward/Redo action.
      const undoneOriginal = latest && actions.find(action => action.conversationBranchId === activeBranchId
        && action.compensationActionId === latest.id && action.state === 'undone')
      const workspaceRedo = latest?.scope !== 'conversation' && latest?.state === 'completed'
        && receipts.some(receipt => receipt.id === latest.receiptId && receipt.kind === 'undo')
        && undoneOriginal?.reversible && undoneOriginal.conversationStartBoundary !== undefined
        && (undoneOriginal.retention?.state === 'available' || undoneOriginal.retention?.state === 'pinned')
      const redoTarget = eligible && ((latest.scope === 'conversation' && latest.state === 'undone') || workspaceRedo)
        ? { actionId: latest.id, turnId: latest.turnId, journalGeneration: operation.currentGeneration } : undefined
      // A folder Mousse cannot snapshot (too large) says so where Undo would have been offered.
      const filesOff = snapshotsOffReason(operation.threadDirectory)
      const promptVersions = promptVersionsOf(new ConversationBranchService(operation.threadDirectory).list(), actions, activeBranchId)
      // An edit (`actions.fork` with `at: 'start'`) needs the thread's own worktree, read as it reads it. A thread whose
      // folder has no Git of its own, or that has no project, records into a hidden snapshot store instead and has none.
      const editsUnavailable = new ThreadWorkspaceManager(operation.threadDirectory).load()?.lifecycle !== 'ready' ? true as const : undefined
      const history = { actions, retentionPolicy: retention.policy(), receipts, activeBranchId, journalGeneration: operation.currentGeneration, undoTarget, redoTarget, promptVersions,
        ...(editsUnavailable ? { editsUnavailable } : {}),
        undoUnavailableReason: undoTarget ? undefined : busy ? 'Wait for active or queued work to finish.' : filesOff && latest?.scope === 'conversation' ? filesOff : latest?.retention?.state === 'expired' || latest?.retention?.state === 'blocked' ? latest.retention.reason : 'This prompt has no eligible recorded Undo boundary. Tool effects or older unrecorded turns cannot be undone safely.' }
      // A window's prompts need only their targets and which prompts can be edited, not every action and receipt.
      return p.view === PROMPT_HISTORY_VIEW ? promptHistoryOf(history) : history
    }
    case 'actions.sweepRetention':
    case 'actions.configureRetention':
    case 'actions.pin': {
      const p = isObject(params) ? params : {}
      const operation = threadLookupContext(ctx, p)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = await new ThreadWorkspaceManager(operation.threadDirectory).loadOrSnapshotAsync()
      if (!workspace || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      const retention = new UndoRetentionService(operation.threadDirectory)
      if (method === 'actions.sweepRetention') {
        const logical = await retention.sweep(workspace.worktreePath)
        const physical = logical.suspended ? undefined
          : workspace.snapshotOnly ? await releaseSnapshotRefs(operation.threadDirectory)
            : await new ReceiptRefReleaseService(ctx.mms.threads.lifecycleStore, operation.threadId).release(workspace.worktreePath)
        // What Undo may still restore changed: windows read the prompts' history again (`actions.updated`).
        if (logical.expired.length) ctx.emitEvent?.('actions.updated', { threadId: operation.threadId }, operation.threadId)
        return { ...logical, physical }
      }
      // CLI/model callers cannot self-assert a human identity in request parameters.
      const human = isPerson(ctx.connection)
      if (method === 'actions.pin') await retention.pin(workspace.worktreePath, asString(p.actionId, 'actionId', 256), asBoolean(p.pinned, 'pinned'), human, asOptionalString(p.reason, 512))
      else {
        const policy = isObject(p.policy) ? p.policy : {}
        const windowMs = asOptionalBoundedInt(policy.windowMs, 'windowMs', { min: 1, max: 3650 * 86400000 })
        const migrationGraceMs = asOptionalBoundedInt(policy.migrationGraceMs, 'migrationGraceMs', { min: 1, max: 3650 * 86400000 })
        await retention.configure(workspace.worktreePath, { ...(windowMs !== undefined ? { windowMs } : {}), ...(migrationGraceMs !== undefined ? { migrationGraceMs } : {}) }, human, asOptionalBoolean(p.acknowledgeClock, 'acknowledgeClock') ?? false)
      }
      ctx.emitEvent?.('actions.updated', { threadId: operation.threadId }, operation.threadId)
      return { ok: true }
    }
    case 'actions.getAffectedFiles': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      const actionId = asString(p.actionId, 'actionId', 256)
      const action = new ThreadActionService(operation.threadDirectory).get(actionId)
      if (!action) throw new DomainRpcError('action_not_found', `Action not found: ${actionId}`)
      return { files: action.changedPaths, externalEffects: action.externalEffects }
    }
    case 'review.files': {
      const p = isObject(params) ? params : {}
      const target = await reviewTarget(ctx, p)
      const result: ReviewFilesResult = { root: target.root, scope: target.scope, range: target.range, files: [], truncated: false, mergeCommits: 0 }
      if (target.unavailable) return { ...result, unavailable: target.unavailable }
      return { ...result, ...await readReview(target, () => listChangedFiles(target.root, target.range)) }
    }
    case 'review.file': {
      const p = isObject(params) ? params : {}
      const target = await reviewTarget(ctx, p)
      if (target.unavailable) throw new DomainRpcError('review_unavailable', target.unavailable)
      // The review shows a link at the path as the link text and never reads what it points to.
      const path = requiredContainedPath(ctx, target.root, p.path, 'inspect')
      const oldPath = p.oldPath === undefined ? undefined : requiredContainedPath(ctx, target.root, p.oldPath, 'inspect')
      return await readReview(target, () => readFileVersions(target.root, target.range, path, oldPath))
    }
    case 'review.turnFile': {
      // A file the thread's agent wrote, wherever it is on this computer: the changed-files summary under a turn opens
      // it as a diff against its own repository, or as a file. Read-only, and only for a path the thread's own Edit and
      // Write calls name. A window of this computer asks for any such file; another of the user's computers (a routed
      // call, as a person there) never for one on a network share, in Git's own folder, in a folder of sign-ins and keys,
      // or in Mousse's data folders outside the thread's own folder (`routedTurnFileCheck`), and a plain file's content
      // only while it is still the file that check approved. The CLI and agents' shells are refused.
      const p = isObject(params) ? params : {}
      const routed = ctx.connection?.clientType === 'bridge' && ctx.connection.bridgeCaller !== undefined
      if (!routed && (!isLocalWindow(ctx) || ctx.connection?.bridgeCaller))
        throw new DomainRpcError('forbidden', 'Only a Mousse window opens the files a thread wrote')
      const lookup = threadLookupContext(ctx, p)
      const requested = asString(p.path, 'path', 4096)
      if (requested.includes('\0')) throw new DomainRpcError('invalid_params', 'That is not a file path.')
      // How much comes back: without `read` a diff's two sides; `exists` only whether it is there; `file` also a plain file's content.
      if (p.read !== undefined && !TURN_FILE_READS.includes(p.read as TurnFileRead)) throw new DomainRpcError('invalid_params', 'read must be exists or file')
      const read = p.read as TurnFileRead | undefined
      let folder: string | null = null
      try {
        folder = projectRootContext(ctx, { threadId: lookup.threadId })
      } catch {
        // A thread without a folder of its own: only an absolute path can name its file.
      }
      const path = turnFilePath(requested, folder)
      if (!path) throw new DomainRpcError('invalid_params', 'Enter the full path of the file.')
      const written = writtenFilePaths(ctx.mms.orchestrator.getMessagesForPersistence(lookup.threadId))
      if (!threadWroteFile(written, path, folder))
        throw new DomainRpcError('forbidden', 'Only a file this thread’s agent wrote opens here')
      let approved: string | undefined
      if (routed) {
        const checked = await routedTurnFileCheck(path, { folder, dataFolders: [ctx.mms.getHomeDir(), ctx.mms.getProfileHomeDir()] })
        if ('refusal' in checked) throw new DomainRpcError('forbidden', checked.refusal)
        approved = checked.approved
      }
      return await locateTurnFile(path, read, approved)
    }
    case 'actions.undoLatest': {
      const p = isObject(params) ? params : {}
      const operation = threadLookupContext(ctx, p)
      // A workspace Undo needs the checkout; a conversation-only Undo does not.
      if (operation.projectPath && new ThreadActionService(operation.threadDirectory).latest(new ThreadWorkspaceManager(operation.threadDirectory).load()?.conversationBranchId ?? 'main')?.scope !== 'conversation') await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = await new ThreadWorkspaceManager(operation.threadDirectory).loadOrSnapshotAsync()
      const branchId = workspace?.conversationBranchId ?? 'main'
      const expectedTurnId = asOptionalString(p.expectedTurnId, 256)
      const validate = (target: import('../../shared/threadActions').ThreadAction): void => {
        if (ctx.mms.orchestrator.isConversationHistoryBusy(operation.threadId)) throw new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.')
        // Generic workspace Undo also serves editor and workflow receipts with no prompt.
        // Prompt-targeted requests and conversation-only receipts require exact provenance.
        if (target.scope !== 'conversation' && expectedTurnId === undefined) return
        if (!target.conversationStartBoundary) throw new DomainRpcError('undo_boundary_unavailable', 'This turn has no exact recorded conversation Undo boundary.')
        if (target.scope === 'conversation') ctx.mms.orchestrator.validateConversationActionRestore(operation.threadId, target, 'undo')
        const messages = ctx.mms.orchestrator.getMessagesForPersistence(operation.threadId)
        const prompt = messages.filter(isTurnPrompt).at(-1)
        if (!prompt || prompt.turnId !== target.turnId || messages.indexOf(prompt) < target.presentationMessageStart || messages.indexOf(prompt) >= target.presentationMessageEnd) throw new DomainRpcError('undo_boundary_unavailable', 'The latest prompt has no eligible Undo boundary.')
      }
      const restore = (target: import('../../shared/threadActions').ThreadAction, kind: 'undo' | 'redo'): void => {
        if (target.scope === 'conversation') ctx.mms.orchestrator.validateConversationActionRestore(operation.threadId, target, kind)
        if (!target.conversationStartBoundary) return
        if (kind === 'redo') ctx.mms.orchestrator.restoreConversationActionEnd(operation.threadId, target.presentationMessageStart, target.presentationMessageEnd, target.conversationBoundary)
        else ctx.mms.orchestrator.restoreConversationBoundary(operation.threadId, target.presentationMessageStart, target.conversationStartBoundary)
      }
      const latest = new ThreadActionService(operation.threadDirectory).latest(branchId)
      const reviewedDiffSha = asReviewedDiffSha(p)
      // SPEC §13.2: a provider that rolls its own session back would undo natively; none does yet.
      const caps = ctx.mms.orchestrator.capabilitiesForThread(operation.threadId)
      const outcome = { undoStrategy: caps && canUndoNatively(caps) ? 'native_rollback' as const : 'checkpoint' as const }
      if (latest?.scope !== 'conversation' && workspace?.lifecycle !== 'ready') throw new DomainRpcError('undo_boundary_unavailable', 'This prompt has no eligible recorded Undo boundary.')
      // Such a turn changed no files, so what was confirmed was another turn's.
      if (latest?.scope === 'conversation' && reviewedDiffSha !== undefined) throw new DomainRpcError('undo_target_changed', 'The latest turn is not the one you were asked about. Nothing was changed. Ask for Undo again.')
      const ran = latest?.scope === 'conversation'
        ? await localActionRun(ctx, operation.threadId, 'undo', async () =>
          new ConversationActionService(operation.threadDirectory).apply(branchId, 'undo', operation.currentGeneration, expectedTurnId, validate, restore), { outcome })
        : await reviewedRestore(ctx, { threadId: operation.threadId, workspace: workspace!, source: 'undo', reviewedDiffSha, outcome }, (reviewed) =>
          new UndoService(operation.threadDirectory).undoLatest(branchId, workspace!.worktreePath, undefined, operation.currentGeneration, restore, 'undo', expectedTurnId, validate, reviewed))
      if (isRestoreReview(ran)) return ran
      const { runId, result: action } = ran
      ctx.emitEvent?.('actions.updated', { threadId: operation.threadId, action }, operation.threadId)
      return { action, runId }
    }
    case 'actions.revertCode': {
      const p = isObject(params) ? params : {}
      const operation = threadLookupContext(ctx, p)
      const actionId = asString(p.actionId, 'actionId', 256)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = await new ThreadWorkspaceManager(operation.threadDirectory).loadOrSnapshotAsync()
      if (!workspace || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      const ran = await reviewedRestore(ctx, { threadId: operation.threadId, workspace, source: 'revert', reviewedDiffSha: asReviewedDiffSha(p) }, (reviewed) =>
        new CodeRevertService(operation.threadDirectory).revertCode(actionId, workspace.worktreePath, operation.currentGeneration, reviewed))
      if (isRestoreReview(ran)) return ran
      const { runId, result: action } = ran
      return { action, runId }
    }
    case 'actions.redo': {
      const p = isObject(params) ? params : {}
      const operation = threadLookupContext(ctx, p)
      const branchId = asOptionalString(p.conversationBranchId, 256) ?? new ThreadWorkspaceManager(operation.threadDirectory).load()?.conversationBranchId ?? 'main'
      const workspace = await new ThreadWorkspaceManager(operation.threadDirectory).loadOrSnapshotAsync()
      if (new ThreadActionService(operation.threadDirectory).latest(branchId)?.scope === 'conversation') {
        if (branchId !== (workspace?.conversationBranchId ?? 'main')) throw new DomainRpcError('branch_not_active', 'Conversation history requires the active branch.')
        const action = new ConversationActionService(operation.threadDirectory).apply(branchId, 'redo', operation.currentGeneration, undefined, (target) => {
          ctx.mms.orchestrator.validateConversationActionRestore(operation.threadId, target, 'redo')
          if (ctx.mms.orchestrator.isConversationHistoryBusy(operation.threadId)) throw new DomainRpcError('thread_busy', 'Wait for active or queued work to finish.')
        }, (target, kind) => {
          ctx.mms.orchestrator.validateConversationActionRestore(operation.threadId, target, kind)
          if (kind === 'redo') ctx.mms.orchestrator.restoreConversationActionEnd(operation.threadId, target.presentationMessageStart, target.presentationMessageEnd, target.conversationBoundary)
          else ctx.mms.orchestrator.restoreConversationBoundary(operation.threadId, target.presentationMessageStart, target.conversationStartBoundary!)
        })
        ctx.emitEvent?.('actions.updated', { threadId: operation.threadId, action }, operation.threadId)
        return { action }
      }
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath ?? undefined)
      if (!workspace || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      const action = await new UndoService(operation.threadDirectory).undoLatest(branchId, workspace.worktreePath, undefined, operation.currentGeneration, (original) => {
        if (original.conversationStartBoundary) ctx.mms.orchestrator.restoreConversationActionEnd(operation.threadId, original.presentationMessageStart, original.presentationMessageEnd, original.conversationBoundary)
      }, 'redo')
      return { action }
    }
    case 'actions.fork': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      const sourceBranchId = asOptionalString(p.conversationBranchId, 256) ?? new ThreadWorkspaceManager(operation.threadDirectory).load()?.conversationBranchId ?? 'main'
      const actionId = asString(p.actionId, 'actionId', 256)
      const name = asOptionalString(p.name, 256) ?? 'Alternate'
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = new ThreadWorkspaceManager(operation.threadDirectory).load()
      if (!workspace || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      const action = new ThreadActionService(operation.threadDirectory).get(actionId)
      if (!action) throw new DomainRpcError('action_not_found', `Action not found: ${actionId}`)
      if (p.codeMode !== undefined && p.codeMode !== 'current' && p.codeMode !== 'historical') throw new DomainRpcError('invalid_params', 'Invalid fork code mode')
      // `start`: the branch begins before the action's turn, as an edited version of its prompt; `end` (default): after it.
      if (p.at !== undefined && p.at !== 'start' && p.at !== 'end') throw new DomainRpcError('invalid_params', "at must be 'start' or 'end'")
      const at = p.at === 'start' ? 'start' as const : 'end' as const
      const activate = asOptionalBoolean(p.activate, 'activate') === true
      if (activate && at !== 'start') throw new DomainRpcError('invalid_params', "activate applies to at: 'start' (an edited prompt)")
      const service = new ConversationBranchService(operation.threadDirectory)
      const assertIdle = () => assertHistoryIdle(ctx, operation.threadId)
      // Refused at once while a turn runs (the locks would wait for it), and again under the locks.
      assertIdle()
      const savedFor = (branch: import('../../shared/threadActions').ConversationBranch) => saveConversationState(ctx, operation.threadId, operation.threadDirectory, branch.id, at === 'start'
        ? { presentationEnd: action.presentationMessageStart, boundary: branch.contextBoundary }
        : { presentationEnd: action.presentationMessageEnd, boundary: action.conversationBoundary })
      if (activate) {
        await recoverBranchSwitch(ctx, operation.threadId, operation.threadDirectory, workspace.worktreePath)
        operation.currentGeneration = new ThreadActionService(operation.threadDirectory).currentRevision()
        // An edited prompt: the branch is made and switched to in one step under the thread's locks, conversation only.
        const { branch, notice } = await service.edit(workspace.worktreePath, sourceBranchId, actionId, name, {
          expectedJournalRevision: operation.currentGeneration,
          assertIdle,
          saveContext: (leaving) => {
            // Before the first step: if the queue can't be saved, nothing has changed.
            ctx.mms.orchestrator.holdForChangedConversation(operation.threadId)
            saveConversationState(ctx, operation.threadId, operation.threadDirectory, leaving)
          },
          created: savedFor,
          restoreContext: (selected) => {
            const state = loadConversationState(operation.threadDirectory, selected.id)
            ctx.mms.orchestrator.replaceConversationState(operation.threadId, state.messages)
          }
        })
        return { branch, activated: true, ...(notice ? { notice } : {}) }
      }
      saveConversationState(ctx, operation.threadId, operation.threadDirectory, sourceBranchId)
      const branch = await service.fork(workspace.worktreePath, sourceBranchId, actionId, name, operation.currentGeneration, p.codeMode === 'current' ? 'current' : 'historical', at, assertIdle)
      savedFor(branch)
      return { branch }
    }
    case 'actions.activateBranch': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      const branchId = asString(p.conversationBranchId, 'conversationBranchId', 256)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const loaded = new ThreadWorkspaceManager(operation.threadDirectory).load()
      if (!loaded || loaded.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      // Refused at once while a turn runs (the locks would wait for it), and again under the locks below. A switch
      // that stopped is finished first; the branch being left is read after it.
      await refuseWhileAgentWorks(loaded.worktreePath)
      assertHistoryIdle(ctx, operation.threadId)
      await recoverBranchSwitch(ctx, operation.threadId, operation.threadDirectory, loaded.worktreePath)
      // Recovery is Mousse's own write: the generation the caller checked against moves past it.
      operation.currentGeneration = new ThreadActionService(operation.threadDirectory).currentRevision()
      const workspace = new ThreadWorkspaceManager(operation.threadDirectory).load() ?? loaded
      const branches = new ConversationBranchService(operation.threadDirectory)
      const leaving = workspace.conversationBranchId ?? FIRST_BRANCH_ID
      // A branch with no record, a removed one, or one whose conversation was never saved or can't be read is refused
      // before anything changes. The branch being left has its conversation saved by the switch itself.
      const unavailable = (message = `Conversation branch ${branchId} is not available to switch to. Nothing was changed.`) => new DomainRpcError('conversation_branch_unavailable', message, { branchId })
      if (!branches.available(branchId, workspace)) throw unavailable()
      let target: ConversationStateSnapshot | undefined
      if (branchId !== leaving) {
        if (!existsSync(conversationStatePath(operation.threadDirectory, branchId))) throw unavailable()
        try { target = loadConversationState(operation.threadDirectory, branchId) } catch { throw unavailable(`The saved conversation of branch ${branchId} can't be read. Nothing was changed.`) }
      }
      // The conversation being left is saved under its own branch once the switch is known to go ahead, then the selected one's is put in place.
      const { branch, notice } = await branches.activate(workspace.worktreePath, branchId, operation.currentGeneration, () => {
        const state = target ?? loadConversationState(operation.threadDirectory, branchId)
        ctx.mms.orchestrator.replaceConversationState(operation.threadId, state.messages)
      }, (left) => {
        // Before the first step: if the queue can't be saved, nothing has changed.
        ctx.mms.orchestrator.holdForChangedConversation(operation.threadId)
        saveConversationState(ctx, operation.threadId, operation.threadDirectory, left)
      },
      // Checked under the thread's locks: a turn that started first holds them, and none can start after the check
      // until the switch is done. Before them, a switch could land after a turn, or switch files under it.
      () => assertHistoryIdle(ctx, operation.threadId))
      return { branch, ...(notice ? { notice } : {}) }
    }
    case 'operations.get': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      const operationId = asString(p.operationId, 'operationId', 256)
      return { operation: new ThreadJournal(operation.threadDirectory).latestByOperation().get(operationId) }
    }
    case 'operations.recover': {
      const p = isObject(params) ? params : {}
      const operation = threadLookupContext(ctx, p)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = await new ThreadWorkspaceManager(operation.threadDirectory).loadOrSnapshotAsync()
      if (!workspace || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      assertNoRunningTurn(ctx, operation.threadId)
      let cancelledIntegrations: Awaited<ReturnType<typeof cancelPendingIntegrations>>
      let publish: Awaited<ReturnType<PublishService['recoverPending']>>
      let releaseRetained: string | undefined
      try {
        // A merge of a subagent result an older version left unfinished is cancelled, never run again.
        // This request holds no thread lease: right before each record, after the Git reads, no turn may have started.
        const noTurn = (): void => assertNoRunningTurn(ctx, operation.threadId)
        cancelledIntegrations = await cancelPendingIntegrations(operation.threadDirectory, workspace.worktreePath, noTurn)
        // A left merge that was finished, aborted or replaced since is no longer offered for Abort.
        await clearStaleLeftMerges(operation.threadDirectory, noTurn)
        // A folder with no worktree has nothing to publish, and neither has a thread in its project's own folder: its work
        // is already there, so there is no Publish to recover, and the person's checkout is never treated as one's target.
        publish = operation.projectPath && !workspace.snapshotOnly && !isProjectFolderWorkspace(workspace) ? await new PublishService(operation.threadDirectory).recoverPending(workspace.worktreePath, operation.projectPath) : []
        await new ThreadActionService(operation.threadDirectory).recoverPending(workspace.worktreePath)
        await new CodeRevertService(operation.threadDirectory).recoverPending(workspace.worktreePath)
        await new UndoService(operation.threadDirectory).recoverPending(workspace.worktreePath, (target, kind) => {
          if (kind === 'redo' && target.conversationStartBoundary) ctx.mms.orchestrator.restoreConversationActionEnd(operation.threadId, target.presentationMessageStart, target.presentationMessageEnd, target.conversationBoundary)
          else if (target.conversationStartBoundary) ctx.mms.orchestrator.restoreConversationBoundary(operation.threadId, target.presentationMessageStart, target.conversationStartBoundary)
        })
        await new ConversationBranchService(operation.threadDirectory).recoverPending(workspace.worktreePath, (branch) => {
          const target = loadConversationState(operation.threadDirectory, branch.id)
          ctx.mms.orchestrator.replaceConversationState(operation.threadId, target.messages)
        })
        // Last, since it waits for every other operation: a release of old Undo history that stopped halfway is finished
        // by the release itself, limited to the ones that stopped.
        // A hidden store's release never leaves one stopped halfway; it refuses whole, and is said below if anything waits.
        const releases = workspace.snapshotOnly ? 0 : [...new ThreadJournal(operation.threadDirectory).latestByOperation().values()].filter((entry) => entry.operationType === 'undo-ref-release' && entry.state === 'prepared').length
        if (releases) {
          try {
            const released = await new ReceiptRefReleaseService(ctx.mms.threads.lifecycleStore, operation.threadId).release(workspace.worktreePath, { limit: releases })
            releaseRetained = released.retained[0]?.reason
          } catch (error) {
            // Refused as a whole (another operation still waits, the clock needs a review): the release stays pending.
            if (isLeaseBusy(error)) throw error
            releaseRetained = recoveryErrorText(error)
          }
        }
      } catch (error) {
        // What stopped recovery is for the person to read in the banner or the CLI, never an internal error.
        if (error instanceof DomainRpcError) throw error
        throw new DomainRpcError(isLeaseBusy(error) ? 'thread_busy' : 'recovery_failed', isLeaseBusy(error) ? THREAD_BUSY_TEXT : recoveryErrorText(error))
      }
      // What still waits after this attempt, in plain words: recovery reports the truth, not only that it ran.
      const left = await threadRecovery(operation.threadDirectory, operation.projectPath)
      const stillWaiting = !left
        ? releaseRetained && `old Undo history could not be released yet: ${releaseRetained}`
        : publish.some((item) => item.state === 'pending') && left.kind === 'publish' ? "the project folder can't be read, so Mousse can't tell yet whether the Publish reached its branch"
        : left.kind === 'merge' ? 'a merge from an earlier version is still in progress; abort it, or finish it with Git'
        : left.operationType ? `recovery could not finish the ${left.operationType} operation: ${left.reason}` : left.reason
      return {
        ok: true,
        settled: !left && !releaseRetained,
        ...(left ? { recovery: left } : {}),
        ...(stillWaiting ? { stillWaiting } : {}),
        ...(cancelledIntegrations.length ? { cancelledIntegrations } : {})
      }
    }
    case 'operations.abort': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      const operationId = asString(p.operationId, 'operationId', 256)
      const record = new ThreadJournal(operation.threadDirectory).latestByOperation().get(operationId)
      if (!record) throw new DomainRpcError('operation_not_found', `Operation not found: ${operationId}`)
      const workspace = new ThreadWorkspaceManager(operation.threadDirectory).load()
      if (record.operationType !== 'publish' && !workspace) throw new DomainRpcError('workspace_not_ready', 'Thread workspace is missing')
      assertNoRunningTurn(ctx, operation.threadId)
      let aborted: Awaited<ReturnType<ManagedConflictService['abort']>>
      try {
        aborted = await new ManagedConflictService(operation.threadDirectory).abort(record.operationType === 'publish' ? operation.projectPath : workspace!.worktreePath, operationId)
      } catch (error) {
        if (error instanceof AppError && error.code === 'thread_busy') throw error
        // Why the merge could not be aborted is for the person to read in the banner or the CLI.
        throw new DomainRpcError(isLeaseBusy(error) ? 'thread_busy' : 'abort_failed', isLeaseBusy(error) ? THREAD_BUSY_TEXT : recoveryErrorText(error))
      }
      // What the abort wrote over, conflicted files with their edits, is kept under this ref for the thread's Undo window.
      return { ok: true, preservedRef: aborted.preservedRef, notice: abortKeptNotice(aborted.kind, aborted.kept) }
    }
    case 'publish.status': {
      const p = isObject(params) ? params : {}
      const operation = threadOperationContext(ctx, p)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = new ThreadWorkspaceManager(operation.threadDirectory).load()
      // A thread in its project's folder has nothing to publish: its work is already in the primary checkout.
      if (isProjectFolderWorkspace(workspace)) return { available: false, workspace, reason: PROJECT_FOLDER_PUBLISH_REASON }
      const available = !workspace?.prepared && workspace?.lifecycle === 'ready'
      const sourceSha = available ? workspace.snapshotSha ?? await workspaceGitAsync(workspace.worktreePath, ['rev-parse', 'HEAD']) : undefined
      return { available, workspace, sourceSha, targetSha: await workspaceGitAsync(operation.projectPath, ['rev-parse', 'HEAD']), journalGeneration: operation.currentGeneration }
    }
    case 'publish.start': {
      const p = isObject(params) ? params : {}
      // Exact completed-operation replay is checked by PublishService before concurrency validation.
      const operation = threadOperationContext(ctx, { ...p, expectedJournalGeneration: undefined })
      const targetBranch = asString(p.targetBranch, 'targetBranch', 512)
      await ensureWorkspaceMaterialized(ctx, operation.threadId, operation.projectPath)
      const workspace = new ThreadWorkspaceManager(operation.threadDirectory).load()
      if (isProjectFolderWorkspace(workspace)) throw new DomainRpcError('thread_in_project_folder', PROJECT_FOLDER_PUBLISH_REASON)
      if (!workspace || workspace.prepared || workspace.lifecycle !== 'ready') throw new DomainRpcError('workspace_not_ready', 'Thread workspace is not ready')
      await refuseWhileAgentWorks(workspace.worktreePath)
      // The thread's name is the commit message in the primary checkout, where the person's own history reads it.
      const message = ctx.mms.threads.getThread(operation.threadId)?.name?.trim() || undefined
      return await new PublishService(operation.threadDirectory).publish(workspace.worktreePath, operation.projectPath, targetBranch, undefined, { message, expectedSourceSha: asOptionalString(p.expectedSourceSha, 64), expectedTargetSha: asOptionalString(p.expectedTargetSha, 64), expectedJournalRevision: asOptionalBoundedInt(p.expectedJournalGeneration, 'expectedJournalGeneration', { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? operation.currentGeneration, operationId: asOptionalString(p.operationId, 256) })
    }
    case 'files.root': {
      const p = isObject(params) ? params : {}
      if (!isLocalWindow(ctx)) return { root: projectRootContext(ctx, p) }
      // Restores a retired worktree like the calls that read it, so the header, the terminal's folder,
      // file links and the tree all name the same folder.
      await materializeRequestedWorkspace(ctx, p)
      return { root: await localFilesRoot(ctx, p) }
    }
    case 'files.drives': {
      // The drives (or root and volumes) and home folder the Files panel of this computer's window offers.
      if (!isLocalWindow(ctx) || ctx.connection?.bridgeCaller)
        throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer lists its drives')
      return await listFilesPlaces()
    }
    case 'files.list': {
      const p = isObject(params) ? params : {}
      return await fileCall(ctx, async () => {
        const root = browsedRoot ?? await filesRootContext(ctx, p)
        return { entries: await ctx.mms.fileService.listDir(root, containedPath(ctx, root, p.path), guardFor(ctx)) }
      })
    }
    case 'files.read': {
      const p = isObject(params) ? params : {}
      return await fileCall(ctx, async () => {
        const maxBytes = asOptionalBoundedInt(p.maxBytes, 'maxBytes', { min: 1, max: FILE_TEXT_MAX_BYTES })
        const known = asOptionalString(p.revision, 128)
        const opened = await openedFile(ctx, p, browsedRoot)
        const includeCanonicalPath = isLocalWindow(ctx) && !ctx.connection?.bridgeCaller
        return { path: opened.path, folder: opened.folder, ...await ctx.mms.fileService.readFileDetails(opened.folder, opened.path, guardFor(ctx, p.contained === true), { includeCanonicalPath, maxBytes, known }) }
      })
    }
    case 'files.readAsset': {
      const p = isObject(params) ? params : {}
      // A preview can be far larger than a message: the caller reads it piece by piece and joins the pieces.
      const offset = asOptionalBoundedInt(p.offset, 'offset', { min: 0, max: Number.MAX_SAFE_INTEGER }) ?? 0
      const length = asOptionalBoundedInt(p.length, 'length', { min: 1, max: FILE_ASSET_PIECE_BYTES }) ?? FILE_ASSET_PIECE_BYTES
      return await fileCall(ctx, async () => {
        const root = browsedRoot ?? await filesRootContext(ctx, p)
        const path = requiredContainedPath(ctx, root, p.path)
        const includeCanonicalPath = offset === 0 && p.includeCanonicalPath === true && isLocalWindow(ctx) && !ctx.connection?.bridgeCaller
        const { data, ...piece } = await ctx.mms.fileService.readAssetRange(root, path, offset, length, guardFor(ctx), includeCanonicalPath)
        return { path, ...piece, offset, data: Buffer.from(data).toString('base64') }
      })
    }
    case 'files.save': {
      // The one save of an opened file, from a window here and from another computer: the file as typed, with no action
      // recorded and no lock, so a running turn never holds it up. It takes back what `files.read` answered (`folder`
      // and `revision`) and writes nothing when either is no longer so.
      const p = isObject(params) ? params : {}
      // An empty file is a valid save, so this is not `asString`.
      if (typeof p.content !== 'string') throw new DomainRpcError('invalid_params', 'content must be a string')
      if (p.content.length > ROUTED_STAGE_ITEM_BYTES) throw new DomainRpcError('file_too_large', 'This file is too large to save. Nothing was written.')
      const content = p.content
      const revision = asString(p.revision, 'revision', 128)
      asString(p.folder, 'folder', 4096)
      return await fileCall(ctx, async () => {
        const { root, folder, path } = await openedFile(ctx, p, browsedRoot)
        if (browsedRoot) {
          // A folder the person browsed to is any folder of this computer: Git's own files, the Mousse data
          // folders and the folders of the user's sign-ins and keys are never saved into from there.
          // Both by the name the person browsed and by the folder it leads to, which is the one written into.
          const dataFolders = [ctx.mms.getHomeDir(), ctx.mms.getProfileHomeDir()]
          const refusal = browsedSaveRefusal(resolve(root, path), dataFolders) ?? browsedSaveRefusal(resolve(folder, path), dataFolders)
          if (refusal) throw new DomainRpcError('path_protected', refusal)
        }
        const guard = guardFor(ctx, p.contained === true)
        // For another computer the name as it was asked for, not where it leads: the guard checks both, and a protected
        // name can be a link. A window's name may be a full path through a link, so it is taken inside its folder.
        const name = guard.contained ? asString(p.path, 'path', 4096) : path
        // What the repository says about hooks and configuration is looked up first, without blocking the daemon.
        await guard.prepare?.(folder, name, 'write').catch(() => undefined)
        const saved = await saveHandedFile(ctx, asOptionalString(p.threadId, 256), resolve(folder, name), () => ctx.mms.fileService.saveFile(folder, name, content, revision, guard))
        ctx.mms.lineEditStats.record('manual', saved.lineEdits)
        return { path, revision: saved.revision }
      })
    }
    case 'files.follow': {
      // The folders a window shows, all of them each time: watched until it says otherwise or its connection ends.
      const { connection } = ctx
      if (!isLocalWindow(ctx) || !connection || connection.bridgeCaller) throw new DomainRpcError('forbidden', 'Only a Mousse window on this computer follows folders')
      const folders = asFollowedFolders(ctx, params)
      const again = isObject(params) && asOptionalBoolean(params.again, 'again')
      await ctx.mms.followedFolders.follow(connection.id, folders, { lifetime: connection.lifetime, again })
      return { ok: true }
    }
    case 'files.search': {
      const p = isObject(params) ? params : {}
      await materializeRequestedWorkspace(ctx, p)
      const root = projectRootContext(ctx, p)
      const query = asOptionalString(p.query, 512) ?? ''
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 200 }) ?? 50
      const kinds = p.kinds === undefined || p.kinds === null
        ? undefined
        : asStringArray(p.kinds, 'kinds', { unique: true, maxItems: 2, maxItemLen: 16 }).map((kind) => {
          if (kind !== 'file' && kind !== 'directory') throw new DomainRpcError('invalid_params', "kinds must be 'file' or 'directory'")
          return kind
        })
      const absoluteRoot = resolve(root)
      const { snapshot, indexing } = await getWorkspaceIndexRegistry().get(absoluteRoot)
      if (!snapshot) {
        return { root: absoluteRoot, source: null, results: [], indexed: 0, indexedAt: null, truncated: false, indexing: true, complete: false } satisfies FileSearchResponse
      }
      const ranked = await searchWorkspacePaths(snapshot, query, { limit, kinds })
      // Results only, never the index: a client never receives the path list itself.
      return {
        root: absoluteRoot,
        source: snapshot.source,
        ...(snapshot.fallbackReason ? { fallbackReason: snapshot.fallbackReason } : {}),
        results: ranked.results,
        indexed: snapshot.files.length + snapshot.folders.length,
        indexedAt: new Date(snapshot.builtAt).toISOString(),
        truncated: snapshot.truncated,
        indexing,
        complete: snapshot.complete && ranked.complete
      } satisfies FileSearchResponse
    }
    case 'files.grep': {
      const p = isObject(params) ? params : {}
      await materializeRequestedWorkspace(ctx, p)
      const root = projectRootContext(ctx, p)
      // Not `asString`: a query of spaces is a legitimate search, an empty one is not.
      const query = asOptionalString(p.query, 512)
      if (!query) throw new DomainRpcError('invalid_params', 'query must be a non-empty string')
      return await grepWorkspace(root, query, {
        regex: asOptionalBoolean(p.regex, 'regex') === true,
        caseSensitive: asOptionalBoolean(p.caseSensitive, 'caseSensitive'),
        wholeWord: asOptionalBoolean(p.wholeWord, 'wholeWord') === true,
        limit: asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 2000 }) ?? 500,
        timeoutMs: asOptionalBoundedInt(p.timeoutMs, 'timeoutMs', { min: 100, max: 10_000 }) ?? 1_000
      }) satisfies FileGrepResponse
    }
    case 'git.heads': {
      // The branches the sidebar's thread cards name, from Git's files: no Git process, no worktree set up or brought
      // back, nothing waited for but each folder's own drive. One folder that cannot be read answers why; the rest answer.
      // Checked before anything else (`checkGitReadParams`). `attempt` only makes a Retry's request its own.
      const p = isObject(params) ? params : {}
      const ids = (field: string) => p[field] === undefined ? [] : asStringArray(p[field], field, { unique: true, maxItems: GIT_HEADS_MAX, maxItemLen: 256 })
      const projects: GitHeadsResult['projects'] = Object.create(null)
      const threads: GitHeadsResult['threads'] = Object.create(null)
      await Promise.all([
        ...ids('projectIds').map(async (projectId) => {
          const project = ctx.mms.projects.getProject(projectId)
          projects[projectId] = project ? await folderHead(project.path) : { error: 'Project not found' }
        }),
        ...ids('threadIds').map(async (threadId) => {
          threads[threadId] = await ctx.mms.threadHead(threadId, typeof p.attempt === 'number')
        })
      ])
      return { projects, threads } satisfies GitHeadsResult
    }
    // The Git panel's reads never set a worktree up or bring a retired one back: a folder not on disk reads as missing.
    case 'git.status': {
      const p = isObject(params) ? params : {}
      const status = await readGit(ctx, p, (root, shareKey) => gitStatusOf(ctx, root, { shareKey, fresh: typeof p.attempt === 'number' }))
      // How long a Discard here keeps its copy, for the confirmation to say: the owner's Undo window.
      const owner = discardOwnerFor(ctx, p)
      return { status: owner ? { ...status, discardKeptForMs: keptCopyWindowMs(owner) } : status }
    }
    case 'git.diff': {
      const p = isObject(params) ? params : {}
      return { diff: await readGit(ctx, p, (root) => ctx.mms.gitService.getDiff(root, requiredContainedPath(ctx, root, p.path, 'inspect'), p.staged === true)) }
    }
    case 'git.log': {
      const p = isObject(params) ? params : {}
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 100 }) ?? 30
      return { commits: await readGit(ctx, p, (root) => ctx.mms.gitService.getLog(root, limit)) }
    }
    case 'git.branches': {
      const p = isObject(params) ? params : {}
      return { branches: await readGit(ctx, p, (root) => ctx.mms.gitService.getBranches(root)) }
    }
    case 'git.diffStats': {
      const p = isObject(params) ? params : {}
      return { stats: await readGit(ctx, p, (root) => ctx.mms.gitService.getDiffStats(root)) }
    }
    case 'git.checkUpstream': {
      const p = isObject(params) ? params : {}
      await materializeRequestedWorkspace(ctx, p)
      return { check: await ctx.mms.gitService.checkUpstream(projectRootContext(ctx, p)) }
    }
    case 'git.lastCommitMessage': {
      const p = isObject(params) ? params : {}
      await materializeRequestedWorkspace(ctx, p)
      return { message: await ctx.mms.gitService.lastCommitMessage(projectRootContext(ctx, p)) }
    }
    case 'git.checkout': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p, 'task_branch_authoritative')
      const dirty = asOptionalString(p.dirty, 16)
      if (dirty !== undefined && dirty !== 'carry' && dirty !== 'stash') throw new DomainRpcError('invalid_params', 'dirty must be carry or stash')
      const result = await clearingSelectionWhenHeadMoves(ctx, p, target, () => ctx.mms.gitService.checkout(target.root, gitUserAction(ctx, 'Switch branch'), asString(p.branch, 'branch', 512), { ...(dirty ? { dirty } : {}), ...gitOperationOptions(ctx, p) }))
      return gitStatusResult(ctx, target.root, { ...result })
    }
    case 'git.commit': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p)
      const message = asString(p.message, 'message', 4096)
      const amend = asOptionalBoolean(p.amend, 'amend') === true
      const expectedBranch = asOptionalString(p.expectedBranch, 512)
      // Without it (an older client), the rule from before: everything in a thread's worktree, else the index or everything.
      const selection = asCommitSelection(p.selection)
      const thread = threadWorktree(target)
      const place = selectionPlaceFor(ctx, p, target.root, true)
      if (thread) {
        // A thread's commits are recorded one by one with the actions that made them, so an amend is refused before Git runs.
        if (amend) throw gitThreadRules.create('git_amend_in_thread')
        // Committed through the user's hooks as one commit; a rejected commit is recorded as a failed action.
        await followedGitAction(ctx, p, target.root, 'commit', (request, signal) =>
          runUserThreadGitAction(ctx, thread, { signal }, () => ctx.mms.gitService.commit(target.root, gitUserAction(ctx, 'Commit'), message, { all: true, expectedBranch, ...(selection ? { selection } : {}), place, ...request })))
      } else await followedGitAction(ctx, p, target.root, 'commit', (request) => ctx.mms.gitService.commit(target.root, gitUserAction(ctx, amend ? 'Amend the last commit' : 'Commit'), message, { amend, expectedBranch, ...(selection ? { selection } : {}), place, ...request }))
      announceSelection(ctx, p, place)
      return gitStatusResult(ctx, target.root)
    }
    case 'git.push': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p)
      const expectedBranch = asOptionalString(p.expectedBranch, 512)
      const { root, workspace } = target
      // A thread's own branch goes to its pull request's branch when that is provably the same repository (never a client's choice).
      const threadId = asOptionalString(p.threadId, 256)
      const prTarget = workspace && threadId ? await pullRequestPushTarget(ctx, threadId, root) : null
      const toPullRequest = prTarget?.remote && prTarget.branch ? { toRemote: prTarget.remote, toBranch: prTarget.branch } : {}
      const pushed = await followedGitAction(ctx, p, root, 'push', (request) => ctx.mms.gitService.push(root, gitUserAction(ctx, 'Push'), { expectedBranch, ...toPullRequest, ...request }))
      const pusher = threadId ?? asOptionalString(p.originThreadId, 256)
      if (pushed && pusher && worksIn(ctx, pusher, root)) void threadPushes.made(pusher, root, pushed)
      // A push sends commits. A thread's files that are not committed are not in them, and it says so.
      const uncommitted = workspace ? (await workspaceGitAsync(root, ['status', '--porcelain', '--untracked-files=all']).catch(() => '')).split(/\r?\n/).filter(Boolean).length : 0
      const notice = uncommitted ? uncommittedNotPushedNotice(uncommitted) : undefined
      return gitStatusResult(ctx, root, notice ? { notice } : {})
    }
    case 'git.suggestCommitMessage': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'expectedBranch', 'selection'])
      const selection = asCommitSelection(p.selection)
      // Reads and proposes only: it never provisions a worktree or changes the repository. A worktree that
      // cleanup retired is restored first, because the draft describes what the folder holds.
      await materializeRequestedWorkspace(ctx, p)
      const root = pullRequestFolder(ctx, p)
      const threadId = asOptionalString(p.threadId, 256) ?? null
      const expectedBranch = asOptionalString(p.expectedBranch, 512)
      await ctx.mms.gitService.assertBranch(root, expectedBranch)
      // A thread's own worktree commits every change (see `git.commit`), so that is what is described there.
      const inWorktree = threadId !== null && new ThreadWorkspaceManager(ctx.mms.threads.getThreadDir(threadId)).load() !== null
      const projectId = asOptionalString(p.projectId, 256) ?? (threadId ? ctx.mms.threads.getThread(threadId)?.projectId ?? null : null)
      // A chosen selection is described as the commit would take it, and only while it is the one the person saw.
      const describe = selection?.mode === 'chosen' ? () => ctx.mms.gitService.describeSelection(root, selectionPlaceFor(ctx, p, root), selection.token) : undefined
      return await ctx.mms.orchestrator.generateCommitMessage({ root, all: inWorktree || selection?.mode === 'all', projectId, threadId: inWorktree ? threadId : null, branch: expectedBranch ?? null, ...(describe ? { describe } : {}) })
    }
    case 'git.stage':
    case 'git.unstage': {
      const p = isObject(params) ? params : {}
      // A commit in a thread's worktree takes every change, so staging has no effect there.
      const target = await gitMutationTarget(ctx, p, 'thread_worktree_checkpointed')
      const all = asOptionalBoolean(p.all, 'all') === true
      const staging = method === 'git.stage'
      const action = gitUserAction(ctx, staging ? 'Stage' : 'Unstage')
      // The project's "everything left out" marker stays only when it held right before this write.
      const marker = selectionMarkerOf(() => selectionPlaceFor(ctx, p, target.root))
      if (all) await (staging ? ctx.mms.gitService.stageAll(target.root, action, marker) : ctx.mms.gitService.unstageAll(target.root, action, marker))
      else await (staging ? ctx.mms.gitService.stage(target.root, action, await gitPaths(ctx, target.root, p.paths), marker) : ctx.mms.gitService.unstage(target.root, action, await gitPaths(ctx, target.root, p.paths), marker))
      return gitStatusResult(ctx, target.root)
    }
    case 'git.discard': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p)
      const paths = await gitPaths(ctx, target.root, p.paths)
      // A thread's discard, in its worktree or its project's folder, is recorded as an action of the person, so the files
      // before it are in a snapshot, and the thread owns the copy. The person's own checkout, with no thread, keeps the
      // copy for the project.
      const thread = recordedThreadTarget(ctx, p, target)
      const owner = thread?.directory ?? projectKeptFilesOwnerFor(ctx, p, target.root)
      const marker = threadWorktree(target) ? undefined : selectionMarkerOf(() => selectionPlaceFor(ctx, p, target.root))
      const discard = () => ctx.mms.gitService.discard(target.root, gitUserAction(ctx, 'Discard changes'), paths, { owner }, marker)
      let kept: DiscardedCopy | undefined
      if (thread) {
        const effects: ExternalEffect[] = [{ kind: 'unknown', description: `Discarded ${paths.length} ${paths.length === 1 ? 'file' : 'files'}`, reversible: false }]
        kept = await runUserThreadGitAction(ctx, thread, { externalEffects: effects }, discard)
      } else kept = await discard()
      const left = kept ? leftAsItIsText(kept.left) : undefined
      return gitStatusResult(ctx, target.root, kept ? { kept: { ref: kept.ref, windowMs: kept.windowMs, notice: keptCopyNotice(kept), ...(left ? { left } : {}) } } : {})
    }
    case 'git.fetch': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p)
      const result = await followedGitAction(ctx, p, target.root, 'fetch', (request) => ctx.mms.gitService.fetch(target.root, gitUserAction(ctx, 'Fetch'), request))
      return gitStatusResult(ctx, target.root, { ...result })
    }
    case 'git.pull': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p, 'task_branch_authoritative')
      const strategy = asOptionalString(p.strategy, 16) ?? 'ff-only'
      if (strategy !== 'ff-only' && strategy !== 'merge' && strategy !== 'rebase') throw new DomainRpcError('invalid_params', 'strategy must be ff-only, merge or rebase')
      const result = await clearingSelectionWhenHeadMoves(ctx, p, target, () => followedGitAction(ctx, p, target.root, 'pull', (request) => ctx.mms.gitService.pull(target.root, gitUserAction(ctx, 'Pull'), { strategy: strategy as GitPullStrategy, ...request })))
      return gitStatusResult(ctx, target.root, { ...result })
    }
    case 'git.abortInProgress': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p)
      const kind = asString(p.kind, 'kind', 16)
      if (kind !== 'merge' && kind !== 'rebase') throw new DomainRpcError('invalid_params', 'kind must be merge or rebase')
      // A thread worktree allows it: it gives up a merge or rebase a terminal started, back to the recorded head. Owned as
      // a Discard's copy is: a thread's abort is a recorded action of the person, so the files before and after it are in
      // snapshots and the thread owns the copy; the person's own checkout keeps the copy for the project.
      const thread = recordedThreadTarget(ctx, p, target)
      const owner = thread?.directory ?? projectKeptFilesOwnerFor(ctx, p, target.root)
      const abortKeeping = () => ctx.mms.gitService.abortInProgress(target.root, gitUserAction(ctx, `Abort the ${kind}`), kind, { owner })
      const kept = await clearingSelectionWhenHeadMoves(ctx, p, target, () => thread
        ? runUserThreadGitAction(ctx, thread, { externalEffects: [{ kind: 'unknown', description: `Aborted the ${kind}`, reversible: false }] }, abortKeeping)
        : abortKeeping())
      return gitStatusResult(ctx, target.root, kept ? { kept: { ref: kept.ref, windowMs: kept.windowMs, notice: abortKeptNotice(kind, kept) } } : {})
    }
    case 'git.continueInProgress': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p)
      const kind = asString(p.kind, 'kind', 16)
      if (kind !== 'merge' && kind !== 'rebase' && kind !== 'cherry-pick' && kind !== 'revert') throw new DomainRpcError('invalid_params', 'kind must be merge, rebase, cherry-pick or revert')
      // As Abort: in a thread worktree it carries on with what a terminal started there, as a recorded action of the person.
      const thread = recordedThreadTarget(ctx, p, target)
      // Followed like a commit: the window shows its output and can cancel it.
      const result = await clearingSelectionWhenHeadMoves(ctx, p, target, () => followedGitAction(ctx, p, target.root, 'commit', (request, signal) => {
        const carryOn = () => ctx.mms.gitService.continueInProgress(target.root, gitUserAction(ctx, `Continue the ${kind}`), kind, request)
        return thread
          ? runUserThreadGitAction(ctx, thread, { signal, externalEffects: [{ kind: 'unknown', description: `Continued the ${kind}`, reversible: false }] }, carryOn)
          : carryOn()
      }))
      return gitStatusResult(ctx, target.root, { ...result })
    }
    case 'git.createBranch': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p, 'task_branch_authoritative')
      await ctx.mms.gitService.createBranch(target.root, gitUserAction(ctx, 'Create branch'), asString(p.name, 'name', 512), { from: asOptionalString(p.from, 512), checkout: asOptionalBoolean(p.checkout, 'checkout') })
      return gitStatusResult(ctx, target.root)
    }
    case 'git.renameBranch': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p, 'task_branch_authoritative')
      await ctx.mms.gitService.renameBranch(target.root, gitUserAction(ctx, 'Rename branch'), asString(p.name, 'name', 512), asString(p.newName, 'newName', 512))
      return gitStatusResult(ctx, target.root)
    }
    case 'git.deleteBranch': {
      const p = isObject(params) ? params : {}
      const target = await gitMutationTarget(ctx, p, 'task_branch_authoritative')
      await ctx.mms.gitService.deleteBranch(target.root, gitUserAction(ctx, 'Delete branch'), asString(p.name, 'name', 512), { force: asOptionalBoolean(p.force, 'force') === true })
      return gitStatusResult(ctx, target.root)
    }
    case 'git.changes': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'paths'])
      await materializeRequestedWorkspace(ctx, p)
      const root = projectRootContext(ctx, p)
      const paths = p.paths === undefined ? undefined : await gitPaths(ctx, root, p.paths)
      return await ctx.mms.gitService.readChanges(root, selectionPlaceFor(ctx, p, root), paths ? { paths } : {}) satisfies GitChangesResult
    }
    case 'git.include': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'path', 'version', 'include', 'hunks', 'lines', 'all'])
      const target = await gitMutationTarget(ctx, p)
      const place = selectionPlaceFor(ctx, p, target.root, true)
      const include = asBoolean(p.include, 'include')
      const action = gitUserAction(ctx, include ? 'Include in the commit' : 'Leave out of the commit')
      if (asOptionalBoolean(p.all, 'all') === true) {
        if (p.path !== undefined || p.hunks !== undefined || p.lines !== undefined) throw new DomainRpcError('invalid_params', 'all takes no path, hunks or lines')
        const result = await ctx.mms.gitService.includeAll(target.root, action, place, include)
        announceSelection(ctx, p, place)
        return result
      }
      const [path] = await gitPaths(ctx, target.root, [asString(p.path, 'path', 4096)])
      const result = await ctx.mms.gitService.include(target.root, action, place, { path: path!, version: asString(p.version, 'version', 128), include, ...asIncludeParts(p) })
      announceSelection(ctx, p, place)
      return result
    }
    case 'git.undoLastCommit': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'expectedHead'])
      const threadId = asOptionalString(p.threadId, 256)
      // A thread's commits are its recorded actions: Undo in the chat takes one back.
      if (threadId && threadPlacement(ctx.mms.threads.getThread(threadId)) !== 'project-folder') throw gitThreadRules.create('git_undo_in_thread')
      const target = await gitMutationTarget(ctx, p)
      const place = selectionPlaceFor(ctx, p, target.root, true)
      await ctx.mms.gitService.undoLastCommit(target.root, gitUserAction(ctx, 'Undo last commit'), asString(p.expectedHead, 'expectedHead', 128), place)
      announceSelection(ctx, p, place)
      return gitStatusResult(ctx, target.root)
    }
    case 'git.revert': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'path', 'version', 'hunks', 'lines'])
      const target = await gitMutationTarget(ctx, p)
      const [path] = await gitPaths(ctx, target.root, [asString(p.path, 'path', 4096)])
      const place = selectionPlaceFor(ctx, p, target.root, true)
      // Owned as a Discard's copy is: a thread's revert, in its worktree or its project's folder, is a recorded action of
      // the person and the thread keeps the copy; the person's own checkout keeps it for the project.
      const thread = recordedThreadTarget(ctx, p, target)
      const owner = thread?.directory ?? projectKeptFilesOwnerFor(ctx, p, target.root)
      const revertFile = () => ctx.mms.gitService.revert(target.root, gitUserAction(ctx, 'Revert'), place, { path: path!, version: asString(p.version, 'version', 128), ...asIncludeParts(p) }, { owner })
      const result = thread
        ? await runUserThreadGitAction(ctx, thread, { externalEffects: [{ kind: 'unknown', description: `Reverted changes in ${path}`, reversible: false }] }, revertFile)
        : await revertFile()
      announceSelection(ctx, p, place)
      return result
    }
    case 'git.restoreReverted': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'revertId'])
      const target = await gitMutationTarget(ctx, p)
      const revertId = asString(p.revertId, 'revertId', 128)
      const place = selectionPlaceFor(ctx, p, target.root, true)
      const thread = recordedThreadTarget(ctx, p, target)
      const owner = thread?.directory ?? projectKeptFilesOwnerFor(ctx, p, target.root)
      // A revert recorded while the thread stood otherwise in its project's folder is in the other journal.
      const also = revertJournalsFor(ctx, p).filter((journal) => journal !== owner)
      const restoreKept = (check: boolean) => ctx.mms.gitService.restoreReverted(target.root, gitUserAction(ctx, 'Restore reverted changes'), place, revertId, { owner, also }, { check })
      // A thread's restore writes files as a recorded action; one that has nothing to write (already restored, changed,
      // expired) records none.
      let result = await restoreKept(Boolean(thread))
      if ('pending' in result) {
        result = await runUserThreadGitAction(ctx, thread!, { externalEffects: [{ kind: 'unknown', description: 'Restored reverted changes', reversible: false }] }, () => restoreKept(false))
        // Changed in the moment between the check and the action: the answer is still one of the three.
        if ('pending' in result) result = { restored: false, reason: 'changed' }
      }
      if (result.restored) announceSelection(ctx, p, place)
      return result satisfies GitRestoreRevertedResult
    }
    case 'git.revertedList': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId'])
      await materializeRequestedWorkspace(ctx, p)
      const root = projectRootContext(ctx, p)
      const journals = revertJournalsFor(ctx, p)
      return journals.length ? await ctx.mms.gitService.revertedList(root, journals) : []
    }
    case 'git.cancelOperation': {
      const p = isObject(params) ? params : {}
      // Only the connection that started the action can stop it; anyone else is told it is not running.
      return { cancelled: ctx.mms.gitService.cancelOperation(asString(p.operationId, 'operationId', 64), ctx.connection?.id) }
    }
    case 'git.init': {
      const p = isObject(params) ? params : {}
      // The folder the side card shows: a project's, or a thread's own worktree folder after the repository there went
      // away. A worktree a storage rule retired is brought back first, so it is never made into a new repository.
      await materializeRequestedWorkspace(ctx, p)
      const root = projectRootContext(ctx, p)
      await ctx.mms.gitService.init(root, gitUserAction(ctx, 'Initialize Git'))
      return gitStatusResult(ctx, root)
    }
    case 'github.status':
      return { availability: await ctx.mms.gitService.github.getAvailability() }
    case 'github.createRepository': {
      const p = isObject(params) ? params : {}
      for (const key of Object.keys(p)) {
        if (!['projectId', 'name', 'visibility'].includes(key)) throw new Error(`${key} is not allowed`)
      }
      const projectId = asString(p.projectId, 'projectId', 256)
      const project = ctx.mms.projects.getProject(projectId)
      if (!project) throw new Error(`Project not found: ${projectId}`)
      const visibility = asString(p.visibility, 'visibility', 16)
      if (visibility !== 'private' && visibility !== 'public') throw new Error('visibility must be private or public')
      const result = await changeFolder(project.path, async () => {
        if (await ctx.mms.gitService.isRepo(project.path)) throw new Error('This project is already a Git repository.')
        return ctx.mms.gitService.github.createRepository(project.path, { name: asString(p.name, 'name', 100), visibility }, gitUserAction(ctx, 'Create GitHub repository'))
      })
      return { result }
    }
    case 'github.cloneRepository': {
      const p = isObject(params) ? params : {}
      for (const key of Object.keys(p)) {
        if (!['repository', 'destination'].includes(key)) throw new Error(`${key} is not allowed`)
      }
      const input = { repository: asString(p.repository, 'repository', 512), destination: asString(p.destination, 'destination', 4096) }
      const destination = await changeFolder(input.destination, () => ctx.mms.gitService.github.cloneRepository(input, gitUserAction(ctx, 'Clone repository')))
      const project = ctx.mms.projects.openProject(destination)
      await refreshProjectOrigin(project, readProjectRemotes(project.path))
      const projects = ctx.mms.projects.listProjects()
      ctx.emitEvent?.('projects.updated', { projects })
      return { project: withProjectOrigin(project), projects: listedProjectsFor(ctx, projects) }
    }
    case 'pullRequests.get': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'branch', 'force'])
      await materializeRequestedWorkspace(ctx, p)
      const lookup = await ctx.mms.gitService.codeHost.lookupPullRequest(
        pullRequestFolder(ctx, p),
        asOptionalString(p.branch, 512),
        { force: asOptionalBoolean(p.force, 'force') === true }
      )
      return { lookup }
    }
    case 'pullRequests.detail': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'number', 'force'])
      const number = asBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER })
      await materializeRequestedWorkspace(ctx, p)
      const detail = await readPullRequestDetail(ctx, pullRequestFolder(ctx, p), number, asOptionalBoolean(p.force, 'force') === true)
      return { detail }
    }
    case 'pullRequests.view': {
      const { identity, force } = await viewedIdentity(ctx, params, 'pull request')
      const detail = await readPullRequestDetailByIdentity(ctx, identity, force)
      return { detail }
    }
    case 'issues.view': {
      const { identity, force } = await viewedIdentity(ctx, params, 'issue')
      let issue: IssueDetail | null
      try {
        issue = await ctx.mms.gitService.codeHost.getIssueByIdentity(identity, { force })
      } catch (error) {
        throw pullRequestReadFailure(error, identity.number)
      }
      if (issue) return { issue }
      const pullRequest = await readPullRequestDetailByIdentity(ctx, identity, force)
      return { pullRequest }
    }
    case 'pullRequests.choices': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'host', 'nameWithOwner', 'number', 'what'])
      if (p.what !== 'labels' && p.what !== 'people') throw new DomainRpcError('invalid_params', 'what must be labels or people')
      const identity = await changeableIdentity(ctx, p)
      try {
        return { choices: await ctx.mms.gitService.codeHost.listChoices(identity, p.what) }
      } catch (error) {
        throw pullRequestReadFailure(error, identity.number)
      }
    }
    case 'pullRequests.checkLog': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'host', 'nameWithOwner', 'number', 'job'])
      const job = asString(p.job, 'job', 20)
      if (!/^\d+$/.test(job)) throw new DomainRpcError('invalid_params', 'job is not a job of the host')
      const identity = await changeableIdentity(ctx, p)
      await requireOwnChecks(ctx, p, identity, 'job', [job])
      try {
        return { log: await ctx.mms.gitService.codeHost.checkLog(identity, job) }
      } catch (error) {
        throw pullRequestReadFailure(error, identity.number)
      }
    }
    case 'pullRequests.files':
    case 'pullRequests.file':
    case 'pullRequests.commits': {
      const p = isObject(params) ? params : {}
      const own = { 'pullRequests.files': ['commit', 'force'], 'pullRequests.file': ['commit', 'headSha', 'file'], 'pullRequests.commits': ['before', 'force'] }[method]
      rejectUnknownKeys(p, ['threadId', 'projectId', 'host', 'nameWithOwner', 'number', ...own])
      const sha = (value: unknown, name: string) => {
        if (typeof value !== 'string' || !COMMIT_SHA.test(value)) throw new DomainRpcError('invalid_params', `${name} must be a full commit hash`)
        return value
      }
      const commit = p.commit === undefined ? {} : { commit: sha(p.commit, 'commit') }
      const force = asOptionalBoolean(p.force, 'force') === true
      const file = method === 'pullRequests.file' ? { ...commit, headSha: sha(p.headSha, 'headSha'), path: asString(p.file, 'file', 4096) } : null
      const before = asOptionalString(p.before, 512)
      const identity = await changeableIdentity(ctx, p)
      const { codeHost } = ctx.mms.gitService
      try {
        if (file) return { content: await codeHost.readPullRequestFile(identity, file) }
        if (method === 'pullRequests.files') return { files: await codeHost.listPullRequestFiles(identity, { ...commit, force }) }
        return { commits: await codeHost.listPullRequestCommits(identity, { ...(before ? { before } : {}), force }) }
      } catch (error) {
        throw pullRequestReadFailure(error, identity.number)
      }
    }
    case 'pullRequests.guide': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'host', 'nameWithOwner', 'number', 'headSha', 'id'])
      const identity = repositoryNumber(p)
      const id = asString(p.id, 'id', 64)
      const headSha = asString(p.headSha, 'headSha', 64)
      if (!COMMIT_SHA.test(headSha)) throw new DomainRpcError('invalid_params', 'headSha must be a full commit hash')
      const { codeHost } = ctx.mms.gitService
      const stop = new AbortController()
      guidesWritten.set(id, stop)
      try {
        const guide = await ctx.mms.orchestrator.writePullRequestGuide({
          read: async () => {
            try {
              const [{ title, body }, files] = await Promise.all([readPullRequestDetailByIdentity(ctx, identity, false), codeHost.readPullRequestDiff(identity, headSha, GUIDE_LIMITS.file)])
              return { headSha, title, body, files }
            } catch (error) {
              throw error instanceof DomainRpcError ? error : pullRequestReadFailure(error, identity.number)
            }
          },
          projectId: asOptionalString(p.projectId, 256) ?? null,
          threadId: asOptionalString(p.threadId, 256) ?? null,
          sessionKey: `pull-request-guide:${pullRequestIdentityKey(identity)}`,
          signal: AbortSignal.any([stop.signal, ctx.mms.requestShutdownSignal, ...(ctx.connection?.lifetime ? [ctx.connection.lifetime] : [])])
        })
        return { guide }
      } finally {
        guidesWritten.delete(id)
      }
    }
    case 'pullRequests.cancelGuide': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['id'])
      const writing = guidesWritten.get(asString(p.id, 'id', 64))
      writing?.abort()
      return { cancelled: writing !== undefined }
    }
    case 'pullRequests.change': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'host', 'nameWithOwner', 'number', 'kind', 'change'])
      if (p.kind !== undefined && p.kind !== 'issue') throw new DomainRpcError('invalid_params', 'kind must be issue')
      const kind = p.kind === 'issue' ? 'issue' : 'pull'
      let change: PullRequestChange
      try {
        change = parsePullRequestChange(p.change, kind)
      } catch (error) {
        throw new DomainRpcError('invalid_params', error instanceof Error ? error.message : String(error))
      }
      const identity = await changeableIdentity(ctx, p)
      if (change.type === 'rerun' || change.type === 'approve-runs') await requireOwnChecks(ctx, p, identity, change.type === 'rerun' && change.what === 'job' ? 'job' : 'run', change.ids)
      try {
        return { changed: await ctx.mms.gitService.codeHost.changeByIdentity(identity, kind, change, gitUserAction(ctx, PULL_REQUEST_CHANGE_LABELS[change.type])) }
      } catch (error) {
        const code = PULL_REQUEST_CHANGE_CODES[error instanceof PullRequestChangeError ? error.kind : 'failed']
        throw new DomainRpcError(code, error instanceof Error ? error.message : String(error), { number: identity.number })
      }
    }
    case 'pullRequests.draft': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'originThreadId', 'expectedBranch', 'base'])
      const requestedBase = asOptionalString(p.base, 512)?.trim()
      if (requestedBase?.startsWith('-')) throw new DomainRpcError('invalid_params', 'base is not a branch name')
      const { root, branch, originThreadId, projectId } = await pullRequestBranchContext(ctx, p)
      const codeHost = ctx.mms.gitService.codeHost
      const baseBranches = await codeHost.listBaseBranches(root)
      if (baseBranches.defaultBranch === branch) throw defaultBranchError()
      const base = requestedBase || baseBranches.defaultBranch || baseBranches.branches[0] || ''
      const draft = await ctx.mms.orchestrator.draftPullRequest({
        root,
        branch,
        base,
        remote: await codeHost.remoteForRepository(root),
        originThreadId,
        projectId,
        threadName: originThreadId ? ctx.mms.threads.getThread(originThreadId)?.name ?? null : null
      })
      return { ...draft, base }
    }
    case 'pullRequests.create': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'originThreadId', 'expectedBranch', 'title', 'body', 'base', 'draft'])
      const title = asString(p.title, 'title', 256)
      // An empty description is a valid one.
      const body = asOptionalString(p.body, 64 * 1024) ?? ''
      const base = asString(p.base, 'base', 512).trim()
      if (base.startsWith('-')) throw new DomainRpcError('invalid_params', 'base is not a branch name')
      const draft = asOptionalBoolean(p.draft, 'draft') === true
      const { root, branch, originThreadId } = await pullRequestBranchContext(ctx, p)
      const codeHost = ctx.mms.gitService.codeHost
      // Forced: an open pull request made meanwhile, by anyone, must be shown rather than duplicated.
      const lookup = await codeHost.lookupPullRequest(root, branch, { force: true })
      if (lookup.state === 'unavailable') throw new DomainRpcError('pull_request_unavailable', lookup.message, { reason: lookup.reason })
      if (lookup.state === 'none' && lookup.isDefaultBranch === true) throw defaultBranchError()
      if (lookup.state === 'found' && lookup.pullRequest.state === 'open') {
        await linkOriginThread(ctx, originThreadId, root, lookup.pullRequest)
        return { pullRequest: lookup.pullRequest, existing: true }
      }
      // `--head` names the local branch, so the branch must be on the remote under that name: the pull request
      // holds what was pushed, and the draft was written from the local commits.
      const upstream = await ctx.mms.gitService.branchUpstream(root, branch)
      if (!upstream) throw new DomainRpcError('pull_request_unpushed', 'Push the branch first: it has no upstream on the remote yet.')
      if (upstream.branch !== branch) {
        throw new DomainRpcError('pull_request_upstream_renamed', `This branch is pushed as "${upstream.branch}" on the remote. Pull requests from a branch under another name are not supported here; open it on GitHub.`)
      }
      let pullRequest: GitPullRequestInfo
      try {
        // The branch is the one the caller opened the form on and the daemon has just checked out.
        pullRequest = await codeHost.createPullRequest(root, { title, body, base, draft, head: branch }, gitUserAction(ctx, 'Create pull request'))
      } catch (error) {
        // The host's message is what the user needs (gh says why); a plain error would reach the form as "something went wrong".
        const failure = new DomainRpcError('pull_request_create_failed', error instanceof Error ? error.message : String(error))
        if ((error as { code?: unknown } | null)?.code !== PULL_REQUEST_EXISTS) throw failure
        // Another client was first (the lookup above and the create are not one step): show its pull request.
        const again = await codeHost.lookupPullRequest(root, branch, { force: true })
        if (again.state !== 'found' || again.pullRequest.state !== 'open') throw failure
        await linkOriginThread(ctx, originThreadId, root, again.pullRequest)
        return { pullRequest: again.pullRequest, existing: true }
      }
      await linkOriginThread(ctx, originThreadId, root, pullRequest)
      return { pullRequest, existing: false }
    }
    case 'pullRequests.merge': {
      // Merges a pull request of the folder's repository. `method` is the one a person confirmed: it is used exactly,
      // and the host refuses it if the repository does not allow it. Without it (an older client), the method the
      // host's merge button offers, else squash.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'number', 'headSha', 'method'])
      const number = asBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER })
      const headSha = asOptionalString(p.headSha, 64)
      if (headSha !== undefined && !/^[0-9a-f]{7,64}$/i.test(headSha)) throw new DomainRpcError('invalid_params', 'headSha is not a commit')
      if (p.method !== undefined && !isMergeMethod(p.method)) throw new DomainRpcError('invalid_params', 'method must be merge, squash or rebase')
      await materializeRequestedWorkspace(ctx, p)
      const root = pullRequestFolder(ctx, p)
      const codeHost = ctx.mms.gitService.codeHost
      const method = isMergeMethod(p.method) ? p.method : await codeHost.defaultMergeMethod(root) ?? 'squash'
      try {
        const pullRequest = await codeHost.mergePullRequest(root, number, { method, ...(headSha ? { headSha } : {}) }, gitUserAction(ctx, 'Merge pull request'))
        return { pullRequest, method }
      } catch (error) {
        throw new DomainRpcError('pull_request_merge_failed', error instanceof Error ? error.message : String(error), { number })
      }
    }
    case 'pullRequests.close': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'number'])
      const number = asBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER })
      await materializeRequestedWorkspace(ctx, p)
      try {
        const pullRequest = await ctx.mms.gitService.codeHost.closePullRequest(pullRequestFolder(ctx, p), number, gitUserAction(ctx, 'Close pull request'))
        return { pullRequest }
      } catch (error) {
        throw new DomainRpcError('pull_request_close_failed', error instanceof Error ? error.message : String(error), { number })
      }
    }
    case 'pullRequests.baseBranches': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId'])
      await materializeRequestedWorkspace(ctx, p)
      return { baseBranches: await ctx.mms.gitService.codeHost.listBaseBranches(pullRequestFolder(ctx, p)) }
    }
    case 'pullRequests.mergeMethod': {
      // The method the host's merge button offers, for the Merge confirmation to name and then pass to `pullRequests.merge`.
      // Null when it cannot be read: nothing is guessed here.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId'])
      await materializeRequestedWorkspace(ctx, p)
      return { method: await ctx.mms.gitService.codeHost.defaultMergeMethod(pullRequestFolder(ctx, p)) }
    }
    case 'pullRequests.link': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'number'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const number = asBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER })
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      await ensureWorkspaceMaterialized(ctx, threadId)
      const root = pullRequestFolder(ctx, { threadId })
      const before = ctx.mms.threads.getThread(threadId)?.pullRequest
      // Any pull request of the folder's repository, by number: the full read names the head and base repositories.
      const detail = await readPullRequestDetail(ctx, root, number, true)
      // An unlink or another link that landed while the host was being read wins; this one answers a state that is gone.
      const now = ctx.mms.threads.getThread(threadId)?.pullRequest
      if (now?.number !== before?.number || now?.linkedAt !== before?.linkedAt) {
        throw new DomainRpcError('pull_request_link_changed', "The thread's pull request link changed while it was being read; try again", { threadId, number })
      }
      // The same pull request keeps its watch; another one starts unwatched (a watch belongs to the pull request it began on).
      const thread = writeThreadLink(ctx, threadId, threadPullRequestLinkFromDetail(detail), detail)
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'pullRequests.list': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['projectId', 'limit', 'force'])
      const root = pullRequestFolder(ctx, { projectId: p.projectId })
      const limit = asOptionalBoundedInt(p.limit, 'limit', { min: 1, max: 200 })
      const pullRequests = await asDomainError(() => ctx.mms.gitService.codeHost.listPullRequests(root, { ...(limit !== undefined ? { limit } : {}), force: asOptionalBoolean(p.force, 'force') === true }))
      return { pullRequests }
    }
    case 'repository.list': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'projectId', 'kind', 'filter', 'rows', 'more', 'force'])
      const request = repositoryListRequest(p)
      const root = pullRequestFolder(ctx, p)
      const list = await asDomainError(() => ctx.mms.gitService.codeHost.readRepositoryList(root, request, { force: asOptionalBoolean(p.force, 'force') === true }))
      return { list }
    }
    case 'pullRequests.resolve': {
      // What a pasted number, URL or `gh pr checkout` command names, read in full, before a thread is started from it.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['projectId', 'reference'])
      const projectId = asString(p.projectId, 'projectId', 256)
      const resolved = await asDomainError(() => pullRequestThreadService(ctx).resolve(projectId, asString(p.reference, 'reference', 2048)))
      const { detail } = resolved
      return {
        pullRequest: { number: detail.number, title: detail.title, url: detail.url, state: detail.state, isDraft: detail.isDraft, author: detail.author, headRefName: detail.headRefName, isCrossRepository: detail.isCrossRepository },
        threads: resolved.threads,
        enablesWorktreeConfig: resolved.enablesWorktreeConfig
      }
    }
    case 'pullRequests.startThread': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['projectId', 'number', 'reference', 'send', 'message', 'allowClosed', 'allowDuplicate', 'allowWorktreeConfig'])
      const projectId = asString(p.projectId, 'projectId', 256)
      if ((p.number === undefined) === (p.reference === undefined)) throw new DomainRpcError('invalid_params', 'Give either number or reference')
      const reference = p.reference !== undefined
        ? asString(p.reference, 'reference', 2048)
        : String(asBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER }))
      const send = asOptionalBoolean(p.send, 'send') === true
      const message = asOptionalString(p.message, 64 * 1024)
      if (message !== undefined && !send) throw new DomainRpcError('invalid_params', 'message is only sent with send: true')
      try {
        const started = await asDomainError(() => pullRequestThreadService(ctx).startThread({
          projectId,
          reference,
          send,
          ...(message !== undefined ? { message } : {}),
          allowClosed: asOptionalBoolean(p.allowClosed, 'allowClosed') === true,
          allowDuplicate: asOptionalBoolean(p.allowDuplicate, 'allowDuplicate') === true,
          allowWorktreeConfig: asOptionalBoolean(p.allowWorktreeConfig, 'allowWorktreeConfig') === true
        }, gitUserAction(ctx, 'Start thread from pull request')))
        const { threads: inventory, version } = ctx.mms.threads.listAllThreadsVersioned()
        return { ...started, threads: listedThreadsFor(ctx, inventory), version }
      } finally {
        // Also after a failure: a thread made and removed, or kept in the trash, must not linger in a client's list.
        ctx.emitEvent?.('threads.updated', { threads: ctx.mms.threads.listAllThreads() })
      }
    }
    case 'pullRequests.pushTarget': {
      // Where Push goes for a thread linked to a pull request, and why it keeps its usual target when it does.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const root = pullRequestFolder(ctx, { threadId })
      const inWorktree = new ThreadWorkspaceManager(ctx.mms.threads.getThreadDir(threadId)).load() !== undefined
      return { target: inWorktree ? await pullRequestPushTarget(ctx, threadId, root) : { remote: null, branch: null, reason: null } }
    }
    case 'pullRequests.unlink': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      // A watch cannot outlive the link it watches through; it ends with its line.
      ctx.mms.pullRequestWatch.onEnded(threadId, 'unlinked')
      const thread = ctx.mms.threads.updateThreadMeta(threadId, { pullRequest: undefined })
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { thread, threads: listedThreadsFor(ctx, threads), version }
    }
    case 'pullRequests.watch': {
      // Turns a thread's watch of its pull request off, or on to notify (a line in the thread) or to wake its agent.
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId', 'watch', 'number'])
      const threadId = asString(p.threadId, 'threadId', 256)
      const mode = asString(p.watch, 'watch', 16)
      if (mode !== 'off' && mode !== 'notify' && mode !== 'wake') throw new DomainRpcError('invalid_params', 'watch must be off, notify or wake')
      const number = asOptionalBoundedInt(p.number, 'number', { min: 1, max: Number.MAX_SAFE_INTEGER })
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      ctx.mms.threads.assertThreadAdmission(threadId)
      if (mode !== 'off' && number !== undefined && ctx.mms.threads.getThread(threadId)?.pullRequest?.number !== number) {
        // No link to this pull request yet: link it first, from the host's full read, as `pullRequests.link` does.
        await ensureWorkspaceMaterialized(ctx, threadId)
        const detail = await readPullRequestDetail(ctx, pullRequestFolder(ctx, { threadId }), number, true)
        writeThreadLink(ctx, threadId, threadPullRequestLinkFromDetail(detail), detail)
      }
      let status
      try {
        status = ctx.mms.pullRequestWatch.setMode(threadId, mode)
      } catch (error) {
        if (error instanceof PullRequestWatchError) throw new DomainRpcError(error.code, error.message, { threadId })
        throw error
      }
      const { threads, version } = ctx.mms.threads.listAllThreadsVersioned()
      ctx.emitEvent?.('threads.updated', { threads })
      return { status, thread: ctx.mms.threads.getThread(threadId), threads: listedThreadsFor(ctx, threads), version }
    }
    case 'pullRequests.watchStatus': {
      const p = isObject(params) ? params : {}
      rejectUnknownKeys(p, ['threadId'])
      const threadId = asString(p.threadId, 'threadId', 256)
      if (!ctx.mms.threads.getThread(threadId)) throw new DomainRpcError('thread_not_found', 'Thread not found', { threadId })
      const status = ctx.mms.pullRequestWatch.status(threadId)
      // The account whose own comments are never reported; read without waiting for the host when it is not known yet.
      const link = ctx.mms.threads.getThread(threadId)?.pullRequest
      const folder = link ? pullRequestFolder(ctx, { threadId }) : null
      const viewer = folder && status.state !== 'off' ? await ctx.mms.gitService.codeHost.viewerLogin(folder) : null
      return { status: { ...status, viewer } }
    }
    case 'storage.policy':
      return { policy: ctx.mms.storagePolicy.policy() }
    case 'storage.configure': {
      const p = isObject(params) ? params : {}
      const policy = ctx.mms.storagePolicy.configure(p.policy, ctx.connection?.clientType === 'gui')
      return { policy }
    }
    // Settings → Storage → Worktree folder: where new worktrees go. Existing worktrees stay where they are.
    case 'storage.worktreeFolder':
      return { status: await worktreeFolderStatus(ctx.mms.settings, ctx.mms.getHomeDir(), ctx.mms.getProfileHomeDir()) }
    case 'storage.setWorktreeFolder': {
      if (ctx.connection?.clientType !== 'gui') throw new DomainRpcError('forbidden', 'Only the Storage settings can choose the worktree folder')
      const p = isObject(params) ? params : {}
      if (p.folder !== null && typeof p.folder !== 'string') throw new DomainRpcError('bad_request', 'folder must be a path or null')
      try {
        return { status: await chooseWorktreeFolder(ctx.mms.settings, ctx.mms.getProfileHomeDir(), ctx.mms.getHomeDir(), p.folder, () => recordedWorktreePaths(ctx.mms.worktreeList)) }
      } catch (error) {
        if (error instanceof WorktreeFolderRefused) throw new DomainRpcError('invalid_worktree_folder', error.message)
        throw error
      }
    }
    // Settings → Storage → Spare worktrees: this computer's, whichever profile asks.
    case 'storage.spareWorktrees':
      return spareWorktrees(ctx)
    case 'storage.setSpareWorktrees': {
      assertStorageGui(ctx)
      const p = isObject(params) ? params : {}
      if (typeof p.on !== 'boolean') throw new DomainRpcError('bad_request', 'on must be true or false')
      ctx.mms.config.updateMmsSection({ spareWorktrees: p.on })
      await turnSpares(ctx.mms.getHomeDir(), p.on)
      ctx.mms.storageUsage.rescanSoon()
      return spareWorktrees(ctx)
    }
    case 'storage.removeSpareWorktree': {
      assertStorageGui(ctx)
      await removeSpare(ctx.mms.getHomeDir(), asString((isObject(params) ? params : {}).id, 'id', 64))
      ctx.mms.storageUsage.rescanSoon()
      return spareWorktrees(ctx)
    }
    // "Clean up now": any local client may run it; it only applies rules a person already configured. Answers the list.
    case 'storage.cleanup.run': {
      // After the start's lifecycle pass, which finishes and checks the same records.
      await ctx.mms.untilStartupLifecycleDone()
      await ctx.mms.storageCleanup.run('manual')
      return { list: await ctx.mms.storageCleanup.worktreeRows() }
    }
    // The Storage page's list of worktrees by state, and folders Mousse did not make. Reads only.
    case 'storage.worktrees':
      return { list: await ctx.mms.storageCleanup.worktreeRows() }
    // A row's actions. Each answers the list as it is after.
    case 'storage.worktrees.restore': {
      const p = isObject(params) ? params : {}
      return worktreeRowAction(ctx, async () => {
        await ctx.mms.untilStartupLifecycleDone()
        await ctx.mms.storageCleanup.restoreWorktree(asWorktreeRowId(p.id), (threadId) => ensureWorkspaceMaterialized(ctx, threadId))
      })
    }
    case 'storage.worktrees.trim': {
      const p = isObject(params) ? params : {}
      return worktreeRowAction(ctx, () => ctx.mms.storageCleanup.trimWorktree(asWorktreeRowId(p.id)))
    }
    case 'storage.worktrees.keepReady': {
      const p = isObject(params) ? params : {}
      if (typeof p.keepReady !== 'boolean') throw new DomainRpcError('bad_request', 'keepReady must be true or false')
      const keepReady = p.keepReady
      return worktreeRowAction(ctx, () => ctx.mms.storageCleanup.keepWorktreeReady(asWorktreeRowId(p.id), keepReady))
    }
    case 'storage.worktrees.forget': {
      const p = isObject(params) ? params : {}
      return worktreeRowAction(ctx, () => ctx.mms.storageCleanup.forgetWorktree(asWorktreeRowId(p.id), asWorktreeConfirm(p.confirm)))
    }
    case 'storage.worktrees.remove': {
      const p = isObject(params) ? params : {}
      return worktreeRowAction(ctx, () => ctx.mms.storageCleanup.removeWorktree(asWorktreeRowId(p.id), asWorktreeConfirm(p.confirm)))
    }
    // The profile's browser sessions (`profileBrowserPartitions`), for this computer's window to clear their cache.
    case 'storage.browserPartitions': {
      if (!connectionIsLocal(ctx.connection) || ctx.connection?.clientType !== 'gui') throw new DomainRpcError('forbidden', 'Only a window on this computer reads its browser sessions')
      rejectUnknownKeys(isObject(params) ? params : {}, [])
      return { partitions: ctx.mms.browserPartitions() }
    }
    // The files kept with archived threads: what can be removed, and removing it.
    case 'storage.archivedFiles':
      assertStorageGui(ctx)
      return archivedFiles(ctx.mms.threads)
    case 'storage.removeArchivedFiles': {
      assertStorageGui(ctx)
      const resume = await ctx.mms.storageUsage.pause()
      try {
        return await removeArchivedFiles(ctx.mms.threads)
      } finally {
        resume()
        ctx.mms.storageUsage.rescanSoon()
      }
    }
    // Totals by project, thread and kind, from the cache (a scan only on `refresh`). Ids and names, never a path.
    // A remote caller's params are validated to `{}`, so only a local client can force a rescan.
    case 'storage.usage': {
      const p = isObject(params) ? params : {}
      const usage = await ctx.mms.storageUsage.measure({ refresh: asOptionalBoolean(p.refresh, 'refresh') === true })
      if (connectionIsLocal(ctx.connection)) return usage
      // Another device sees a private thread's space only as unattributed, never its name.
      const see = otherComputersSee(ctx.mms.threads)
      const hidden = { has: (threadId: string) => !see(threadId) }
      return {
        ...usage,
        entries: usage.entries.map((entry) => {
          if (!entry.threadId || !hidden.has(entry.threadId)) return entry
          const { threadId: _hidden, ...unattributed } = entry
          return unattributed
        }),
        names: { ...usage.names, threads: Object.fromEntries(Object.entries(usage.names.threads).filter(([id]) => !hidden.has(id))) }
      }
    }
    case 'daemon.shutdown': {
      // Owner-token fencing: connection hello already verified; write uses server token only.
      const p = isObject(params) ? params : {}
      const reason = asOptionalString(p.reason, 256) ?? 'client-request'
      const token =
        ctx.ownerToken ||
        ctx.mms.getOwnerLease()?.owner.token ||
        ''
      const { requestDaemonShutdown } = await import('../../cli/daemonShutdown')
      const result = requestDaemonShutdown(ctx.mms.getHomeDir(), token, reason)
      ctx.emitEvent?.('server.shutdown', { reason: result.reason })
      return { accepted: result.accepted, reason: result.reason }
    }
    case 'events.subscribe': {
      const p = isObject(params) ? params : {}
      const afterSequence = asAfterSequence(p.afterSequence)
      return { afterSequence, subscribed: true }
    }
    case 'gui.devtoolsPoll': {
      // Dev-only: the Electron GUI takes pending self-inspection requests
      // (screenshot / console / reload / devtools / evaluate) for execution.
      return { requests: devGuiBridge.poll() }
    }
    case 'gui.devtoolsRespond': {
      const p = isObject(params) ? params : {}
      const requestId = asString(p.requestId, 'requestId', 128)
      const ok = asBoolean(p.ok, 'ok')
      const text = asOptionalString(p.text, 512 * 1024)
      // Screenshot PNG base64 stays under the 4 MiB protocol frame budget.
      const dataUrl = asOptionalString(p.dataUrl, 3 * 1024 * 1024 + 64)
      const savedPath = asOptionalString(p.savedPath, 4096)
      const width = asOptionalBoundedInt(p.width, 'width', { min: 1, max: 16384 })
      const height = asOptionalBoundedInt(p.height, 'height', { min: 1, max: 16384 })
      const error = asOptionalString(p.error, 8192)
      const found = devGuiBridge.respond(requestId, {
        ok,
        ...(text !== undefined ? { text } : {}),
        ...(dataUrl !== undefined ? { dataUrl } : {}),
        ...(savedPath !== undefined ? { savedPath } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(error !== undefined ? { error } : {})
      })
      return { ok: found }
    }
    default:
      throw new Error(`Unhandled method: ${method}`)
  }
}
