import type { WindowRoles } from '../windows/windowRoles'
import type { BotTerminalCreated, BotTerminalRef } from '../../shared/bots/personal/terminal'
import type { PillWindow } from '../pill/PillWindow'
import { pasteText, undoPaste } from '../pill/textDelivery'
import { ACCESSIBILITY_SETTINGS_URL } from '../pill/textDelivery/keys'
import type { SystemAudioHost } from '../pill/systemAudio'
import { forwardPillEvent, type PillFollowedBot } from '../pill/pillEvents'
import type { PillShapeRect, PillShortcutStatus, PillSizeRequest } from '../../shared/pill'
import type { PasteResult, UndoHandle, UndoResult } from '../../shared/pillTextDelivery'
import { ROLLOUT_METHOD_LIST } from '../../shared/updateRollout'
import { PROMPT_HISTORY_VIEW } from '../../shared/promptHistory'
import type { BotTelling } from '../../shared/bots/personal/telling'
import { registerAppletIpc } from '../applets/registerAppletIpc'
import { registerMemoryDiagnosticsIpc } from '../diagnostics/memoryIpc'
import { readGpuFeatureStatus } from '../diagnostics/appProcesses'
import { handleGpuProcessGone, refreshSoftwareRendering } from '../diagnostics/gpuHealth'
import { AppError, type AppErrorShape, errorDiagnostic, knownAppError, normalizeAppError, serializeAppError } from '../../shared/errors'
import { PENDING_CHANGES_ERROR_CODES } from '../../shared/workspace'
import { registerLinuxWindowResizeIpc } from '../linuxWindowResizeIpc'
import type { SubagentSummary } from '../../shared/subagents'
import type { ThreadBackgroundWork } from '../../shared/backgroundWork'
import type { SetVendorSettingInput } from '../../shared/harness/vendorSettings'
import type { SetModelRouteInput } from '../../shared/harness/modelRoute'
import { CHAT_METHODS } from '../../shared/chats'
import { GROUP_BOT_BINDING_METHODS, GROUP_CHAT_METHODS, GROUP_EDIT_METHODS, GROUP_SERVER_METHODS, GROUP_TRANSFER_METHODS, HOSTED_GROUP_METHODS } from '../../shared/groups'
import { CHAT_RESOURCE_METHODS } from '../../shared/chatResources'
import { CHAT_NETWORK_METHODS } from '../../shared/chatsNetwork'
import { NET_LOCAL_METHODS } from '../../shared/net/local'
import { NET_ENGINE_LOCAL_METHODS } from '../../shared/netEngine/local'
import { asksOf, createInviteAskNotices, INVITE_ASK_IPC } from '../inviteAsks'
import { BRIDGE_HUB_LOCAL_METHODS } from '../../shared/bridge/types'
import { BRIDGE_ACTIVITY_METHODS } from '../../shared/bridge/deviceActivity'
import { BRIDGE_LISTS_METHODS } from '../../shared/bridge/computerProjects'
import { SPACES_LOCAL_METHODS } from '../../shared/spaces/local'
import { BOTS_LOCAL_METHODS } from '../../shared/bots/space/local'
import { BOTS_ELSEWHERE_METHODS, BOTS_PERSONAL_V2_METHODS, BOTS_WORK_METHODS } from '../../shared/bots/personal/methods'
import { BOT_DEVICE_METHODS, BOT_OFFERS_SWITCH_METHOD } from '../../shared/bots/personal/deviceAccess'
import { BOT_GRANT_METHODS, BOT_OFFER_METHODS } from '../../shared/bots/personal/offers'
import { BOT_MARK_METHODS } from '../../shared/bots/personal/marks'
import { BOTS_BROWSER_METHODS } from '../../shared/bots/personal/browser'
import type { BotChatMessage } from '../../shared/bots/personal/chat'
import { AUTOMATIONS_METHODS, type ScheduledRunEnded } from '../../shared/automations'
import { SECRET_METHODS } from '../../shared/secretRequests'
import { COMPUTER_USE_METHODS } from '../../shared/computerUse'
import { SOURCE_CONTROL_METHODS } from '../../shared/sourceControl'
import { REMOTE_DEVICES_METHODS } from '../../shared/bridge/remoteDevices'
import { BUG_REPORT_METHODS } from '../../shared/bugReports'
import { SPACE_ARCHIVE_METHODS } from '../../shared/spaces/archive'
/**
 * Phase 3 GUI IPC: protocol-backed agent-chat/project/thread/queue + Electron-local UI.
 * Does not take a MousseMainService / owner lease.
 */

import { app, BrowserWindow, dialog, ipcMain, nativeTheme, Notification, powerMonitor, screen, session, shell } from 'electron'
import { SAVE_TOO_LARGE_MESSAGE, saveExceedsRequest } from '../../shared/fileAssets'
import { readAssetInPieces, readAssetStamp, type AssetPiece } from './assetPieces'
import { readHandedFileInPieces, saveHandedFileCopy, saveHandedFileInPages, saveName, type HandedFilePieceReply } from './handedFiles'
import type { HandedFileState } from '../../shared/handedFiles'
import { attachMediaProtocol, MediaStreamRegistry, type MediaStreamEntry } from './mediaStream'
import { RemoteAttachments, handedFileKey, handedFilePage, parseHandedFileKey, readCopyPiece, videoTypeOf, type AttachedFilePage } from './remoteAttachments'
import { REMOTE_BOT_FILE_PAGE_BYTES } from '../../shared/bots/personal/remoteFiles'
import { isThreadAttachmentPath } from '../../shared/bridge/threadFiles'
import { browsedRootParams, browseSupport } from './browsedRoot'
import { daemonGitParams, daemonGitReadParams } from './daemonGitParams'
import { headsFromOlderService } from './gitHeadsFallback'
import { PROJECT_ICON_EXTENSIONS, type ProjectIconChoice, type ProjectIconImage } from '../../shared/projectIcon'
import { getComputerName } from '../../mms/computerName'
import { readWorkflowAgentLog } from '../../mms/harness/drivers/claudeCode/workflowAgentLog'
import { createHash, randomUUID } from 'node:crypto'
import type { WarmStartCache } from '../warmStartCache'
import type { ProfilePublicDto } from '../../shared/profiles/types'
import type { GuiMmsController, ReadOrder, ThreadSnapshotResult } from '../mms/GuiMmsController'
import { UpdateOrder, updateOrders, type UpdateKind } from '../mms/updateOrder'
import { PresentationState } from '../mms/PresentationState'
import { bootstrapPresentation } from '../mms/bootstrapPresentation'
import { coalescedRunner } from '../mms/coalescedRunner'
export { bootstrapPresentation } from '../mms/bootstrapPresentation'
import { MmsProtocolError } from '../../mms/protocol/client'
import { DELETE_TOO_LONG } from '../../shared/resourceLifecycle'
import { guiChatRequestError, guiPlatformRequestError, guiSendFailureAnswer } from '../mms/requestErrors'
import { createQuestionAnswerSender } from '../questionAnswerSender'
import type { ProtocolEvent } from '../../mms/protocol'
import {
  bridgeProtocolEvent,
  broadcastThreadSnapshot,
  registryListOf,
  threadListPayload
} from '../mms/protocolEventBridge'
import { SettingsStore } from '../../mms/settings/SettingsStore'
import { listEditors, openInEditor, openRemoteInEditor } from '../editors'
import { localFileStamp, openLocalPath, readFilePreview, saveFileCopy, savePictureBytes, showFileInFolder, writeFilePreview } from '../localFiles'
import { startFileDrag } from './fileDragIpc'
import { nodeOfThread, remoteRoute } from '../remoteEditorFlow'
import { EDITOR_PROXY_READY, type RemoteAskResult, type RemoteOpenResult, type RemoteRoute } from '../../shared/remoteEditor'
import { askForEditorAccess } from '../remoteEditorAsk'
import { refreshApplicationMenu } from '../applicationMenu'
import { setGuestShortcuts } from '../menu/guestShortcutForward'
import type { ShortcutOverrides } from '../../shared/commands'
import { BrowserViewManager } from '../browser/BrowserViewManager'
import type { AttachedBrowserHost } from '../browser/AttachedBrowserHost'
import { DomainRpcError, domainObject, type TrustedProfileBinding } from '../../mms/protocol/domainRegistry'
import { ipcFailure, type IpcFailure } from '../../shared/ipcFailure'
import { clearedPartition } from '../../shared/browser/remoteTabs'
import { ThreadActivityTracker } from '../data/ThreadActivityTracker'
import { LOCAL_TTS_MODELS, type KokoroTtsModel, type ProviderSpeechRequest, type ProviderSpeechResult } from '../../shared/readAloud'
import { SPEECH_HOST_METHODS, SPEECH_REMOTE_METHODS } from '../../shared/speechRelay'
import { windowConnectionEventChannel } from './windowConnectionEvents'
import {
  LOCAL_STT_MODELS,
  PROVIDER_STT_MAX_BYTES,
  type ProviderTranscriptionRequest,
  type ProviderTranscriptionResult
} from '../../shared/dictation'
import { LocalModelManager, defaultLocalModelsRoot } from '../localModels/LocalModelManager'
import { NativeTtsSlots } from '../readAloud/NativeTtsSlots'
import { registerMicrophoneIpc } from './microphoneIpc'
import { registerSpeechWorkIpc } from './speechWorkIpc'
import { registerMeetingIpc } from './meetingIpc'
import { kokoroOnnxFile, spawnVoiceEngine, voiceEnginePath } from '../readAloud/voiceEngineProcess'
import type { KokoroFrontEnd } from '../readAloud/kokoroText'
import type { PlatformRequestMethod, PlatformResponse } from '../../shared/platform'
import { WORKFLOW_RUN_METHODS } from '../../shared/workflowRunPlatform'
import { BROWSER_GUI_METHODS } from '../../shared/browser/host'
import { BROWSER_VIEW_CLOSE_METHOD, BROWSER_VIEW_METHODS } from '../../shared/browser/threadView'
import { BROWSER_TAB_REQUEST_METHODS, type BrowserTabRequests } from '../../shared/browser/tabRequests'
import { purgeBotBrowserPartition } from '../browser/botPartitions'
import { BROWSER_SETUP_METHODS } from '../../shared/browser/setup'
import {
  appearanceUsesAcrylic,
  normalizeAppearance,
  threadNotificationChannels,
  type MousseSettings,
  type MousseSettingsUpdate
} from '../../shared/settings'
import { surfaceToWindowBackground } from '../../shared/accentPalette'
import { appearanceSurfaceBase } from '../../shared/themeSurfaces'
import { showCopyMenu, writePngToClipboard } from '../contextMenu'
import { setPageKeyboard } from '../zoomShortcuts'
import { fileFullScreenFor } from '../fileFullScreen'
import { pickExecutable } from './pickExecutable'
import { systemClipboard } from '../clipboard/systemClipboard'
import { discardKeptFile, keepAttachedFile, stageBotAttachment, stageThreadAttachment } from './botAttachments'
import { chooseBrowserViewFiles, readFileUpTo, type BrowserViewFilesDeps } from './browserViewFiles'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expandFolderPath, makeProjectFolder } from './projectFolders'
import { openExternalSafely } from '../safeExternalUrl'
import { createWindowsLanFirewall } from './windowsLanFirewall'
import { dispatchMcpAuthBrowser } from '../mcpAuthBrowser'
import {
  attachWindowStateListeners,
  beginWindowDrag,
  endWindowDrag,
  isWindowZoomed,
  toggleWindowZoom,
  updateWindowDrag,
  type WindowDragPoint
} from '../windowState'
import { applyWindowMaterial, attachWindowFocusListeners, setWindowProfileSettings } from '../windowMaterial'
import {
  SIDE_CHAT_QUESTION_BODY,
  SUBAGENT_QUESTION_BODY,
  automationRunBody,
  bodyWithProject,
  getThreadNotificationPresentation,
  planThreadNotification,
  BotNotificationIndex,
  botNotificationContent,
  botNotificationKind,
  type ThreadNotificationKind,
  type ThreadToastPayload
} from '../notifications/threadNotification'
import { NotificationThreadIndex } from '../notifications/threadNotificationTarget'
import { seenReporter, showsDone } from './threadSeen'
import { playThreadCompletionSound } from '../notifications/completionSound'
import { VoiceChatQuiet } from '../notifications/voiceChatQuiet'
import { AttentionCounts, showAttentionCount } from '../attentionBadge'
import type {
  BrowserBounds,
  CreateScheduledJobInput,
  FileAsset,
  FileEntry,
  FileMediaSource,
  FileText,
  FileGrepResponse,
  FileSearchResponse,
  GitBranchInfo,
  GitBranchOptions,
  GitCheckoutOptions,
  GitCommit,
  GitCommitOptions,
  GitCommitSelection,
  GitIncludeRequest,
  GitRevertRequest,
  GitDiffStats,
  GitStatusSnapshot,
  GitHeadsRequest,
  GitHeadsResult,
  GitContinueResult,
  GitInProgress,
  GitUpstreamCheck,
  GitDeleteBranchOptions,
  GitFetchOptions,
  GitPullOptions,
  GitPushOptions,
  GitScope,
  MainView,
  OrchestratorContextUsageInput,
  OrchestratorSendInput,
  OrchestratorSteerResult,
  PermissionMode,
  ScheduledJobPatch,
  ScheduledSettingsUpdate,
  ScheduledWebhookDeliveryLog,
  ScheduledWebhookGrant,
  ThreadActivitySnapshot,
  Thread,
  ThreadAnsweredAsInput,
  ThreadSearchResponse,
  ThreadActivityState,
  TurnState,
  TurnStateSnapshot,
  QuestionAnswerOutcome,
  PendingUserQuestions,
  ThreadApprovalRequest,
  UserQuestionAnswers, UserQuestionAttachments,
  QueuedMessage,
  QueueEditResult
} from '../../shared/types'
import { isThreadActivityActive, isTurnStoppable } from '../../shared/types'
import { resnapshotTurnState } from '../mms/resnapshotTurnState'
import type { GuiConnectionLog } from '../mms/guiConnectionLog'
import { describeLinkError } from '../mms/guiConnectionLog'
import { QuietTurnWatch } from '../mms/quietTurnWatch'
import { ComputerWait } from '../mms/computerWait'
import { RepeatedFailures, WindowConnectionWait } from '../mms/windowConnectionWait'
import { waitsForComputer, type LocalOnlyRefusal } from '../../shared/bridge/computerErrors'
import { createDevTurnEndDropper } from '../mms/devTurnEndDropper'
import { isQualifiedId, parseQualifiedId, unqualifyId } from '../../shared/threadRef'
import type { UsageHistoryRequest } from '../../shared/usageHistory'
import type { LimitTrendRange } from '../../shared/limitTrends'
import type {
  CreatePullRequestResult,
  PullRequestActionResult,
  PullRequestBaseBranches,
  PullRequestDetail,
  PullRequestDraft,
  PullRequestFormInput,
  PullRequestIdentity,
  PullRequestListItem,
  PullRequestMergeMethod,
  PullRequestPushTarget,
  PullRequestRef,
  PullRequestScope,
  PullRequestWatchMode,
  PullRequestWatchStatus,
  ResolvedPullRequestSummary,
  StartPullRequestThreadInput,
  StartPullRequestThreadResult
} from '../../shared/pullRequests'
import type {
  GitHubCloneRepositoryInput,
  GitHubCreateRepositoryInput
} from '../../shared/github'


export interface GuiIpcServices {
  guiMms: GuiMmsController
  presentation: PresentationState
  /**
   * Presentation cache for window chrome only — not an execution settings authority.
   * settings:get/set always route to the daemon; this mirror is updated from protocol.
   */
  settings: SettingsStore
  browserView: BrowserViewManager
  attachedBrowserHost?: AttachedBrowserHost
  repoRoot: string
  requestAppRestart?: () => Promise<void>
  systemAudio?: SystemAudioHost
  pill?: {
    shortcutStatus?: () => PillShortcutStatus
    getWindow(): Pick<PillWindow, 'window' | 'resize' | 'focusForTyping' | 'notifyHideRefused' | 'recordingStarted' | 'dragStart' | 'dragMove' | 'dragEnd' | 'setShape' | 'setPointerThrough'> | null
    openMousse(): Promise<BrowserWindow | null>
    hide(): Promise<void>
    quit(): void
  }
  /** `<home>/logs/gui-connection.log`: what happened to the windows' updates and each catch-up (#1042). */
  connectionLog?: Pick<GuiConnectionLog, 'write' | 'undeliverable'>
  /**
   * Development only (`MOUSSE_DEV_DROP_TURN_END=1` in an unpackaged build): drops a turn's updates after its first
   * second, to see the catch-up recover by hand.
   */
  devDropTurnEnd?: boolean
  /** What each profile's window last showed, for the next launch to show before the service answers. */
  warmStart?: Pick<WarmStartCache, 'observe' | 'noteProfile' | 'noteProjectIcon' | 'noteAppInfo' | 'view' | 'lastActiveThread' | 'forget'>
}

let activeGuiMms: GuiMmsController | null = null
/** The synchronous `app:warmStartView` read (a sync message has one listener; the last registration answers it). */
let answerWarmStartView: (event: Electron.IpcMainEvent) => void = (event) => { event.returnValue = null }
let warmStartViewListening = false

/** An update main could not hand to a window is followed by a catch-up this long after the first of a burst. */
const UNDELIVERED_CATCH_UP_DELAY_MS = 1_000
/** The catch-up reason for agents or tasks that changed without their list (#3092), and how long a burst is gathered. */
const REGISTRY_OMITTED = 'registry-omitted'
const REGISTRY_OMITTED_DELAY_MS = 1_000

/** One thread's activity, sent alone (preload `threads.onActivityDelta`); `threads:activity` carries every thread's. */
export const THREAD_ACTIVITY_DELTA_CHANNEL = 'threads:activity-delta'
/** What `THREAD_ACTIVITY_DELTA_CHANNEL` carries: `idle` means the thread has no activity to show. */
export interface ThreadActivityDelta {
  threadId: string
  state: ThreadActivityState
}

/**
 * Messages in one page of a long thread's older messages. A turn of agent work is often more than a hundred of them
 * (each tool call is one), so the service's default of 100 brought less than a turn per page. The service also caps a
 * page's bytes, and takes at most 500.
 */
const EARLIER_PAGE_MESSAGES = 300

/**
 * The renderer feature bridge is deliberately smaller than the legacy GUI IPC
 * surface. New profile-scoped feature clients may only invoke registrations
 * owned by the platform domain layer through this list.
 */
export const PLATFORM_REQUEST_METHODS: ReadonlySet<PlatformRequestMethod> = new Set([
  ...CHAT_METHODS,
  ...GROUP_CHAT_METHODS,
  ...GROUP_EDIT_METHODS,
  ...GROUP_SERVER_METHODS,
  ...GROUP_TRANSFER_METHODS,
  ...GROUP_BOT_BINDING_METHODS,
  'groups.capabilities',
  // Cross-member bots in Group info; MMS still checks what the child advertised (Rule 7).
  'groups.bots.prepare',
  'groups.bots.register',
  'groups.bots.approve',
  'groups.bots.pending',
  'groups.bots.remove',
  'groups.watch',
  'groups.unwatch',
  ...HOSTED_GROUP_METHODS,
  ...CHAT_RESOURCE_METHODS,
  ...CHAT_NETWORK_METHODS,
  ...NET_LOCAL_METHODS,
  ...NET_ENGINE_LOCAL_METHODS,
  ...ROLLOUT_METHOD_LIST,
  ...BRIDGE_HUB_LOCAL_METHODS,
  ...BRIDGE_ACTIVITY_METHODS,
  ...BRIDGE_LISTS_METHODS,
  ...SPACES_LOCAL_METHODS,
  ...BOTS_LOCAL_METHODS,
  ...BOTS_PERSONAL_V2_METHODS,
  ...BOTS_ELSEWHERE_METHODS,
  ...BOT_MARK_METHODS,
  ...BOTS_WORK_METHODS,
  ...BOT_DEVICE_METHODS,
  BOT_OFFERS_SWITCH_METHOD,
  ...BOT_OFFER_METHODS,
  ...BOT_GRANT_METHODS,
  ...BOTS_BROWSER_METHODS,
  ...AUTOMATIONS_METHODS,
  ...SECRET_METHODS,
  ...COMPUTER_USE_METHODS,
  ...SOURCE_CONTROL_METHODS,
  'projects.setSettings',
  'projects.quickActions',
  'quickActions.get',
  'quickActions.change',
  'projects.open',
  ...REMOTE_DEVICES_METHODS,
  ...BUG_REPORT_METHODS,
  ...SPACE_ARCHIVE_METHODS,
  ...SPEECH_HOST_METHODS,
  ...SPEECH_REMOTE_METHODS,
  ...BROWSER_TAB_REQUEST_METHODS,
  ...BROWSER_GUI_METHODS,
  ...BROWSER_VIEW_METHODS,
  BROWSER_VIEW_CLOSE_METHOD,
  ...BROWSER_SETUP_METHODS,
  ...WORKFLOW_RUN_METHODS,
  'workflows.list', 'workflows.get', 'workflows.getRevision', 'workflows.create',
  'workflows.saveDraft', 'workflows.publish', 'workflows.archive', 'workflows.unarchive',
  'workflows.duplicate', 'workflows.importBundle', 'workflows.exportBundle',
  'workflows.validate', 'workflows.listRevisions', 'workflows.restoreRevision',
  'agentDefinitions.list', 'agentDefinitions.get', 'agentDefinitions.create',
  'agentDefinitions.saveDraft', 'agentDefinitions.publish', 'agentDefinitions.archive', 'agentDefinitions.unarchive',
  'agentDefinitions.duplicate', 'agentDefinitions.importBundle',
  'agentDefinitions.exportBundle', 'agentDefinitions.validate', 'agentDefinitions.tryRun',
  'agentDefinitions.tryRunPending', 'agentDefinitions.tryRunAnswer',
  'integrations.snapshot',
  'chatReferences.resolve',
  'refs.threadLink', 'refs.openThread',
  'skills.create', 'skills.update', 'skills.editor', 'skills.enable', 'skills.archive',
  'skills.importPackage', 'skills.exportPackage',
  'mcp.create', 'mcp.update', 'mcp.read', 'mcp.enable', 'mcp.delete',
  'mcp.testConnection', 'mcp.beginAuth', 'mcp.cancelAuth', 'mcp.revokeAuth',
  'orchestrator.sendAccepted', 'computers.threadFiles', 'runs.resumeNow', 'runs.cancelPause', 'threads.goal', 'threads.setHidden', 'threads.chainHold',
  'threads.dismissArchiveKept',
  'ownerAddress.set', 'ownerAddress.shown'
])

class PlatformRequestError extends AppError {
  constructor(code: string, message: string, details?: unknown) {
    super({ code, message, details, errorInfo: { category: 'invalid', retryable: false } })
    this.name = 'PlatformRequestError'
  }
}


/** The shortcut overrides of each window's bound profile, by the window's webContents id. */
const shortcutsByWindow = new Map<number, ShortcutOverrides>()

/** What the window's before-input gate reads: undefined until the window's settings have arrived. */
export function getWindowShortcuts(senderId: number): ShortcutOverrides | undefined {
  return shortcutsByWindow.get(senderId)
}

/**
 * A call to another computer that was not confirmed ("outcome_uncertain") leaves what a window shows
 * possibly out of date. Set once handlers are registered: reads the thread in view again.
 */
let refreshAfterUncertain: ((node: string) => void) | undefined
/** Display changes are watched once per process, however often the handlers are registered. */
let displaysWatched = false

function noteUncertainOutcome(error: unknown): void {
  if (!error || typeof error !== 'object') return
  const { code, details } = error as { code?: unknown; details?: { node?: unknown } }
  if (code === 'outcome_uncertain' && typeof details?.node === 'string') refreshAfterUncertain?.(details.node)
}

/**
 * Electron passes only the message of a thrown error to the window. A refusal about uncommitted changes is
 * returned instead, with its details, so the window can name the files and offer Discard.
 */
async function withPendingChangesFailure<T>(run: () => Promise<T>): Promise<T | { pendingChangesError: AppErrorShape }> {
  try {
    return await run()
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (!(PENDING_CHANGES_ERROR_CODES as readonly string[]).includes(code)) throw error
    return { pendingChangesError: serializeAppError(guiChatRequestError(error)) }
  }
}

/**
 * A known error as the window receives it (`shared/ipcFailure.ts`): a refusal of the background service, a domain
 * error or an `AppError` keeps its code, message and details. Any other error is thrown on as it is: Electron passes
 * only its message, and its code (a Node one, such as `ENOENT`) says nothing a window may act on.
 */
function windowFailure(error: unknown): IpcFailure | undefined {
  if (error instanceof MmsProtocolError || error instanceof AppError) return ipcFailure(serializeAppError(error))
  if (error instanceof DomainRpcError) return ipcFailure(serializeAppError({ code: error.code, message: error.message, details: error.details }))
  return undefined
}

function registerHandler(
  channel: string,
  handler: Parameters<typeof ipcMain.handle>[1]
): void {
  ipcMain.removeHandler(channel)
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      if (!activeGuiMms) return await handler(event, ...args)
      return await activeGuiMms.runWithSender(event.sender, () => handler(event, ...args))
    } catch (error) {
      noteUncertainOutcome(error)
      const failure = windowFailure(error)
      if (failure) return failure
      throw error
    }
  })
}

/**
 * `params` with the thread a call is about, when the window named one. The daemon routes a call
 * about a thread on another computer by it and ignores it for a thread of this one.
 */
/** An activity event the service marked as a turn a person stopped (theirs, or the one that launched it). */
function stoppedByPerson(data: unknown): boolean {
  return (data as { stoppedByPerson?: unknown } | null)?.stoppedByPerson === true
}

/** A secret request that just opened in a thread (`secrets.requests.changed` with `opened`). */
export function isSecretRequestOpened(event: { type: string; data?: unknown }): boolean {
  return event.type === 'secrets.requests.changed' && (event.data as { opened?: unknown } | null)?.opened === true
}

/**
 * An activity or question event the service marked as a wait the bot that started the thread answers: no one is
 * pinged for it (the card still shows in the thread).
 */
export function supervisedWait(data: unknown): boolean {
  return (data as { supervised?: unknown } | null)?.supervised === true
}

/** The bot a window's bot-terminal call names, and the computer it runs on when it is not this one (`BotTerminalRef`). */
function botTerminalRef(ref: unknown): BotTerminalRef {
  const value = ref as Partial<BotTerminalRef> | null
  if (!value || typeof value.botId !== 'string' || !value.botId || value.botId.length > 64) throw new Error('Invalid bot terminal')
  if (value.node !== undefined && (typeof value.node !== 'string' || !value.node || value.node.length > 256)) throw new Error('Invalid terminal computer')
  return { botId: value.botId, ...(value.node ? { node: value.node } : {}) }
}

function withThreadId<T extends object>(params: T, threadId: unknown): T & { threadId?: string } {
  return typeof threadId === 'string' && threadId.length > 0 ? { ...params, threadId } : params
}

/** `params` with the project a call is about, when the window named one; routed like `withThreadId`. */
function withProjectId<T extends object>(params: T, projectId: unknown): T & { projectId?: string } {
  return typeof projectId === 'string' && projectId.length > 0 ? { ...params, projectId } : params
}

/** The protocol code of a failed daemon request, without its message or details. */
function errorCodeOf(error: unknown): string {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : 'unknown'
}

function registerStorageHandler(channel: string, handler: Parameters<typeof ipcMain.handle>[1]): void {
  registerHandler(channel, async (event, ...args) => {
    try { return { ok: true, value: await handler(event, ...args) } }
    catch (cause) {
      noteUncertainOutcome(cause)
      const descriptor = cause instanceof MmsProtocolError
        ? knownAppError({ code: cause.code, message: cause.message, details: cause.details, errorInfo: cause.errorInfo })
        : normalizeAppError(cause, 'storage_request_failed')
      console.error('GUI storage request failed', errorDiagnostic(descriptor, channel))
      return { ok: false, error: serializeAppError(descriptor) }
    }
  })
}

function applyWindowAccentBackground(
  win: BrowserWindow | null | undefined,
  settings: MousseSettings
): void {
  if (!win || win.isDestroyed()) return
  setWindowProfileSettings(win, settings)
  const appearance = normalizeAppearance(settings.appearance)
  const surfaceBase = appearanceSurfaceBase(appearance, nativeTheme?.shouldUseDarkColors ?? true)
  win.setBackgroundColor(
    surfaceToWindowBackground(surfaceBase, process.platform === 'linux' || appearanceUsesAcrylic(appearance) ? 0 : 1)
  )
}

function normalizeSendContent(request: OrchestratorSendInput): {
  content: string
  requestId?: string
  mode?: unknown
  images?: unknown
  files?: unknown[]
  conversationBranchId?: string
  expect?: unknown
  continuationOfRunId?: string
  acknowledgeUncertain?: boolean
  await?: 'ack'
  steer?: boolean
  steerRunId?: string
  spoken?: true
} {
  if (typeof request === 'string') return { content: request }
  return {
    content: request.content,
    requestId: request.requestId,
    ...(request.await === 'ack' ? { await: 'ack' as const } : {}),
    ...(typeof request.conversationBranchId === 'string' ? { conversationBranchId: request.conversationBranchId } : {}),
    ...(typeof request.continuationOfRunId === 'string' && request.continuationOfRunId
      ? { continuationOfRunId: request.continuationOfRunId, ...(request.acknowledgeUncertain === true ? { acknowledgeUncertain: true } : {}) }
      : {}),
    ...(request.expect && typeof request.expect === 'object' ? { expect: request.expect } : {}),
    ...(request.steer === true ? { steer: true, ...(typeof request.steerRunId === 'string' ? { steerRunId: request.steerRunId } : {}) } : {}),
    ...(request.spoken === true ? { spoken: true } : {}),
    mode: request.mode,
    images: request.images,
    ...(Array.isArray(request.files) && request.files.length ? { files: request.files } : {})
  }
}

/** The files a send carries to a thread on another computer (`OrchestratorSendRequest.files`); a thread here takes none. */
function routedSendFiles(threadId: string, files: unknown[] | undefined): { files?: unknown[] } {
  return files && isQualifiedId(threadId) ? { files } : {}
}

/** The daemon's parameters for a pull request action: its folder, originating thread and the branch it is bound to. */
function pullRequestScopeParams(scope: PullRequestScope | undefined): Record<string, string> {
  return {
    ...(typeof scope?.threadId === 'string' ? { threadId: scope.threadId } : {}),
    ...(typeof scope?.projectId === 'string' ? { projectId: scope.projectId } : {}),
    ...(typeof scope?.originThreadId === 'string' ? { originThreadId: scope.originThreadId } : {}),
    ...(typeof scope?.branch === 'string' ? { expectedBranch: scope.branch } : {})
  }
}

/** A renderer's object argument, or none (the daemon validates every field). */
function objectParams(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** The provider calls a window may send to another computer, and the field of the answer it returns (`.`: all of it). */
export const REMOTE_PROVIDER_RESULTS: Readonly<Record<string, string>> = Object.freeze({
  'providers.snapshots': 'snapshots',
  'providers.events': '.',
  'providers.catalog.addOptions': 'options',
  'providers.registry.search': 'agents',
  'providers.instances.add': 'snapshot',
  'providers.instances.setSecret': 'snapshot',
  'providers.instances.remove': '.',
  'providers.instances.configure': 'snapshot',
  'providers.instances.setEnabled': 'snapshot',
  'providers.instances.install': 'operation',
  'providers.instances.removeInstall': 'result',
  'providers.instances.cancelInstall': 'cancelled',
  'providers.instances.update': 'operation',
  'providers.instances.signIn': 'operation',
  'providers.instances.respondSignIn': 'ok',
  'providers.instances.signOut': 'snapshot',
  'providers.instances.recheck': 'snapshot',
  'providers.instances.refreshModels': 'snapshot',
  'providers.instances.refreshAllModels': 'results',
  'providers.instances.setModelPrefs': 'snapshot',
  'providers.instances.modelRoute': 'route',
  'providers.instances.setModelRoute': 'route',
  'providers.instances.addPreview': '.',
  'providers.local.detect': 'rows',
  'providers.local.connect': '.',
  'providers.local.setModel': 'ok',
  'providers.local.checkTools': '.'
})

export function registerGuiIpc(
  services: GuiIpcServices,
  windows: WindowRoles
): { syncDaemonTurnSnapshot: (snap: unknown) => void } {
  const {
    guiMms,
    presentation,
    settings,
    browserView,
    repoRoot,
    warmStart
  } = services
  const getMainWindow = (): BrowserWindow | null => windows.getMain()
  /**
   * A device asks in on an open invitation no dialog shows: a notification, once per request across every window. A
   * click brings up a window of that profile (or the main one, which switches to it) at that request's row.
   */
  const inviteAskWindows = new Set<number>()
  const inviteAsks = createInviteAskNotices((target, name) => {
    if (!Notification.isSupported()) return
    try {
      const notification = new Notification({ title: `${name || 'A device'} wants to join`, body: 'Allow it in Settings → Devices.' })
      notification.on('click', () => {
        const ofProfile = BrowserWindow.getAllWindows().filter((win) =>
          !win.isDestroyed() && windows.roleOf(win) !== 'pill' &&
          guiMms.getWindowBindingForSender(win.webContents.id)?.profileId === target.profileId)
        const main = getMainWindow()
        const win = ofProfile.find((item) => item === main) ?? ofProfile[0] ?? main
        if (!win || win.isDestroyed()) return
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        win.webContents.send(INVITE_ASK_IPC.open, target)
      })
      notification.show()
    } catch {
      // A notification is a convenience: Active invites still shows the request.
    }
  })
  activeGuiMms = guiMms
  registerLinuxWindowResizeIpc(getMainWindow)
  registerAppletIpc(registerHandler, guiMms, () => [getMainWindow()])
  registerMemoryDiagnosticsIpc(registerHandler, guiMms, { acrylic: () => appearanceUsesAcrylic(normalizeAppearance(settings.get().appearance)) })

  const browserHost = (event: Electron.IpcMainInvokeEvent): AttachedBrowserHost => {
    if (event.senderFrame !== event.sender.mainFrame || !services.attachedBrowserHost) throw new Error('In-app browser automation is unavailable')
    return services.attachedBrowserHost
  }
  registerHandler('browser:register-tab', async (event, raw: unknown) => {
    const input = domainObject(raw, ['localTabId', 'webContentsId', 'threadId', 'openRequestId', 'agentOpened'])
    return browserHost(event).registerTab(event.sender, input as unknown as Parameters<AttachedBrowserHost['registerTab']>[1])
  })
  registerHandler('browser:select-tab', async (event, raw: unknown) => {
    const input = domainObject(raw, ['localTabId', 'threadId'])
    return browserHost(event).selectTab(event.sender, input.localTabId as string, input.threadId as string)
  })
  registerHandler('browser:resume-agent', async (event, localTabId: unknown) => browserHost(event).resumeAgent(event.sender, localTabId as string))
  registerHandler('browser:user-activity', async (event, raw: unknown) => {
    const input = domainObject(raw, ['localTabId', 'kind', 'pin'])
    browserHost(event).reportActivity(event.sender, input as unknown as Parameters<AttachedBrowserHost['reportActivity']>[1])
  })
  registerHandler('browser:tab-owner', async (event, raw: unknown) => {
    const input = domainObject(raw, ['localTabId', 'threadId'])
    browserHost(event).setTabOwner(event.sender, input.localTabId as string, input.threadId === null ? null : input.threadId as string)
  })
  registerHandler('browser:bot-tab', async (event, raw: unknown) => {
    const input = domainObject(raw, ['localTabId', 'blank', 'kept'])
    await browserHost(event).setBotTab(event.sender, input.localTabId as string, { ...(input.blank === undefined ? {} : { blank: input.blank as boolean }), ...(input.kept === undefined ? {} : { kept: input.kept as boolean }) })
  })
  registerHandler('browser:capture-tab', async (event, localTabId: unknown) => browserHost(event).captureTab(event.sender, localTabId as string))

  // Bot names seen in the Bot UI's replies, and the bot rows already announced, for bot notifications.
  const botNotifications = new BotNotificationIndex()
  async function sendWithSpokenHint<T>(
    method: 'orchestrator.send' | 'queue.enqueue' | 'bots.chat.send',
    params: Record<string, unknown>,
    spoken?: true
  ): Promise<T> {
    if (!spoken) return guiMms.request<T>(method, params)
    try {
      // A thread or bot on another computer takes it too; one whose Mousse is older is sent the message without it.
      return await guiMms.request<T>(method, { ...params, spoken })
    } catch (error) {
      // Older daemons reject the field before admission. Retry that refusal with the same request ID.
      const [code, message] = method === 'bots.chat.send'
        ? ['unknown_field', 'Unexpected field: spoken']
        : ['invalid_params', 'spoken is not allowed']
      if (!(error instanceof MmsProtocolError) || error.code !== code || error.message !== message) throw error
      return guiMms.request<T>(method, params)
    }
  }

  const BOT_NAMED_REPLIES = new Set(['bots.personal.list', 'bots.create', 'bots.get', 'bots.update', 'bots.personal.pause', 'bots.personal.resume'])
  registerHandler('platform:request', async (event, request: unknown): Promise<PlatformResponse<unknown>> => {
    try {
      if (!request || typeof request !== 'object' || Array.isArray(request)) {
        throw new PlatformRequestError('platform_invalid_request', 'Expected a platform request object')
      }
      const requestObject = request as Record<string, unknown>
      if (Object.keys(requestObject).some((key) => key !== 'method' && key !== 'params')) {
        throw new PlatformRequestError('platform_invalid_request', 'Unexpected platform request field')
      }
      const method = requestObject.method
      if (typeof method !== 'string' || !PLATFORM_REQUEST_METHODS.has(method as PlatformRequestMethod)) {
        throw new PlatformRequestError('platform_method_not_allowed', 'Platform method is not allowlisted', { method })
      }
      const params = requestObject.params
      let encoded: string
      try { encoded = JSON.stringify(params ?? null) } catch {
        throw new PlatformRequestError('platform_invalid_params', 'Platform parameters must be JSON')
      }
      if (Buffer.byteLength(encoded, 'utf8') > 512 * 1024) {
        throw new PlatformRequestError('platform_params_too_large', 'Platform parameters exceed the size limit')
      }
      const botSend = method === 'bots.chat.send' ? params as Record<string, unknown> | undefined : undefined
      let value: unknown
      if (botSend?.spoken === true && typeof botSend.botId === 'string') {
        const { spoken, ...body } = botSend
        value = await sendWithSpokenHint('bots.chat.send', body, spoken)
      } else {
        value = await guiMms.request(method, params)
      }
      if (BOT_NAMED_REPLIES.has(method)) {
        const profileId = guiMms.getWindowBindingForSender(event.sender.id)?.profileId
        if (profileId) botNotifications.note(profileId, value)
      }
      return {
        ok: true,
        value: method === 'chatReferences.resolve'
          ? (value as { reference: unknown }).reference
          : value
      }
    } catch (error) {
      const method = (request as { method?: unknown } | null)?.method
      const descriptor = guiPlatformRequestError(error, typeof method === 'string' ? method : undefined)
      // A profile without a Spaces client is a normal result of opening Chats.
      if (method !== 'groups.list') console.error('GUI platform request failed', errorDiagnostic(descriptor, 'platform.call'))
      return { ok: false, error: serializeAppError(descriptor) }
    }
  })

  // Presentation (thread selection, activity and pending question ownership)
  // is window-local. The daemon binding is captured by GuiMmsController from
  // the trusted sender; this map keeps the corresponding chrome state from
  // repainting another profile's window.
  const windowPresentations = new Map<number, PresentationState>()
  const windowSettings = new Map<number, MousseSettings>()
  // The application menu and the key gate show the shortcuts of the profile this window is bound to.
  const rememberWindowSettings = (senderId: number, next: MousseSettings, updateMenu = true): void => {
    windowSettings.set(senderId, next)
    shortcutsByWindow.set(senderId, next.shortcuts ?? {})
    if (updateMenu) refreshApplicationMenu(next.shortcuts)
  }
  const currentPresentation = (): PresentationState => {
    const senderId = guiMms.getCurrentSenderId()
    if (senderId === null) return presentation
    let state = windowPresentations.get(senderId)
    if (!state) {
      state = new PresentationState()
      windowPresentations.set(senderId, state)
    }
    return state
  }
  const presentationForSender = (senderId: number): PresentationState => {
    let state = windowPresentations.get(senderId)
    if (!state) {
      state = new PresentationState()
      windowPresentations.set(senderId, state)
    }
    return state
  }
  const pillPresentations = new WeakMap<BrowserWindow, PresentationState>()
  const pillPresentation = (win: BrowserWindow): PresentationState => {
    let state = pillPresentations.get(win)
    if (!state) {
      state = new PresentationState()
      pillPresentations.set(win, state)
    }
    return state
  }
  /** The bot whose chat the pill's voice chat talks in (`pill:followBot`), per pill window. */
  const pillFollowedBots = new WeakMap<BrowserWindow, PillFollowedBot>()
  const isPillSender = (senderId: number): boolean => {
    const win = windowBySender(senderId)
    return !!win && windows.roleOf(win) === 'pill'
  }
  const requirePill = (senderId: number) => {
    const pill = services.pill?.getWindow()
    if (!pill || pill.window.isDestroyed() || pill.window.webContents.id !== senderId ||
        windows.roleOf(pill.window) !== 'pill') {
      throw new Error('This action is only available in the pill.')
    }
    return pill
  }
  const threadIdFromPill = (threadId: unknown): string => {
    if (typeof threadId !== 'string' || !threadId.trim()) throw new Error('Choose a thread first.')
    return threadId
  }
  registerHandler('pill:shortcutStatus', (): PillShortcutStatus =>
    services.pill?.shortcutStatus?.() ?? { waylandFallback: false, bindings: {} })
  registerHandler('pill:resize', (event, size: PillSizeRequest) => {
    const pill = requirePill(event.sender.id)
    if (!size || !['bead', 'composer', 'toast', 'menu'].includes(size.layout) ||
        ![size.width, size.height, size.beadSize].every((value) => Number.isSafeInteger(value) && value > 0) ||
        size.beadSize > Math.min(size.width, size.height)) {
      throw new Error('The pill needs a valid content size.')
    }
    return pill.resize(size)
  })
  // A drag of the bot's face: the page says when it starts, where the pointer goes on screen, and when it ends.
  const pointerOf = (pointer: unknown): { x: number; y: number } => {
    const { x, y } = (pointer ?? {}) as { x?: unknown; y?: unknown }
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('The pill needs the pointer\'s screen point.')
    }
    return { x, y }
  }
  registerHandler('pill:dragStart', (event, pointer: unknown) => requirePill(event.sender.id).dragStart(pointerOf(pointer)))
  registerHandler('pill:dragMove', (event, pointer: unknown) => requirePill(event.sender.id).dragMove(pointerOf(pointer)))
  registerHandler('pill:dragEnd', (event) => requirePill(event.sender.id).dragEnd())
  registerHandler('pill:setShape', (event, rects: unknown) => {
    const pill = requirePill(event.sender.id)
    const valid = Array.isArray(rects) && rects.length <= 32 && rects.every((rect) => {
      const { x, y, width, height } = (rect ?? {}) as Record<string, unknown>
      return [x, y, width, height].every((value) => typeof value === 'number' && Number.isFinite(value)) &&
        (width as number) >= 0 && (height as number) >= 0
    })
    if (!valid) throw new Error('The pill needs up to 32 rectangles for its shape.')
    pill.setShape((rects as PillShapeRect[]).map(({ x, y, width, height }) => ({ x, y, width, height })))
  })
  registerHandler('pill:setPointerThrough', (event, through: unknown) => {
    if (typeof through !== 'boolean') throw new Error('The pill needs to say whether clicks go through it.')
    requirePill(event.sender.id).setPointerThrough(through)
  })
  let pillDeliveriesInFlight = 0
  const deliverWithoutFocusing = async <T>(pill: ReturnType<typeof requirePill>, deliver: () => Promise<T>): Promise<T> => {
    pillDeliveriesInFlight += 1
    try {
      if (pill.window.isFocused()) pill.focusForTyping(false)
      return await deliver()
    } finally {
      pillDeliveriesInFlight -= 1
    }
  }
  registerHandler('pill:focusForTyping', (event, typing: boolean) => {
    const pill = requirePill(event.sender.id)
    if (typing === true && pillDeliveriesInFlight > 0) return false
    return pill.focusForTyping(typing === true)
  })
  const pillUndo = new WeakMap<BrowserWindow, UndoHandle>()
  registerHandler('pill:deliverText', async (event, text: unknown): Promise<PasteResult> => {
    const pill = requirePill(event.sender.id)
    if (typeof text !== 'string') throw new Error('Dictation text must be a string.')
    if (!text) return pasteText(text)
    const result = await deliverWithoutFocusing(pill, () => pasteText(text))
    if (result.status === 'sent') pillUndo.set(pill.window, result.undo)
    else if (result.status !== 'empty') pillUndo.delete(pill.window)
    return result
  })
  registerHandler('pill:undoDelivery', (event): Promise<UndoResult> | UndoResult => {
    const pill = requirePill(event.sender.id)
    const undo = pillUndo.get(pill.window)
    if (!undo) return { status: 'refused', reason: 'expired-undo' }
    return deliverWithoutFocusing(pill, () => undoPaste(undo))
  })
  registerHandler('pill:openInputPermissionSettings', async (event): Promise<boolean> => {
    requirePill(event.sender.id)
    if (process.platform !== 'darwin') return false
    await shell.openExternal(ACCESSIBILITY_SETTINGS_URL)
    return true
  })
  registerHandler('pill:setCurrentThread', (event, threadId: unknown) => {
    const pill = requirePill(event.sender.id)
    pillPresentation(pill.window).setActiveThreadId(threadId === null ? null : threadIdFromPill(threadId))
  })
  registerHandler('pill:followBot', (event, target: unknown) => {
    const pill = requirePill(event.sender.id)
    const { botId, homeThreadId } = (target ?? {}) as { botId?: unknown; homeThreadId?: unknown }
    if (target === null) pillFollowedBots.delete(pill.window)
    else if (typeof botId === 'string' && botId) {
      pillFollowedBots.set(pill.window, { botId, ...(typeof homeThreadId === 'string' && homeThreadId ? { homeThreadId } : {}) })
    } else throw new Error('Choose a bot first.')
  })
  registerHandler('pill:openBot', async (event, botId: unknown) => {
    requirePill(event.sender.id)
    if (typeof botId !== 'string' || !botId) throw new Error('Choose a bot first.')
    const win = await services.pill?.openMousse()
    if (!win || win.isDestroyed()) throw new Error('The main Mousse window could not open.')
    const mainProfile = guiMms.getWindowBindingForSender(win.webContents.id)?.profileId
    const pillProfile = guiMms.getWindowBindingForSender(event.sender.id)?.profileId
    if (mainProfile && pillProfile && mainProfile !== pillProfile) {
      throw new Error("Switch the main Mousse window to the pill's profile to open this bot.")
    }
    win.webContents.send('notifications:openBot', botId)
  })
  registerHandler('pill:openThread', async (event, requestedId: unknown) => {
    requirePill(event.sender.id)
    const threadId = threadIdFromPill(requestedId)
    const win = await services.pill?.openMousse()
    if (!win || win.isDestroyed()) throw new Error('The main Mousse window could not open.')
    const mainProfile = guiMms.getWindowBindingForSender(win.webContents.id)?.profileId
    const pillProfile = guiMms.getWindowBindingForSender(event.sender.id)?.profileId
    if (mainProfile && pillProfile && mainProfile !== pillProfile) {
      throw new Error("Switch the main Mousse window to the pill's profile to open this thread.")
    }
    win.webContents.send('app:openThread', threadId)
  })
  registerHandler('pill:openMousse', async (event) => {
    requirePill(event.sender.id)
    await services.pill?.openMousse()
  })
  registerHandler('pill:hide', async (event) => {
    const pill = requirePill(event.sender.id)
    try {
      await services.pill?.hide()
    } catch (error) {
      if (!(error instanceof MmsProtocolError) || error.code !== 'meeting_recording') throw error
      pill.notifyHideRefused()
    }
  })
  registerHandler('pill:quit', (event) => {
    requirePill(event.sender.id)
    services.pill?.quit()
  })

  // Thread rows the main process has seen, so a notification knows whether its thread is a subagent.
  const notificationThreads = new NotificationThreadIndex()
  // One microphone use at a time, across windows and profiles. A voice chat's claim also says which conversation it talks
  // in, so that conversation's replies, which it speaks, do not alert as well.
  const microphones = registerMicrophoneIpc(registerHandler)
  // A window doing speech work for another device keeps normal priority while it works, even when hidden.
  registerSpeechWorkIpc(registerHandler)
  const voiceChatQuiet = new VoiceChatQuiet(() => {
    const running = microphones.voiceChat()
    if (!running || running.owner.isDestroyed()) return undefined
    const profileId = guiMms.getWindowBindingForSender(running.owner.id)?.profileId ?? currentProfileKey()
    return { session: running.session, profileId, conversation: running.conversation }
  })
  // How many threads need the person in each window, for the dock or taskbar badge.
  const attentionCounts = new AttentionCounts()
  // Done is "finished, and you haven't seen it": a window that opens a thread, or shows it in focus, clears it everywhere.
  const reportSeen = seenReporter((senderId, threadId) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.id === senderId)
    if (!win || win.isDestroyed()) return Promise.resolve()
    return guiMms.runWithSender(win.webContents, () => guiMms.request('threads.markSeen', { threadId }))
  })
  const reportSeenIfDone = (win: BrowserWindow): void => {
    const senderId = win.webContents.id
    const binding = guiMms.getWindowBindingForSender(senderId)
    const shownId = binding ? windowPresentations.get(senderId)?.getActiveThreadId() : null
    if (!binding || !shownId || !win.isFocused()) return
    if (showsDone(activityTrackerFor(binding.profileId).getSnapshot(), shownId, (id) => notificationThreads.listedAs(binding.profileId, id))) reportSeen(senderId, shownId)
  }
  app.on('browser-window-focus', (_event, win) => reportSeenIfDone(win))

  const broadcast = (channel: string, data: unknown, profileId?: string): void => {
    const senderId = guiMms.getCurrentSenderId()
    const senderProfile = senderId === null ? undefined : guiMms.getWindowBindingForSender(senderId)?.profileId
    // IPC handlers run inside GuiMmsController's trusted sender context. Use
    // that binding as the default for personal replies; daemon events supply
    // activeEventProfileId instead. Installation-wide listeners remain global.
    const targetProfileId = profileId ?? activeEventProfileId ?? senderProfile
    if (channel === 'threads:updated') notificationThreads.note(targetProfileId ?? currentProfileKey(), data)
    if (channel === 'threads:row') notificationThreads.noteRow(targetProfileId ?? currentProfileKey(), data)
    if (channel === 'projects:updated') notificationThreads.noteProjects(targetProfileId ?? currentProfileKey(), data)
    warmStart?.observe(targetProfileId, channel, data)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && windows.roleOf(win) !== 'pill') {
        if (targetProfileId) {
          const binding = guiMms.getWindowBindingForSender(win.webContents.id)
          if (!binding || binding.profileId !== targetProfileId) continue
        }
        win.webContents.send(channel, data)
      }
    }
  }

  const notifyThread = (
    threadId: string,
    kind: ThreadNotificationKind,
    activeThreadId: string | null,
    targetWindow = getMainWindow(),
    profileSettings = settings.get(),
    profileId = currentProfileKey()
  ): void => {
    // Subagents are quiet; one that asks a question is announced under its parent's name. A thread a bot keeps out of
    // the sidebar is quiet too, unless the person chose to hear about bot threads.
    const about = notificationThreads.resolve(profileId, threadId, kind, profileSettings.notifications?.botThreads === true)
    if (!about) return
    const win = targetWindow
    const voice = voiceChatQuiet.decide({ profileId, threadIds: [threadId, about.threadId] }, kind)
    if (voice !== 'alert') {
      // Voice chat spoke this reply: the person heard it, so it is seen, and its Done marker does not count as unread.
      if (voice === 'spoken' && win && !win.isDestroyed()) reportSeen(win.webContents.id, about.threadId)
      return
    }
    const content = getThreadNotificationPresentation(kind, profileSettings)
    const isFocused = win?.isFocused() ?? false
    const viewingThread = activeThreadId === about.threadId || (about.viaThreadId !== undefined && activeThreadId === about.viaThreadId)
    const plan = planThreadNotification(threadNotificationChannels(profileSettings.notifications, kind), {
      windowFocused: isFocused,
      viewingThread,
      systemSupported: Notification.isSupported()
    })
    if (plan.toast && win && !win.isDestroyed()) {
      const threadName = about.threadName ?? about.parentName
      const payload: ThreadToastPayload = {
        threadId: about.threadId,
        kind,
        ...(threadName ? { threadName } : {}),
        ...(about.projectName ? { projectName: about.projectName } : {}),
        ...(about.sideChat ? { sideChat: true } : about.viaThreadId ? { subagent: true } : {})
      }
      win.webContents.send('notifications:threadToast', payload)
    }
    if (!plan.system) {
      // No banner carries the sound (the thread is on screen, a toast says it, or banners are off),
      // so play the platform sound itself; the default alert beep is too harsh.
      if (plan.playSound) playThreadCompletionSound()
      return
    }
    const useWindowsCompletionSound = process.platform === 'win32' && !content.silent
    // The thread's name, and its project in the body: two projects can each have a "Fix tests" thread.
    const notification = new Notification({
      title: about.threadName ?? about.parentName ?? 'Mousse',
      ...content,
      body: bodyWithProject(about.sideChat ? SIDE_CHAT_QUESTION_BODY : about.viaThreadId ? SUBAGENT_QUESTION_BODY : content.body, about.projectName),
      // Unpackaged Windows Electron notifications do not reliably play their toast
      // sound. Play Mousse's softer completion chime below and avoid a double sound.
      silent: useWindowsCompletionSound ? true : content.silent
    })
    notification.on('click', () => {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
        // Open the thread the banner is about; the window selects it as if its row were clicked.
        win.webContents.send('app:openThread', about.threadId)
      }
    })
    notification.show()
    if (useWindowsCompletionSound) playThreadCompletionSound()
  }

  /**
   * An automation's run ended (`scheduled.runEnded`). It notifies only when its Tell me lets it (the daemon decides),
   * through the person's choices for a finished thread, or for a question when the run failed. A click opens its thread.
   */
  const notifyAutomationRun = (data: unknown, win: BrowserWindow, activeThreadId: string | null, profileSettings: MousseSettings): void => {
    const run = (data ?? {}) as Partial<ScheduledRunEnded>
    if (run.notify !== true || typeof run.jobName !== 'string' || typeof run.outcome !== 'string') return
    const kind: ThreadNotificationKind = run.outcome === 'failed' || run.outcome === 'incomplete' ? 'idle' : 'completed'
    const channels = threadNotificationChannels(profileSettings.notifications, kind)
    const plan = planThreadNotification({ ...channels, toast: false }, {
      windowFocused: win.isFocused(),
      viewingThread: Boolean(run.threadId && activeThreadId === run.threadId),
      systemSupported: Notification.isSupported()
    })
    if (!plan.system) {
      if (plan.playSound) playThreadCompletionSound()
      return
    }
    const content = getThreadNotificationPresentation(kind, profileSettings)
    const useWindowsCompletionSound = process.platform === 'win32' && !content.silent
    const notification = new Notification({
      ...content,
      title: run.jobName,
      body: automationRunBody(run.outcome, run.error, { ...(run.level ? { level: run.level } : {}), ...(run.summary ? { summary: run.summary } : {}) }),
      silent: useWindowsCompletionSound ? true : content.silent
    })
    notification.on('click', () => {
      if (win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      if (run.threadId) win.webContents.send('app:openThread', run.threadId)
    })
    notification.show()
    if (useWindowsCompletionSound) playThreadCompletionSound()
  }

  // The bot whose chat each window shows, so that bot's rows only sound while it is on screen.
  const viewedBots = new Map<number, string | null>()
  const tellingBanners = new Map<string, Notification>()
  const tellingDeliveries = new Map<string, number>()
  const notifyTelling = (telling: BotTelling, win: BrowserWindow, profileSettings: MousseSettings, profileId: string, sequence: number, instance?: string): void => {
    const audience = `${instance ?? ''}:${profileId}`
    const key = `${audience}:${telling.id}`
    // One protocol event reaches each window; only the first shows this revision.
    if ((tellingDeliveries.get(audience) ?? -1) >= sequence) return
    tellingDeliveries.set(audience, sequence)
    tellingBanners.get(key)?.close()
    tellingBanners.delete(key)
    if (!telling.rows.length) return
    const botId = telling.rows[0]!.botId
    if (voiceChatQuiet.decide({ profileId, botId }, telling.kind) !== 'alert') return
    const channels = { ...threadNotificationChannels(profileSettings.notifications, telling.kind), toast: false }
    channels.sound &&= telling.sound
    const viewing = BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.isFocused() &&
      guiMms.getWindowBindingForSender(w.webContents.id)?.profileId === profileId && viewedBots.get(w.webContents.id) === botId)
    const plan = planThreadNotification(channels, { windowFocused: viewing, viewingThread: viewing, systemSupported: Notification.isSupported() })
    if (!plan.system) { if (plan.playSound) playThreadCompletionSound(); return }
    const audible = channels.sound
    const notification = new Notification({ title: telling.title, body: telling.body,
      silent: !audible || process.platform === 'win32', ...(audible && process.platform === 'darwin' ? { sound: 'Ping' } : {}) })
    notification.on('click', () => {
      if (win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show(); win.focus(); win.webContents.send('notifications:openBot', botId)
    })
    tellingBanners.set(key, notification)
    notification.on('close', () => { if (tellingBanners.get(key) === notification) tellingBanners.delete(key) })
    notification.show()
    if (audible && process.platform === 'win32') playThreadCompletionSound()
  }
  registerHandler('notifications:viewBot', async (event, botId: unknown) => {
    viewedBots.set(event.sender.id, typeof botId === 'string' && botId ? botId : null)
  })

  /**
   * A bot's new chat row (Bot Phase 1 §5.7): a run report, a reply, a notice or an error uses the
   * person's choices for `completed`, an open ask those for `question`. Bots have no in-window toast
   * yet, so the system notification stands in for it. A click opens the bot's chat.
   */
  const notifyBot = (data: unknown, win: BrowserWindow, profileSettings: MousseSettings, profileId: string): void => {
    const { botId, message, botName, quiet } = (data ?? {}) as { botId?: unknown; message?: BotChatMessage; botName?: unknown; quiet?: unknown }
    if (typeof botId !== 'string' || !message || typeof message.id !== 'string') return
    // A scheduled report below its Tell me level stays in the chat without a notification.
    if (quiet === true) return
    const kind = botNotificationKind(message)
    if (!kind || !botNotifications.first(profileId, message.id)) return
    if (voiceChatQuiet.decide({ profileId, botId }, kind) !== 'alert') return
    const channels = { ...threadNotificationChannels(profileSettings.notifications, kind), toast: false }
    const plan = planThreadNotification(channels, {
      windowFocused: win.isFocused(),
      viewingThread: viewedBots.get(win.webContents.id) === botId,
      systemSupported: Notification.isSupported()
    })
    if (!plan.system) {
      if (plan.playSound) playThreadCompletionSound()
      return
    }
    const content = getThreadNotificationPresentation(kind, profileSettings)
    const useWindowsCompletionSound = process.platform === 'win32' && !content.silent
    const notification = new Notification({
      ...content,
      ...botNotificationContent(typeof botName === 'string' ? botName : botNotifications.name(profileId, botId), message),
      silent: useWindowsCompletionSound ? true : content.silent
    })
    notification.on('click', () => {
      if (win.isDestroyed()) return
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
      win.webContents.send('notifications:openBot', botId)
    })
    notification.show()
    if (useWindowsCompletionSound) playThreadCompletionSound()
  }

  /** Another of the user's computers opened its editor on this one for the first time (an SSH login here): a desktop notification. */
  const notifyRemoteEditor = (device: string): void => {
    if (!Notification.isSupported()) return
    const notification = new Notification({
      title: 'Mousse',
      body: `${device} opened an editor connection to this computer. It is the same as shell access, and you can turn it off for ${device} in Devices.`
    })
    notification.on('click', () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    })
    notification.show()
  }

  /** Another of the user's computers asks to open its editor here (shell access): a desktop notification; the window holds the Allow / Not now prompt. */
  const notifyRemoteEditorAsk = (device: string): void => {
    if (!Notification.isSupported()) return
    const notification = new Notification({
      title: 'Mousse',
      body: `Let ${device}’s editor connect to this computer? Gives shell access.`
    })
    notification.on('click', () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    })
    notification.show()
  }

  /** Another of the user's computers opened its first terminal on this one: said in a desktop notification. */
  const notifyRemoteTerminal = (device: string, threadName: string): void => {
    if (!Notification.isSupported()) return
    const notification = new Notification({
      title: 'Mousse',
      body: threadName
        ? `${device} opened a terminal on this computer, in ${threadName}.`
        : `${device} opened a terminal on this computer.`
    })
    notification.on('click', () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    })
    notification.show()
  }

  /** Another of the user's computers changed a thread here for the first time: said in a desktop notification, with where to limit it. */
  const notifyRemoteWork = (device: string, threadName: string): void => {
    if (!Notification.isSupported()) return
    const notification = new Notification({
      title: 'Mousse',
      body: `${device} is working on this computer's threads${threadName ? ` (${threadName})` : ''}. Open Settings, Devices to limit what it can do.`
    })
    notification.on('click', () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    })
    notification.show()
  }

  /** Another of the user's computers registered its first folder as a project here: said in a desktop notification, with where to see and limit what it did. */
  const notifyRemoteProject = (device: string, projectName: string): void => {
    if (!Notification.isSupported()) return
    const notification = new Notification({
      title: 'Mousse',
      body: `${device} opened a folder${projectName ? ` (${projectName})` : ''} as a project on this computer. Open Settings, Devices to see what it did and to limit it.`
    })
    notification.on('click', () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    })
    notification.show()
  }

  const sentActivityBySender = new Map<number, ThreadActivitySnapshot>()

  const setThreadActivity = (threadId: string, state: ThreadActivityState): void => {
    activityTrackerFor().setState(threadId, state)
    const snap = activityTrackerFor().getSnapshot()
    // Optimistic activity updates bypass per-sender delta routing; drop the cached snapshots so the next
    // authoritative `activity.snapshot` from the service always reaches every window and reconciles stale entries.
    sentActivityBySender.clear()
    broadcast('threads:activity', snap)
    // A send marks its thread Working before the service says so: the window's quiet-turn watch starts from here.
    const senderId = guiMms.getCurrentSenderId()
    if (senderId !== null) noteShown(senderId)
  }

  let activeEventProfileId: string | undefined
  const turnStateMaps = new Map<string, Map<string, TurnState>>()
  const currentProfileKey = (): string => {
    const senderId = guiMms.getCurrentSenderId()
    const senderProfile = senderId === null ? null : guiMms.getWindowBindingForSender(senderId)
    return activeEventProfileId ?? senderProfile?.profileId ?? guiMms.getBaseBinding()?.profileId ?? 'default'
  }
  const activityTrackers = new Map<string, ThreadActivityTracker>()
  const activityTrackerFor = (profileId = currentProfileKey()): ThreadActivityTracker => {
    let tracker = activityTrackers.get(profileId)
    if (!tracker) {
      tracker = new ThreadActivityTracker()
      activityTrackers.set(profileId, tracker)
    }
    return tracker
  }
  const turnStateMapFor = (profileId = currentProfileKey()): Map<string, TurnState> => {
    let map = turnStateMaps.get(profileId)
    if (!map) {
      map = new Map<string, TurnState>()
      turnStateMaps.set(profileId, map)
    }
    return map
  }
  const setTurnState = (state: TurnState, profileId?: string): void => {
    const turnStateMap = turnStateMapFor(profileId)
    turnStateMap.set(state.threadId, state)
    broadcast('orchestrator:turn-state', state)
    broadcast('turns:state', Object.fromEntries(turnStateMap))
  }
  const getTurnSnapshot = (): TurnStateSnapshot => Object.fromEntries(turnStateMapFor())
  /**
   * A thread is being opened: a turn held for it that has ended (stopped, failed, paused, done) may be old. A thread of
   * another computer is heard only while it is open here, and one of this computer only while no update is lost, so the
   * chat said "Run interrupted" for a run that had gone on since. Until the thread's own read says what its turn is
   * now, the windows hold none for it, and it shows as loading. A turn held as running is kept: Stop stays offered, and
   * the read corrects it within the open.
   */
  const forgetEndedTurn = (threadId: string, profileId: string): TurnState | undefined => {
    const map = turnStateMapFor(profileId)
    const held = map.get(threadId)
    if (!held || isTurnStoppable(held)) return undefined
    map.delete(threadId)
    broadcast('turns:state', Object.fromEntries(map), profileId)
    return held
  }
  /** The thread's read did not answer for this open: it keeps the turn it had, unless one came since. */
  const keepForgottenTurn = (forgotten: TurnState | undefined, profileId: string): void => {
    const map = turnStateMapFor(profileId)
    if (!forgotten || map.has(forgotten.threadId)) return
    map.set(forgotten.threadId, forgotten)
    broadcast('turns:state', Object.fromEntries(map), profileId)
  }

  // Each profile's updates, in the order main applied them: an answer to a read never puts back state older than one
  // of them (#1042, `UpdateOrder`).
  const orderFor = updateOrders()
  /** Whether an answer read at `order` may replace this thread's state in the profile. */
  const answerApplies = (profileId: string, kind: UpdateKind, order: ReadOrder | undefined, threadId: string): boolean =>
    !order || orderFor(profileId).mayApply(kind, order, threadId)
  /** The answer's order: the revision the service read at, on the connection the read went through. */
  const orderOfAnswer = (answer: unknown, instance: string | undefined, threadId?: string): ReadOrder => {
    const revision = (answer as { revision?: unknown } | null)?.revision
    return {
      ...(instance ? { instance } : {}),
      ...(typeof revision === 'number' && Number.isFinite(revision) && !(threadId && isQualifiedId(threadId)) ? { revision } : {})
    }
  }
  /** The order of an answer read in the current window's context (an IPC handler). */
  const orderInWindow = (answer: unknown, threadId?: string): ReadOrder | undefined => {
    const senderId = guiMms.getCurrentSenderId()
    return senderId === null ? orderOfAnswer(answer, guiMms.hello?.instanceId, threadId) : orderOfAnswer(answer, guiMms.instanceForSender?.(senderId), threadId)
  }

  // Pill events and reads can see a transition before the main connection. Keep their activity and read order separate
  // so they cannot consume the transition the main window uses to tell the person a turn ended or needs them.
  const pillActivity = new WeakMap<BrowserWindow, { profileId: string; tracker: ThreadActivityTracker; order: UpdateOrder }>()
  const activityForWindow = (win: BrowserWindow | undefined, profileId: string) => {
    if (!win || windows.roleOf(win) !== 'pill') return { tracker: activityTrackerFor(profileId), order: orderFor(profileId) }
    const held = pillActivity.get(win)
    if (held?.profileId === profileId) return held
    const activity = { profileId, tracker: new ThreadActivityTracker(), order: new UpdateOrder() }
    pillActivity.set(win, activity)
    return activity
  }

  const sameActivitySnapshot = (a: ThreadActivitySnapshot, b: ThreadActivitySnapshot): boolean => {
    const keysA = Object.keys(a)
    if (keysA.length !== Object.keys(b).length) return false
    for (const key of keysA) if (a[key] !== b[key]) return false
    return true
  }

  /** Update live state for a window session before bridging it. Returns true when already sent. */
  const routeWindowState = (
    event: ProtocolEvent,
    profileId: string,
    target: (channel: string, data: unknown) => void,
    activity: ReturnType<typeof activityForWindow>,
    instance?: string,
    onActivityChanged?: (snapshot: ThreadActivitySnapshot) => void,
    senderId?: number
  ): boolean => {
    if (event.type === 'activity' || event.type === 'activity.snapshot') {
      const { tracker, order } = activity
      const data = event.data as { state?: ThreadActivityState; activity?: ThreadActivitySnapshot } | null
      const whole = data?.activity && typeof data.activity === 'object' && !Array.isArray(data.activity) ? data.activity : undefined
      if (event.type === 'activity' && event.threadId && data?.state) {
        const previous = tracker.getState(event.threadId)
        tracker.setState(event.threadId, data.state)
        order.noteUpdate('activity', instance, event.sequence, event.threadId)
        // One thread's change travels alone even when the service also attaches a full snapshot on the event.
        const state = tracker.getState(event.threadId) ?? 'idle'
        target(THREAD_ACTIVITY_DELTA_CHANNEL, { threadId: event.threadId, state } satisfies ThreadActivityDelta)
        if (senderId !== undefined) {
          const held = sentActivityBySender.get(senderId)
          if (held) {
            if (state === 'idle') delete held[event.threadId]
            else held[event.threadId] = state
          }
        }
        if (previous !== tracker.getState(event.threadId)) onActivityChanged?.(tracker.getSnapshot())
        return true
      }
      if (whole) {
        tracker.reconcileSnapshot(whole)
        order.noteUpdate('activity', instance, event.sequence)
        const next = tracker.getSnapshot()
        // When the service follows a single-thread `activity` event with an identical `activity.snapshot`, the window
        // already applied the delta: skip re-sending the whole map.
        const held = senderId !== undefined ? sentActivityBySender.get(senderId) : undefined
        if (held && sameActivitySnapshot(held, next)) return true
        if (senderId !== undefined) sentActivityBySender.set(senderId, { ...next })
        target('threads:activity', next)
      }
      return true
    }
    if (event.type === 'turn.state' || event.type === 'turn.snapshot' || event.type === 'turns.state' || event.type === 'turns.snapshot') {
      const order = orderFor(profileId)
      const raw = event.data as (TurnState & { state?: TurnState; snapshot?: TurnStateSnapshot; turns?: TurnStateSnapshot }) | null
      const state = raw?.state ?? raw
      const snapshot = raw?.snapshot ?? raw?.turns ?? (event.type === 'turn.state' ? undefined : raw as unknown as TurnStateSnapshot)
      const map = turnStateMapFor(profileId)
      if (state && typeof state === 'object' && 'threadId' in state) {
        map.set(state.threadId, state as TurnState)
        order.noteUpdate('turn', instance, event.sequence, (state as TurnState).threadId)
      }
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        for (const [threadId, value] of Object.entries(snapshot)) {
          if (value && typeof value === 'object' && 'threadId' in value) map.set(threadId, value as TurnState)
        }
        order.noteUpdate('turn', instance, event.sequence)
      }
      // One thread's turn travels alone (`orchestrator:turn-state`); the whole map goes only with a snapshot.
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) target('turns:state', Object.fromEntries(map))
      if (state && typeof state === 'object' && 'threadId' in state) target('orchestrator:turn-state', state)
      return true
    }
    return false
  }

  /**
   * Merge a daemon thread.snapshot's authoritative turn state into the local
   * map and forward it to the renderer.
   *
   * The daemon survives GUI restarts (detached process), so after a close +
   * reopen the local map is empty while turns may still be running. Without
   * this sync the chat shows idle while sends correctly queue behind the live
   * turn — the "prompts go to queue but nothing runs" state. Selecting another
   * thread used to paper over it by inferring processing from queue length.
   */
  const syncDaemonTurnSnapshot = (snap: unknown): void => {
    const full = snap as {
      turnState?: TurnState
      turnSnapshot?: TurnStateSnapshot
    } | null
    const profileId = currentProfileKey()
    const single = full?.turnState
    // Only threads with no newer update applied take the answer's turn (#1042).
    const order = orderInWindow(snap, single?.threadId)
    if (single && typeof single === 'object' && single.threadId && answerApplies(profileId, 'turn', order, single.threadId)) {
      turnStateMapFor().set(single.threadId, single)
      broadcast('orchestrator:turn-state', single)
    }
    const multi = full?.turnSnapshot
    if (multi && typeof multi === 'object' && !Array.isArray(multi)) {
      let has = false
      for (const [k, v] of Object.entries(multi)) {
        if (v && typeof v === 'object' && 'threadId' in (v as object) && answerApplies(profileId, 'turn', order, k)) {
          turnStateMapFor().set(k, v as TurnState)
          has = true
        }
      }
      if (has) broadcast('turns:state', Object.fromEntries(turnStateMapFor()))
    }
  }

  // Protocol events → renderer IPC (exact existing channel names).
  guiMms.on('event', (event) => {
    // Personal events are delivered by each trusted window session below.
    // Keep this base connection as the single installation-event bridge.
    if (event.profileId) return
    activeEventProfileId = event.profileId
    queueMicrotask(() => {
      activeEventProfileId = undefined
    })
    if (event.type === 'activity' && event.threadId) {
      const state = (event.data as { state?: ThreadActivityState } | null)?.state
      if (state) {
        const previousState = activityTrackerFor().getState(event.threadId)
        setThreadActivity(event.threadId, state)
        // Any stop of work needs the user: finished, asked a question / paused
        // for approval (awaiting_input), or went idle (interrupted, aborted, or
        // planning pause). Completion belongs to the whole thread, not merely
        // the parent turn — the daemon keeps this state waiting while an
        // owning subagent is still active. Requiring a previous working or
        // waiting state dings exactly once per work cycle.
        if (isThreadActivityActive(previousState)) {
          if (state === 'completed') {
            notifyThread(event.threadId, 'completed', currentPresentation().getActiveThreadId())
          } else if (state === 'awaiting_input') {
            if (!supervisedWait(event.data)) notifyThread(event.threadId, 'question', currentPresentation().getActiveThreadId())
          } else if ((state === 'idle' && !stoppedByPerson(event.data)) || state === 'paused') {
            // A run that hit a usage limit stopped and waits for the person (or the reset). A turn a person stopped is not news.
            notifyThread(event.threadId, 'idle', currentPresentation().getActiveThreadId())
          }
        }
      }
    }
    // A secret request that just opened asks the person as a question does (only the thread id travels, never its value).
    if ((event.type === 'questions.pending' || isSecretRequestOpened(event)) && event.threadId) {
      // A question can arrive without (or before) the awaiting_input activity
      // event. If the thread is still tracked as working, flip it and ding;
      // if the activity event already landed, that path already notified.
      if (isThreadActivityActive(activityTrackerFor().getState(event.threadId))) {
        // A question asked without waiting leaves the thread working: the person is told, and the agent carries on.
        if ((event.data as { wait?: unknown } | null)?.wait !== false) setThreadActivity(event.threadId, 'awaiting_input')
        if (!supervisedWait(event.data)) notifyThread(event.threadId, 'question', currentPresentation().getActiveThreadId())
      }
    }
    // Daemon-wide snapshots describe runtime state, not unread state. Reconcile
    // them through the local tracker so opening/creating a thread cannot revive
    // already-consumed historical completions for every thread in the project.
    let reconciledActivity: ThreadActivitySnapshot | undefined
    if (event.type === 'activity' || event.type === 'activity.snapshot') {
      const activity = (event.data as { activity?: ThreadActivitySnapshot } | null)?.activity
      if (activity && typeof activity === 'object' && !Array.isArray(activity)) {
        activityTrackerFor().reconcileSnapshot(activity)
        reconciledActivity = activityTrackerFor().getSnapshot()
      }
    }
    if (event.type === 'turn.state') {
      const raw = event.data as (TurnState & { state?: TurnState; snapshot?: TurnStateSnapshot }) | null
      const state = (raw as { state?: TurnState } | null)?.state ?? raw
      if (state && typeof state === 'object' && (state as TurnState).threadId) {
        const s = state as TurnState
        const snap =
          (event.data as { snapshot?: TurnStateSnapshot } | null)?.snapshot ??
          (raw as { snapshot?: TurnStateSnapshot } | null)?.snapshot
        if (snap && typeof snap === 'object' && !Array.isArray(snap)) {
          for (const [k, v] of Object.entries(snap)) {
          if (v && typeof v === 'object' && 'threadId' in (v as object))
              turnStateMapFor().set(k, v as TurnState)
          }
        }
        setTurnState(s)
      } else {
        const snap =
          (event.data as { snapshot?: TurnStateSnapshot } | null)?.snapshot ??
          (event.data as TurnStateSnapshot | null)
        if (snap && typeof snap === 'object' && !Array.isArray(snap)) {
          let hasTurn = false
          for (const v of Object.values(snap)) {
            if (v && typeof v === 'object' && 'threadId' in (v as object)) {
              hasTurn = true
              break
            }
          }
          if (hasTurn) {
            for (const [k, v] of Object.entries(snap)) {
              if (v && typeof v === 'object' && 'threadId' in (v as object))
                turnStateMapFor().set(k, v as TurnState)
            }
            broadcast('turns:state', Object.fromEntries(turnStateMapFor()))
          }
        }
      }
    }
    if (
      event.type === 'turn.snapshot' ||
      event.type === 'turns.state' ||
      event.type === 'turns.snapshot'
    ) {
      const snapshot =
        (event.data as { snapshot?: TurnStateSnapshot } | null)?.snapshot ??
        (event.data as { turns?: TurnStateSnapshot } | null)?.turns ??
        (event.data as { activity?: TurnStateSnapshot } | null)?.activity ??
        (event.data as TurnStateSnapshot | null)
      if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
        for (const [k, v] of Object.entries(snapshot)) {
          if (v && typeof v === 'object' && 'threadId' in (v as object))
            turnStateMapFor().set(k, v as TurnState)
        }
        broadcast('turns:state', Object.fromEntries(turnStateMapFor()))
      }
    }
    bridgeProtocolEvent(event, broadcast, presentation, reconciledActivity)
    // Keep chrome SettingsStore in sync with daemon-owned settings from any client.
    if (event.type === 'settings.changed') {
      const next = (event.data as { settings?: MousseSettings } | null)?.settings
      if (next) {
        try {
          settings.set(next)
          applyWindowAccentBackground(getMainWindow(), next)
        } catch {
          /* chrome mirror best-effort */
        }
      }
    }
    if (event.type === 'ui.notify') {
      const info = event.data as { kind?: unknown; device?: unknown; threadName?: unknown; projectName?: unknown } | null
      const device = typeof info?.device === 'string' && info.device ? info.device : 'Another computer'
      const threadName = typeof info?.threadName === 'string' ? info.threadName : ''
      if (info?.kind === 'remote-terminal') notifyRemoteTerminal(device, threadName)
      if (info?.kind === 'remote-editor') notifyRemoteEditor(device)
      if (info?.kind === 'remote-editor-ask') notifyRemoteEditorAsk(device)
      if (info?.kind === 'remote-work') notifyRemoteWork(device, threadName)
      if (info?.kind === 'remote-project') notifyRemoteProject(device, typeof info.projectName === 'string' ? info.projectName : '')
    }
    if (event.type === 'ui.focus-intent') {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        win.show()
        win.focus()
      }
    }
    if (event.type === 'turn.started' && event.threadId) {
      // Activity is derived and published by the daemon before this lifecycle event.
      activityTrackerFor().setBusyThreadId(event.threadId)
    }
    if (
      (event.type === 'turn.completed' ||
        event.type === 'turn.interrupted' ||
        event.type === 'turn.aborted') &&
      event.threadId
    ) {
      // Do not derive thread-list state from the parent turn alone: background
      // subagents may still own work. The preceding daemon activity event is authoritative.
      if (activityTrackerFor().getBusyThreadId() === event.threadId) {
        activityTrackerFor().setBusyThreadId(null)
      }
    }
  })

  // Window sessions have their own protocol subscription. Route those events
  // directly to the trusted sender instead of the installation-wide broadcast
  // bus; this is what prevents a B window from seeing A's questions, PTY or
  // transcript updates.
  guiMms.on('window-connection-event', ({ senderId, event }: { senderId: number; event: import('../../mms/protocol/types').ProtocolConnectionEvent }) => {
    const win = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.id === senderId)
    const binding = guiMms.getWindowBindingForSender(senderId)
    if (!win || win.isDestroyed() || !binding ||
      event.profileId !== binding.profileId || event.profileEpoch !== binding.epoch) return
    const isPill = windows.roleOf(win) === 'pill'
    if (event.type === 'mcp.auth-url' && !isPill) {
      void guiMms.runWithSender(win.webContents, () => dispatchMcpAuthBrowser(
        event,
        () => win.isDestroyed() ? null : guiMms.getWindowBindingForSender(senderId),
        target => shell.openExternal(target),
        (attemptId, opened) => guiMms.request('mcp.authBrowserResult', { attemptId, opened })
      )).catch(error => console.warn('MCP browser authorization failed', error instanceof Error ? error.message : 'Unknown error'))
      return
    }
    // The daemon sent it on this window's own connection, so only this window gets it.
    const forward = windowConnectionEventChannel(event, isPill)
    if (forward) win.webContents.send(forward.channel, forward.payload)
  })
  // A window's call reached a method that stays on the computer it is called on, with a thread of another computer:
  // the window that made it shows which computer the action happens on (`GuiMmsController.request`), unless it has
  // switched profile since the call was made.
  guiMms.on('window-local-only-refusal', ({ senderId, binding, refusal }: { senderId: number; binding: TrustedProfileBinding; refusal: LocalOnlyRefusal }) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.id === senderId)
    if (!win || win.isDestroyed() || windows.roleOf(win) === 'pill') return
    const current = guiMms.getWindowBindingForSender(senderId)
    if (!current || current.profileId !== binding.profileId || current.epoch !== binding.epoch) return
    win.webContents.send('app:localOnlyRefusal', refusal)
  })
  guiMms.on('window-event', ({ senderId, event, replay, instance }: { senderId: number; event: ProtocolEvent; replay?: boolean; instance?: string }) => {
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.id === senderId)
    if (!win || win.isDestroyed()) return
    const binding = guiMms.getWindowBindingForSender(senderId)
    if (windows.roleOf(win) === 'pill') {
      if (binding && event.profileId === binding.profileId) {
        if (!replay && event.type === 'meetings.activeChanged' && (event.data as { active?: boolean } | null)?.active) {
          const pill = services.pill?.getWindow()
          if (pill?.window === win) pill.recordingStarted()
        }
        forwardPillEvent(event, pillPresentation(win), (channel, data) => win.webContents.send(channel, data), pillFollowedBots.get(win))
      }
      return
    }
    if (!binding && event.profileId) {
      // A profile switch: the new profile's replay arrives while it is in progress, and the window reads that profile
      // in full once it ends. Nothing is lost, so nothing is logged or caught up.
      if (guiMms.isProfileChanging?.(senderId)) return
      // The window's connection is being replaced: this update is not shown. The window reads what it missed once the
      // connection is back (#1042).
      linkLog.undeliverable(senderId, 'connection-changing', event.type, event.threadId)
      requestCatchUp(senderId, 'undelivered', UNDELIVERED_CATCH_UP_DELAY_MS)
      return
    }
    if (!binding || (event.profileId && event.profileId !== binding.profileId)) return
    // A network change (a device connected or dropped) or an update from the thread itself: the computer of a shown
    // thread that could not be reached may be back.
    if (
      event.type === 'net.updated' ||
      (event.type === 'ui.notify' && (event.data as { kind?: unknown } | null)?.kind === 'net-engine') ||
      (event.threadId && computerWait.waiting(senderId, event.threadId))
    ) computerWait.wake(senderId)
    // Devices asking in on an open invitation: each notified once, whichever windows hear it.
    if (event.type === 'ui.notify' && (event.data as { kind?: unknown } | null)?.kind === 'net-engine') {
      const asks = asksOf(event.data)
      if (asks) inviteAsks.note(binding.profileId, asks)
    }
    // Installation events are already bridged by the base session. Personal
    // events, including Default, need this exact window's presentation state.
    if (!event.profileId) return
    if (dropTurnEnd?.drop(event)) {
      linkLog.undeliverable(senderId, 'dev-dropped', event.type, event.threadId)
      return
    }
    // The update is about the thread this window shows: its turn is not quiet.
    const senderPresentation = presentationForSender(senderId)
    quietWatch.touch(senderId, event.threadId)
    if (!event.threadId || event.threadId === senderPresentation.getActiveThreadId()) {
      queueMicrotask(() => noteShown(senderId))
    }
    const isMain = windows.roleOf(win) === 'main'
    const target = (channel: string, data: unknown): void => {
      if (win.isDestroyed()) return
      if (isMain) warmStart?.observe(binding.profileId, channel, data)
      win.webContents.send(channel, data)
    }
    if (event.type === 'ui.notify') {
      const change = event.data as { kind?: unknown; reason?: unknown } | null
      // Opening history updates the read position. Never feed it back into another open.
      if (change?.kind === 'groups.changed' && (change.reason === 'send' || change.reason === 'disconnect')) {
        target('groups:changed', { profileId: binding.profileId, reason: change.reason })
      }
    }
    const activity = activityForWindow(win, binding.profileId)
    const { tracker } = activity
    const previousActivity = event.type === 'activity' && event.threadId
      ? tracker.getState(event.threadId)
      : undefined
    // The warm start keeps every thread's settled state; a single thread's change reaches it as the whole map.
    const routedState = routeWindowState(event, binding.profileId, target, activity, instance, isMain
      ? (snapshot) => warmStart?.observe(binding.profileId, 'threads:activity', snapshot)
      : undefined, senderId)
    // A thread that finishes while a focused window shows it was seen as it finished.
    if (event.type === 'activity' || event.type === 'activity.snapshot') reportSeenIfDone(win)
    if (event.type === 'threads.updated') notificationThreads.note(binding.profileId, event.data)
    if (event.type === 'threads.row') notificationThreads.noteRow(binding.profileId, event.data)
    if (event.type === 'projects.updated') notificationThreads.noteProjects(binding.profileId, event.data)
    // The shown thread's agents or tasks changed, but the note says only that (a list too large for another computer's
    // stream): the window reads the thread again for them, once for a burst of such notes (#3092).
    if (
      (event.type === 'agents.updated' || event.type === 'tasks.updated') &&
      event.threadId &&
      event.threadId === senderPresentation.getActiveThreadId() &&
      !registryListOf(event.data, event.type === 'agents.updated' ? 'agents' : 'tasks')
    ) requestCatchUp(senderId, REGISTRY_OMITTED, REGISTRY_OMITTED_DELAY_MS)
    // routeWindowState already broadcast activity and turn state updates; bridging them again would duplicate every IPC.
    if (!routedState) {
      bridgeProtocolEvent(
        event,
        target,
        senderPresentation,
        undefined,
        (threadId) => !notificationThreads.isUnwatchedTranscriptThread(binding.profileId, threadId)
      )
    }
    if (isMain && event.type === 'activity' && event.threadId) {
      const state = (event.data as { state?: ThreadActivityState } | null)?.state
      // Working → Waiting is still the same work cycle; only its end notifies. A scheduled occurrence's end is the
      // automation's to announce (`scheduled.runEnded`, as its Tell me says), unless it stopped to ask.
      const scheduledTurn = (event.data as { scheduled?: unknown } | null)?.scheduled === true
      // A turn a person stopped (theirs, or the thread that launched it) is not announced to them as stopped.
      if (!replay && isThreadActivityActive(previousActivity) && state && !isThreadActivityActive(state) && !(scheduledTurn && state !== 'awaiting_input') && !(state === 'idle' && stoppedByPerson(event.data)) && !(state === 'awaiting_input' && supervisedWait(event.data))) {
        const kind: ThreadNotificationKind = state === 'completed'
          ? 'completed'
          : state === 'awaiting_input'
            ? 'question'
            : 'idle'
        notifyThread(
          event.threadId,
          kind,
          presentationForSender(senderId).getActiveThreadId(),
          win,
          windowSettings.get(senderId) ?? settings.get(),
          binding.profileId
        )
      }
    }
    if (isMain && !replay) {
      if (event.type === 'bots.tell') notifyTelling(event.data as BotTelling, win, windowSettings.get(senderId) ?? settings.get(), binding.profileId, event.sequence, instance)
      if (event.type === 'bots.message' && !guiMms.tellsForSender?.(senderId)) notifyBot(event.data, win, windowSettings.get(senderId) ?? settings.get(), binding.profileId)
      if (event.type === 'scheduled.runEnded') notifyAutomationRun(event.data, win, senderPresentation.getActiveThreadId(), windowSettings.get(senderId) ?? settings.get())
    }
    // Any thread's questions, shown or not: one asked without waiting leaves its thread working, so the sidebar reads
    // the open questions again to list the thread in Needs me (`useOpenQuestionThreads`). Only the thread id travels.
    if ((event.type === 'questions.pending' || event.type === 'questions.cleared') && event.threadId) {
      target('orchestrator:openQuestionsChanged', { threadId: event.threadId })
    }
    if ((event.type === 'questions.pending' || isSecretRequestOpened(event)) && event.threadId && isThreadActivityActive(tracker.getState(event.threadId))) {
      // A question asked without waiting leaves the thread working: the person is told, and the agent carries on.
      if ((event.data as { wait?: unknown } | null)?.wait !== false) {
        tracker.setState(event.threadId, 'awaiting_input')
        const snap = tracker.getSnapshot()
        sentActivityBySender.set(senderId, { ...snap })
        target('threads:activity', snap)
      }
      if (isMain && !replay && !supervisedWait(event.data)) notifyThread(
        event.threadId,
        'question',
        presentationForSender(senderId).getActiveThreadId(),
        win,
        windowSettings.get(senderId) ?? settings.get(),
        binding.profileId
      )
    }
    if (event.type === 'settings.changed') {
      const next = (event.data as { settings?: MousseSettings } | null)?.settings
      if (next) {
        rememberWindowSettings(senderId, next, isMain)
        if (isMain && binding.profileId === guiMms.getBaseBinding()?.profileId) {
          try {
            settings.set(next)
          } catch {
            /* chrome mirror best-effort */
          }
        }
        applyWindowAccentBackground(win, next)
      }
    }
    if (isMain && event.type === 'ui.focus-intent') {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })

  // A window's replacement connection (after a daemon restart or a dropped connection) shows the daemon its thread again.
  guiMms.setShownThreadSource?.((senderId) => presentationForSender(senderId).getShownThreadIds())

  /**
   * Shows a thread as the service has it: its transcript, queue, agents, tasks, open questions and turn. Opening a
   * thread and catching a window up both end here, so the two cannot disagree (#1042). The turn goes last, so a turn
   * that ended shows with its reply, never a frame without it.
   */
  const showThreadSnapshot = (
    threadId: string,
    snap: ThreadSnapshotResult,
    out: { send: (channel: string, data: unknown) => void; presentation: PresentationState; profileId?: string; order?: ReadOrder }
  ): TurnState | undefined => {
    const full = snap as {
      agents?: unknown[]
      tasks?: unknown[]
      pendingQuestions?: Array<{ requestId: string; questions: unknown; approval?: unknown; wait?: false }>
      turnSnapshot?: TurnStateSnapshot
    }
    const profileId = out.profileId ?? currentProfileKey()
    const map = turnStateMapFor(profileId)
    // The service read the turns, then loaded the thread before answering; an update it sent meanwhile may already be
    // here, and it is newer than this answer. Only threads with nothing newer take the answer's turn (#1042).
    const applies = (id: string): boolean => answerApplies(profileId, 'turn', out.order, id)
    // The snapshot carries every thread's turn: one that ended while this window missed it ends here too.
    if (full.turnSnapshot && typeof full.turnSnapshot === 'object' && !Array.isArray(full.turnSnapshot)) {
      for (const [id, value] of Object.entries(full.turnSnapshot)) {
        if (id !== threadId && value && typeof value === 'object' && 'threadId' in (value as object) && applies(id)) map.set(id, value as TurnState)
      }
    }
    const held = map.get(threadId)
    // A copy of another computer's thread kept on this computer's disk says what its turn was when it was last read
    // here, not what it is: the live thread says that when it arrives (`turn.state`). Until then the windows keep what
    // they were told since the thread was opened, if anything.
    const turn = snap.savedCopy === true ? held : held && !applies(threadId) ? held : resnapshotTurnState(threadId, snap, held)
    if (turn) map.set(threadId, turn)
    broadcastThreadSnapshot(
      threadId,
      {
        messages: snap.messages,
        queue: snap.queue,
        connectionFailed: snap.connectionFailed,
        agents: full.agents,
        tasks: full.tasks,
        earlier: snap.earlier
      },
      out.send,
      out.presentation
    )
    for (const q of full.pendingQuestions ?? []) {
      out.send('orchestrator:questionsPending', {
        requestId: q.requestId,
        questions: q.questions,
        // The window shows the question only while it shows this thread.
        threadId,
        ...(q.approval ? { approval: q.approval } : {}),
        ...(q.wait === false ? { wait: false } : {})
      })
    }
    if (turn) out.send('orchestrator:turn-state', turn)
    out.send('turns:state', Object.fromEntries(map))
    return turn
  }

  // ── Catching a window up with the service (#1042) ────────────────────────
  // A window learns a turn's state only from pushed updates. When one is lost (a gap in the window connection's
  // event numbers, a connection that dropped and was opened again, an update main could not hand over), or a turn
  // that looks active goes quiet, main reads the thread again the way opening it does.

  const linkLog = services.connectionLog ?? { write: () => undefined, undeliverable: () => undefined }
  const dropTurnEnd = services.devDropTurnEnd ? createDevTurnEndDropper() : null
  const windowBySender = (senderId: number): BrowserWindow | undefined =>
    BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed() && candidate.webContents.id === senderId)

  const catchUpPill = coalescedRunner(async (senderId: number) => {
    const win = windowBySender(senderId)
    const binding = guiMms.getWindowBindingForSender(senderId)
    if (!win || windows.roleOf(win) !== 'pill' || !binding) return
    const presentation = pillPresentation(win)
    const threadId = presentation.getActiveThreadId()
    try {
      if (threadId) {
        const snap = await guiMms.snapshotThreadForSender(senderId, threadId)
        if (!win.isDestroyed() && presentation.getActiveThreadId() === threadId &&
            guiMms.getWindowBindingForSender(senderId)?.epoch === binding.epoch) {
          win.webContents.send('orchestrator:thread-messages', { threadId, messages: snap.messages, replace: true, earlier: snap.earlier })
          win.webContents.send('orchestrator:turn-state', resnapshotTurnState(threadId, snap, undefined))
          for (const question of snap.pendingQuestions ?? []) {
            win.webContents.send('orchestrator:questionsPending', { ...question, threadId })
          }
        }
      } else {
        // Clear the connection's gap flag. There is no open transcript to read.
        await guiMms.activityForSender(senderId, true)
      }
      if (!win.isDestroyed()) win.webContents.send('bots:changed', {})
    } catch (error) {
      linkLog.write('pill.catch-up.failed', { window: senderId, error: describeLinkError(error) })
    }
  })

  /** Whether the window's shown thread has a turn that looks active there: what the quiet-turn watch follows. */
  const noteShown = (senderId: number): void => {
    const binding = guiMms.getWindowBindingForSender(senderId)
    if (!binding) return
    const threadId = presentationForSender(senderId).getActiveThreadId()
    const active = Boolean(threadId) && (
      isTurnStoppable(turnStateMapFor(binding.profileId).get(threadId!)) ||
      isThreadActivityActive(activityForWindow(windowBySender(senderId), binding.profileId).tracker.getState(threadId!))
    )
    quietWatch.setShown(senderId, threadId, active)
  }

  const takeReasons = (pending: Map<number, Set<string>>, senderId: number): string[] => {
    const reasons = [...(pending.get(senderId) ?? [])]
    pending.delete(senderId)
    return reasons.length ? reasons : ['unspecified']
  }

  /**
   * Every thread's status from the service, through the window's connection. A thread main applied a newer status
   * update about (sent after the service read, arrived before its answer) keeps it (#1042). Returns how many moved.
   */
  const readStatuses = async (win: BrowserWindow, profileId: string, clearsGap: boolean): Promise<number> => {
    const { tracker, order } = activityForWindow(win, profileId)
    const before = tracker.getSnapshot()
    const answer = await guiMms.activityForSender(win.webContents.id, clearsGap)
    tracker.reconcileSnapshot(answer.activity, (threadId) => !order.mayApply('activity', answer, threadId))
    const after = tracker.getSnapshot()
    return new Set([...Object.keys(before), ...Object.keys(after)].filter((id) => before[id] !== after[id])).size
  }

  /** Reasons after which updates other than the shown thread's may be missing: a reopened connection, a lost replay. */
  const LIST_REREAD_REASONS = new Set(['reconnected', 'gap', 'undelivered'])
  /**
   * The window's lists read again through its own connection: projects and threads for the sidebar, and its bot chats
   * and chat list (`bots:changed` with `reread`, `chats:changed`), which read themselves. A service that restarted
   * replays only what it sent since it started, so these would otherwise wait for their next change.
   */
  const rereadLists = async (win: BrowserWindow, profileId: string, target: (channel: string, data: unknown) => void): Promise<string | undefined> => {
    const senderId = win.webContents.id
    const stillBound = (): boolean => guiMms.getWindowBindingForSender(senderId)?.profileId === profileId
    let failed: string | undefined
    try {
      const [projects, threads] = await guiMms.runWithSender(win.webContents, () => Promise.all([
        guiMms.request<{ projects?: unknown[] }>('projects.list'),
        guiMms.request<{ threads?: unknown[] }>('threads.list')
      ]))
      if (stillBound()) {
        if (Array.isArray(projects?.projects)) {
          notificationThreads.noteProjects(profileId, projects.projects)
          target('projects:updated', projects.projects)
        }
        if (Array.isArray(threads?.threads)) {
          const payload = threadListPayload(threads)
          notificationThreads.note(profileId, payload)
          target('threads:updated', payload)
        }
      }
    } catch (error) {
      failed = describeLinkError(error)
    }
    if (stillBound()) {
      target('bots:changed', { reread: true })
      target('chats:changed', null)
    }
    return failed
  }

  /**
   * The transcript a catch-up last sent each window: its thread, the service that answered and the mark of its messages
   * and queue (`transcriptMark`). A later catch-up whose service still holds that mark need not send it again.
   */
  const sentTranscripts = new Map<number, { threadId: string; instance?: string; mark: string }>()
  /**
   * Reasons after which the window may no longer hold what it was sent, or an older answer is not comparable: the
   * replay lost events, the connection or the service was replaced, the renderer started again.
   */
  const WHOLE_TRANSCRIPT_REASONS = new Set(['gap', 'reconnected', 'renderer-replaced', 'gpu-replaced', 'service-reconnected', 'computer-retry', REGISTRY_OMITTED])
  const catchUpReasons = new Map<number, Set<string>>()
  /** Windows whose catch-up waits for their connection to be opened again, logged once each time. */
  const catchUpWaiting = new Set<number>()
  /** A catch-up that found the window's connection not open waits for it, or tries again later (#3079). */
  const connectionWait = new WindowConnectionWait({ onRetry: (senderId) => void catchUpWindow(senderId) })
  /** A window's catch-up that fails the same way again and again is logged once, then counted. */
  const repeatedFailures = new RepeatedFailures()
  const notConnected = (failure: string | undefined): boolean => Boolean(failure?.endsWith(':window_not_connected'))
  // A window asks for this on every event while its gap flag is set, which is a burst during streaming. One read runs
  // at a time per window (and one more if asked meanwhile); one per event filled the connection's request limit.
  const catchUpWindow = coalescedRunner(async (senderId: number) => {
    const reasons = takeReasons(catchUpReasons, senderId)
    const win = windowBySender(senderId)
    if (!win) {
      computerWait.clear(senderId)
      connectionWait.clear(senderId)
      repeatedFailures.ended(`catch-up:${senderId}`)
      sentTranscripts.delete(senderId)
      return
    }
    // A catch-up already waits for the window's connection: this one joins it rather than failing the same way now.
    if (connectionWait.waiting(senderId)) {
      for (const reason of reasons) addCatchUpReason(senderId, reason)
      return
    }
    const binding = guiMms.getWindowBindingForSender(senderId)
    if (!binding) {
      // A profile switch reads the new profile in full when it ends: nothing to catch up.
      if (guiMms.isProfileChanging?.(senderId)) return
      // The connection is closed or being opened again. Its reopening (`window-session-reopened`) runs this catch-up
      // with these reasons. The catch-up never opens it: only the controller's reopen does, after the main connection.
      for (const reason of reasons) addCatchUpReason(senderId, reason)
      if (!catchUpWaiting.has(senderId)) {
        catchUpWaiting.add(senderId)
        linkLog.write('catch-up.waiting', { window: senderId, reasons })
      }
      return
    }
    catchUpWaiting.delete(senderId)
    const profileId = binding.profileId
    const presentation = presentationForSender(senderId)
    const activeId = presentation.getActiveThreadId()
    // The shown thread's computer cannot be reached: its own wait reads it (`COMPUTER_RETRY`), not every gap.
    const threadWaits = computerWait.waiting(senderId, activeId) && !reasons.includes(COMPUTER_RETRY)
    const target = (channel: string, data: unknown): void => {
      if (win.isDestroyed()) return
      if (windows.roleOf(win) === 'main') warmStart?.observe(profileId, channel, data)
      win.webContents.send(channel, data)
    }
    const { tracker } = activityForWindow(win, profileId)
    const activityBefore = activeId ? tracker.getState(activeId) ?? 'idle' : undefined
    const turnBefore = activeId ? turnStateMapFor(profileId).get(activeId) : undefined
    const changed: string[] = []
    const kept: string[] = []
    let failed: string | undefined
    let lostConnection = false
    // The missed events may have changed any thread's status (a turn ended, the service restarted): read them all
    // again, so the sidebar's Working and Done marks are the service's.
    try {
      const moved = await readStatuses(win, profileId, !activeId || threadWaits)
      if (moved) changed.push(`activity:${moved}`)
      const activitySnap = tracker.getSnapshot()
      sentActivityBySender.set(senderId, { ...activitySnap })
      target('threads:activity', activitySnap)
    } catch (error) {
      failed = describeLinkError(error)
      lostConnection ||= notConnected(failed)
      if (!lostConnection) console.error('window thread statuses could not be read again:', failed)
    }
    // Questions asked or settled meanwhile were missed too: the sidebar reads the open ones again, itself.
    target('orchestrator:openQuestionsChanged', {})
    let turnAfter: TurnState | undefined
    let messages: number | undefined
    let transcriptKept = false
    let waitMs: number | undefined
    if (activeId && !threadWaits) {
      try {
        const instance = guiMms.instanceForSender?.(senderId)
        const sent = sentTranscripts.get(senderId)
        // The window holds the transcript and queue the service still has: only the turn is read, without them.
        const status = sent && sent.threadId === activeId && sent.instance === instance && !reasons.some((reason) => WHOLE_TRANSCRIPT_REASONS.has(reason))
          ? await guiMms.turnStatusForSender(senderId, activeId, true)
          : undefined
        if (status && status.messagesMark !== undefined && status.messagesMark === sent?.mark) {
          if (!win.isDestroyed() && presentation.getActiveThreadId() === activeId) {
            const map = turnStateMapFor(profileId)
            const held = map.get(activeId)
            const applies = answerApplies(profileId, 'turn', status, activeId)
            if (!applies) kept.push('turn')
            turnAfter = held && !applies ? held : resnapshotTurnState(activeId, status, held)
            map.set(activeId, turnAfter)
            target('orchestrator:turn-state', turnAfter)
            transcriptKept = true
            if (turnBefore?.phase !== turnAfter.phase || turnBefore?.turnId !== turnAfter.turnId) changed.push('turn')
          }
        } else {
          const snap = await guiMms.snapshotThreadForSender(senderId, activeId)
          // The window moved to another thread meanwhile; opening that one read it.
          if (!win.isDestroyed() && presentation.getActiveThreadId() === activeId) {
            const order = orderOfAnswer(snap, instance, activeId)
            if (!answerApplies(profileId, 'turn', order, activeId)) kept.push('turn')
            turnAfter = showThreadSnapshot(activeId, snap, { send: target, presentation, profileId, order })
            messages = Array.isArray(snap.messages) ? snap.messages.length : undefined
            const mark = (snap as { messagesMark?: unknown }).messagesMark
            if (typeof mark === 'string') sentTranscripts.set(senderId, { threadId: activeId, ...(instance ? { instance } : {}), mark })
            else sentTranscripts.delete(senderId)
            if (turnBefore?.phase !== turnAfter?.phase || turnBefore?.turnId !== turnAfter?.turnId) changed.push('turn')
          }
        }
        computerWait.clear(senderId)
      } catch (error) {
        const threadFailed = describeLinkError(error)
        failed = threadFailed
        if (isQualifiedId(activeId) && waitsForComputer(error)) waitMs = computerWait.failed(senderId, activeId)
        else {
          computerWait.clear(senderId)
          if (notConnected(threadFailed)) lostConnection = true
          else console.error('window thread could not be read again:', threadFailed)
        }
      }
    }
    if (reasons.some((reason) => LIST_REREAD_REASONS.has(reason))) {
      const listsFailed = await rereadLists(win, profileId, target)
      if (listsFailed) {
        failed ??= listsFailed
        lostConnection ||= notConnected(listsFailed)
      } else changed.push('lists')
    }
    // A thread that finished while a focused window showed it was seen as it finished.
    reportSeenIfDone(win)
    // The window's connection is not open: reading again now would fail the same way. The reasons wait for it to come
    // back (`window-subscribed`), or for the next try, 1 s later and doubling up to 30 s.
    if (lostConnection) {
      for (const reason of reasons) addCatchUpReason(senderId, reason)
      waitMs ??= connectionWait.failed(senderId)
    } else connectionWait.clear(senderId)
    const scope = `catch-up:${senderId}`
    const repeat = failed ? repeatedFailures.failed(scope, `${activeId ?? ''} ${failed}`) : { write: true, earlierRepeats: repeatedFailures.ended(scope) }
    if (repeat.write) linkLog.write(failed ? 'catch-up.failed' : 'catch-up', {
      window: senderId,
      thread: activeId ?? null,
      reasons,
      turn: activeId ? `${turnBefore?.phase ?? 'none'}→${turnAfter?.phase ?? turnBefore?.phase ?? 'none'}` : undefined,
      activity: activeId ? `${activityBefore}→${tracker.getState(activeId) ?? 'idle'}` : undefined,
      changed,
      // The answer was older than an update already applied: the update stays.
      kept: kept.length ? kept : undefined,
      messages,
      // The service still held the transcript and queue the window was last sent: they were not sent again.
      transcript: transcriptKept ? 'current' : undefined,
      error: failed,
      // The thread's computer, or the window's own connection, cannot be reached: the next read waits this long, or
      // until it may be back.
      retryInMs: waitMs,
      waiting: threadWaits || undefined,
      // The failure logged before this line happened this many more times, unlogged.
      earlierRepeats: repeat.earlierRepeats
    })
    noteShown(senderId)
  })

  /** The reason a catch-up carries when the wait for the shown thread's computer is over. */
  const COMPUTER_RETRY = 'computer-retry'
  const computerWait = new ComputerWait({
    onRetry: (senderId, threadId) => {
      if (presentationForSender(senderId).getActiveThreadId() !== threadId) {
        computerWait.clear(senderId)
        return
      }
      requestCatchUp(senderId, COMPUTER_RETRY)
    }
  })

  const catchUpTimers = new Map<number, ReturnType<typeof setTimeout>>()
  const addCatchUpReason = (senderId: number, reason: string): void => {
    let reasons = catchUpReasons.get(senderId)
    if (!reasons) {
      reasons = new Set()
      catchUpReasons.set(senderId, reasons)
    }
    reasons.add(reason)
  }
  /** Catches the window up now, or after `delayMs` (a burst of reasons becomes one read). */
  function requestCatchUp(senderId: number, reason: string, delayMs = 0): void {
    addCatchUpReason(senderId, reason)
    if (delayMs <= 0) {
      void catchUpWindow(senderId)
      return
    }
    if (catchUpTimers.has(senderId)) return
    const timer = setTimeout(() => {
      catchUpTimers.delete(senderId)
      void catchUpWindow(senderId)
    }, delayMs)
    ;(timer as { unref?: () => void }).unref?.()
    catchUpTimers.set(senderId, timer)
  }

  /**
   * The window was not told the service's turn: it holds none, an older one, or another at the same moment. One newer
   * than the service's answer is not behind: an update sent after the service read its state arrives before the answer.
   * An idle state the service does not hold (`turnHeld` false) means no turn ran there since it started: a window
   * showing idle is current whatever the times, as an older service stamps that state with the time of each read. An
   * idle state it holds is compared like any other: a paused turn that was cancelled or stopped ends idle (#1086).
   */
  const turnBehind = (held: TurnState | undefined, service: TurnState, serviceHolds?: boolean): boolean => {
    if (service.phase === 'idle' && serviceHolds === false && (held?.phase ?? 'idle') === 'idle') return false
    if (!held) return true
    const heldAt = Date.parse(held.updatedAt)
    const serviceAt = Date.parse(service.updatedAt)
    if (Number.isFinite(heldAt) && Number.isFinite(serviceAt) && heldAt !== serviceAt) return heldAt < serviceAt
    return held.turnId !== service.turnId || held.phase !== service.phase
  }

  /**
   * A gap in live events is only the service replacing a waiting update with its newer copy (a streamed message, the
   * thread list, every thread's status), which the window then receives: its lists lost nothing. A check that finds the
   * turn behind after one reads the thread again, not the lists (`LIST_REREAD_REASONS`).
   */
  const catchUpReasonOfCheck = (reason: string): string => reason === 'gap' ? 'live-gap' : reason

  const checkReasons = new Map<number, Set<string>>()
  /**
   * The cheap check: the service's turn for the window's thread, read without its transcript, against what the window
   * was told. The window missed something only when the service's state, as of its read, differs from what main applied
   * and main applied nothing about the thread newer than that read (#1042): numbers merely skipped (a streamed update
   * replaced by its newer copy, which arrives after this answer) are not a loss. Only a difference leads to the full
   * read; a turn that is really running is left alone: nothing is sent to the window.
   */
  const checkWindow = coalescedRunner(async (senderId: number) => {
    const reasons = takeReasons(checkReasons, senderId)
    try {
      const win = windowBySender(senderId)
      if (!win) {
        quietWatch.forget(senderId)
        computerWait.clear(senderId)
        return
      }
      // A catch-up waits for the window's connection and reads the thread when it is back: the check joins it.
      if (connectionWait.waiting(senderId)) {
        for (const reason of reasons) addCatchUpReason(senderId, catchUpReasonOfCheck(reason))
        return
      }
      const binding = guiMms.getWindowBindingForSender(senderId)
      if (!binding) {
        for (const reason of reasons) addCatchUpReason(senderId, catchUpReasonOfCheck(reason))
        await catchUpWindow(senderId)
        return
      }
      const activeId = presentationForSender(senderId).getActiveThreadId()
      const { tracker, order } = activityForWindow(win, binding.profileId)
      const answersGap = reasons.includes('gap')
      if (activeId && computerWait.waiting(senderId, activeId)) {
        // The shown thread's computer cannot be reached and its own wait reads it again. A gap reads every thread's
        // status, which answers the gap flag: the flag a failed read left would otherwise ask again on every update.
        if (answersGap) {
          try {
            await readStatuses(win, binding.profileId, true)
            if (!win.isDestroyed()) {
              const snap = tracker.getSnapshot()
              sentActivityBySender.set(senderId, { ...snap })
              win.webContents.send('threads:activity', snap)
            }
          } catch (error) {
            linkLog.write('check.failed', { window: senderId, reasons, read: 'activity', error: describeLinkError(error) })
          }
        }
        return
      }
      if (!activeId) {
        // With no thread open, a gap is answered by reading every thread's status (it clears the gap flag).
        if (answersGap) {
          addCatchUpReason(senderId, 'live-gap')
          await catchUpWindow(senderId)
        }
        return
      }
      // The status read starts first: it clears the gap flag as it starts, so the updates that arrive while the
      // statuses below are read do not ask for a second check of the same gap.
      const statusRead = guiMms.turnStatusForSender(senderId, activeId, answersGap)
      statusRead.catch(() => undefined)
      if (answersGap) {
        // Every thread's status is small to read: after a gap the sidebar's marks are the service's again.
        try {
          await readStatuses(win, binding.profileId, false)
          if (!win.isDestroyed()) {
            const snap = tracker.getSnapshot()
            sentActivityBySender.set(senderId, { ...snap })
            win.webContents.send('threads:activity', snap)
          }
        } catch (error) {
          linkLog.write('check.failed', { window: senderId, reasons, read: 'activity', error: describeLinkError(error) })
        }
      }
      const status = await statusRead
      const held = turnStateMapFor(binding.profileId).get(activeId)
      const shownActive = isTurnStoppable(held) || isThreadActivityActive(tracker.getState(activeId))
      const serviceActive = status.turnState
        ? isTurnStoppable(status.turnState)
        : status.activeTurn.active || status.activeTurn.running
      // What main applied after the service read wins over the answer: the window is not behind on it. Nor on a copy of
      // another computer's thread kept on disk, which says what its turn was when last read here.
      const turnCurrent = status.savedCopy === true || !answerApplies(binding.profileId, 'turn', status, activeId)
      const statusCurrent = !order.mayApply('activity', status, activeId)
      const behind: string[] = []
      if (!turnCurrent && (status.turnState ? turnBehind(held, status.turnState, status.turnHeld) : isTurnStoppable(held) !== serviceActive)) behind.push('turn-differs')
      if (!turnCurrent && !statusCurrent && shownActive && !serviceActive && status.activity !== undefined && !isThreadActivityActive(status.activity as ThreadActivityState)) behind.push('ended')
      if (!behind.length) {
        // The thread's activity tells a turn that is running, or a finished turn whose thread still works (its
        // subagents, a checkpoint), from a window that shows Working the service does not.
        if (reasons.includes('quiet')) linkLog.write('check.running', { window: senderId, thread: activeId, reasons, phase: status.turnState?.phase ?? null, activity: status.activity ?? null, shown: tracker.getState(activeId) ?? 'idle', newer: turnCurrent || undefined })
        return
      }
      linkLog.write('check.behind', { window: senderId, thread: activeId, reasons, found: behind, shown: held?.phase ?? null, service: status.turnState?.phase ?? null })
      for (const reason of reasons) addCatchUpReason(senderId, catchUpReasonOfCheck(reason))
      await catchUpWindow(senderId)
    } catch (error) {
      const activeId = presentationForSender(senderId).getActiveThreadId()
      // The shown thread's computer cannot be reached: reading it in full now would fail the same way. Its wait reads
      // it once that computer may be back.
      const retryInMs = activeId && isQualifiedId(activeId) && waitsForComputer(error) ? computerWait.failed(senderId, activeId) : undefined
      linkLog.write('check.failed', { window: senderId, reasons, error: describeLinkError(error), retryInMs })
      // A failed status check cannot say that the transcript is current. Read it in full or let the window's
      // reopening do so if the connection closed.
      if (retryInMs === undefined && reasons.includes('gap')) requestCatchUp(senderId, 'live-gap')
    } finally {
      if (reasons.includes('quiet')) quietWatch.checked(senderId)
    }
  })
  /** Runs the cheap check for a window; `reason` says why, in the log. */
  function requestCheck(senderId: number, reason: string): void {
    if (isPillSender(senderId)) return
    let reasons = checkReasons.get(senderId)
    if (!reasons) {
      reasons = new Set()
      checkReasons.set(senderId, reasons)
    }
    reasons.add(reason)
    void checkWindow(senderId)
  }

  const quietWatch = new QuietTurnWatch({
    onQuiet: (senderId) => requestCheck(senderId, 'quiet')
  })

  guiMms.on('window-resnapshot', ({ senderId, subscribed }: { senderId: number; subscribed?: boolean }) => {
    const win = windowBySender(senderId)
    if (win && !win.isDestroyed()) win.webContents.send('meetings:activeChanged')
    if (isPillSender(senderId)) {
      void catchUpPill(senderId)
      return
    }
    // The service's replay no longer held what the window missed: read it all again.
    if (subscribed) {
      requestCatchUp(senderId, 'gap')
      return
    }
    // A gap in live events is mostly the service replacing a waiting streamed update with its newer copy, which
    // arrives next: the cheap check answers it, and reads the thread again only if the window really is behind.
    // While a streaming reply is replaced like this many times a turn, its transcript is not sent again each time.
    if (dropTurnEnd?.cutting()) return
    requestCheck(senderId, 'gap')
  })
  // The window's own connection dropped and was opened again: everything since is unknown.
  guiMms.on('window-session-reopened', ({ senderId }: { senderId: number }) => {
    sentActivityBySender.delete(senderId)
    // What the window remembers of where its threads work may have changed meanwhile (`app.onWindowReconnected`).
    const win = windowBySender(senderId)
    if (win && !win.isDestroyed()) {
      win.webContents.send('app:windowReconnected')
      win.webContents.send('meetings:activeChanged')
    }
    if (isPillSender(senderId)) {
      void catchUpPill(senderId)
      return
    }
    connectionWait.clear(senderId)
    requestCatchUp(senderId, 'reconnected')
  })
  // A window subscribed to its profile's updates: a counter that started again voids the numbers held for it.
  guiMms.on('window-subscribed', ({ senderId, profileId, instance, sequence, how }: { senderId: number; profileId: string; instance?: string; sequence: number; how?: string }) => {
    orderFor(profileId).subscribed(instance, sequence)
    const win = windowBySender(senderId)
    if (win && windows.roleOf(win) === 'pill') activityForWindow(win, profileId).order.subscribed(instance, sequence)
    // The window's connection is open: a catch-up that waited for it runs now, once. A reopened one runs it as
    // `window-session-reopened`, which follows.
    const waited = connectionWait.clear(senderId)
    if (waited && how !== 'reopened') void catchUpWindow(senderId)
    // A window's first connection: the window reads everything as it starts, so a catch-up asked before it had one
    // (the service came up after the window) has nothing to add.
    else if (how === 'opened') {
      catchUpReasons.delete(senderId)
      catchUpWaiting.delete(senderId)
    }
  })

  // Windows becoming visible again, and their renderer or graphics process being replaced.
  const VISIBLE_CHECK_MIN_MS = 5_000
  const lastVisibleCheck = new Map<number, number>()
  const visibleAgain = (senderId: number, reason: string): void => {
    const now = Date.now()
    if (now - (lastVisibleCheck.get(senderId) ?? 0) < VISIBLE_CHECK_MIN_MS) return
    lastVisibleCheck.set(senderId, now)
    requestCheck(senderId, reason)
  }
  const applySoftwareRenderingToWindow = (win: BrowserWindow, software: boolean): void => {
    if (win.isDestroyed()) return
    const run = (win.webContents as { executeJavaScript?: (code: string) => Promise<unknown> } | undefined)?.executeJavaScript
    if (typeof run !== 'function') return
    const code = software
      ? "document.documentElement.dataset.softwareRendering = 'true'"
      : "delete document.documentElement.dataset.softwareRendering"
    void Promise.resolve(run.call(win.webContents, code)).catch(() => { /* window navigated or closed */ })
  }
  const broadcastSoftwareRendering = (software: boolean): void => {
    for (const win of BrowserWindow.getAllWindows()) applySoftwareRenderingToWindow(win, software)
  }
  const watchedWindows = new WeakSet<BrowserWindow>()
  const watchWindow = (win: BrowserWindow): void => {
    if (watchedWindows.has(win) || typeof (win as { on?: unknown }).on !== 'function') return
    watchedWindows.add(win)
    const senderId = win.webContents.id
    let rendererGone = false
    win.on('show', () => visibleAgain(senderId, 'shown'))
    win.on('restore', () => visibleAgain(senderId, 'restored'))
    win.on('focus', () => visibleAgain(senderId, 'focused'))
    // A key or a click: a request the window makes soon after is the person's (after the service connection gave up,
    // only those try it again).
    win.webContents.on('input-event', (_event, input) => {
      const type = (input as { type?: string } | undefined)?.type
      if (type === 'mouseDown' || type === 'keyDown' || type === 'rawKeyDown') guiMms.notePersonInput?.(senderId)
    })
    win.on('unresponsive', () => linkLog.write('window.unresponsive', { window: senderId }))
    win.on('responsive', () => {
      linkLog.write('window.responsive', { window: senderId })
      requestCheck(senderId, 'responsive-again')
    })
    // A new page (a reload, a navigation) or a crashed one lets go of what the old page showed: the service is told for
    // the selected thread and the side panel's (an incognito chat is deleted once no window shows it), and the side
    // panel's focus goes with the page. The selection itself stays: the new page catches up on it and shows it, and
    // focuses it again once it has loaded (`did-finish-load`), as its start also does (`bootstrapPresentation`).
    let refocusOnLoad = false
    const releaseShownThreads = (): void => {
      const presentation = presentationForSender(senderId)
      const shown = presentation.getShownThreadIds()
      if (!shown.length) return
      for (const threadId of shown) presentation.setSideThreadFocused(threadId, false)
      refocusOnLoad = presentation.getActiveThreadId() !== null
      for (const threadId of shown) {
        try {
          // Through this window's own connection, which holds what it shows.
          void guiMms.runWithSender(win.webContents, () => guiMms.request('threads.focus', { threadId, focused: false })).catch(() => undefined)
        } catch {
          // The window is gone: its connection closing lets go of the rest.
        }
      }
    }
    const refocusSelection = (): void => {
      if (!refocusOnLoad) return
      refocusOnLoad = false
      const threadId = presentationForSender(senderId).getActiveThreadId()
      if (!threadId) return
      try {
        void guiMms.runWithSender(win.webContents, () => guiMms.request('threads.focus', { threadId, focused: true })).catch(() => undefined)
      } catch {
        // The window is gone.
      }
    }
    win.webContents.on('did-start-navigation', (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) releaseShownThreads()
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      rendererGone = true
      linkLog.write('renderer.gone', { window: senderId, reason: details?.reason, exitCode: details?.exitCode })
      releaseShownThreads()
    })
    win.webContents.on('did-finish-load', () => {
      refocusSelection()
      refreshSoftwareRendering(
        () => readGpuFeatureStatus(app),
        (software) => applySoftwareRenderingToWindow(win, software),
        true
      )
      if (!rendererGone) return
      rendererGone = false
      // The new page reads its threads as it starts; this checks the shown turn once it has.
      const timer = setTimeout(() => requestCheck(senderId, 'renderer-replaced'), 3_000)
      ;(timer as { unref?: () => void }).unref?.()
    })
    win.on('closed', () => {
      quietWatch.forget(senderId)
      lastVisibleCheck.delete(senderId)
      sentActivityBySender.delete(senderId)
      const timer = catchUpTimers.get(senderId)
      if (timer) clearTimeout(timer)
      catchUpTimers.delete(senderId)
      catchUpReasons.delete(senderId)
      catchUpWaiting.delete(senderId)
      connectionWait.clear(senderId)
      repeatedFailures.ended(`catch-up:${senderId}`)
    })
  }
  for (const win of BrowserWindow.getAllWindows()) watchWindow(win)
  refreshSoftwareRendering(() => readGpuFeatureStatus(app), broadcastSoftwareRendering, true)
  app.on('browser-window-created', (_event, win) => watchWindow(win))
  app.on('child-process-gone', (_event, details) => {
    if (details?.type !== 'GPU') return
    const gpuHealth = handleGpuProcessGone(
      details.reason,
      details.exitCode,
      () => readGpuFeatureStatus(app),
      broadcastSoftwareRendering
    )
    linkLog.write('gpu.gone', {
      reason: details.reason,
      exitCode: details.exitCode,
      crashes: gpuHealth.crashes,
      softwareFallback: gpuHealth.softwareFallback
    })
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) requestCheck(win.webContents.id, 'gpu-replaced')
    }
  })
  app.on('gpu-info-update', () => {
    refreshSoftwareRendering(() => readGpuFeatureStatus(app), broadcastSoftwareRendering)
  })

  // Same burst for the base connection, and each run here costs three requests.
  const resnapshotBase = coalescedRunner(async (_key: 'base') => {
    const activeId = currentPresentation().getActiveThreadId()
    if (!activeId || !guiMms.connected) return
    try {
      const snap = await guiMms.snapshotThread(activeId)
      const full = snap as {
        agents?: unknown[]
        tasks?: unknown[]
        pendingQuestions?: Array<{ requestId: string; questions: unknown; approval?: unknown; wait?: false }>
      }
      syncDaemonTurnSnapshot(snap)
      broadcastThreadSnapshot(
        activeId,
        {
          messages: snap.messages,
          queue: snap.queue,
          connectionFailed: snap.connectionFailed,
          agents: full.agents,
          tasks: full.tasks,
          earlier: snap.earlier
        },
        broadcast,
        // The window's own selection (`currentPresentation`): checked against the base state, the selected thread
        // looked unselected, and its view (and its earlier-messages pointer) was dropped.
        currentPresentation()
      )
      for (const q of full.pendingQuestions ?? []) {
        broadcast('orchestrator:questionsPending', {
          requestId: q.requestId,
          questions: q.questions,
          threadId: activeId,
          ...(q.approval ? { approval: q.approval } : {}),
          ...(q.wait === false ? { wait: false } : {})
        })
      }
      const projects = await guiMms.request<{ projects: unknown[] }>('projects.list')
      const threads = await guiMms.request<{ threads: unknown[] }>('threads.list')
      broadcast('projects:updated', projects.projects)
      broadcast('threads:updated', threadListPayload(threads))
      guiMms.clearResnapshotFlag()
    } catch (err) {
      console.error('resnapshot failed:', err)
    }
  })
  guiMms.on('resnapshot', (event?: { reason?: string }) => {
    // A reconnect may be to a restarted service: provider operations the windows wait on are gone.
    if (event?.reason?.startsWith('reconnect')) {
      broadcast('providers:serviceRestarted', null)
      // Each window's own connection carries its threads' updates: check what every window shows against the
      // service. A window whose connection also dropped is caught up when that one is opened again.
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) requestCheck(win.webContents.id, 'service-reconnected')
      }
    }
    void resnapshotBase('base')
  })

  browserView.init(getMainWindow, (state) => broadcast('browser:state', state))

  // ── Orchestrator / queue (protocol) ──────────────────────────────────────

  const runSend = async (
    request: OrchestratorSendInput,
    threadId: string | null
  ): Promise<unknown> => {
    const targetThreadId = threadId ?? currentPresentation().getActiveThreadId()
    if (!targetThreadId) return { message: '', actions: [], requestAcknowledged: false, error: serializeAppError(knownAppError({ code: 'thread_not_selected', message: 'Select a thread before sending.' }, { category: 'invalid', retryable: false })) }
    // A message to the thread moves on: an answer there that has not gone through yet is not sent later.
    answerSender.cancelThread(targetThreadId)
    const previousBusyThreadId = activityTrackerFor().getBusyThreadId()
    const previousActivity = activityTrackerFor().getState(targetThreadId)
    activityTrackerFor().setBusyThreadId(targetThreadId)
    setThreadActivity(targetThreadId, 'processing')
    try {
      const body = normalizeSendContent(request)
      const requestId = body.requestId ?? randomUUID()
      // SPEC §16.4: a continuation of a run is `continue:<runId>`, so a second click replays the first. Only the
      // receipt key: `requestId` stays the send's own (a slash workflow's receipt, 64 characters at most).
      const clientRequestId = body.continuationOfRunId ? `continue:${body.continuationOfRunId}` : requestId
      const result = await sendWithSpokenHint<{ queued?: boolean; heldByPause?: boolean; message?: string }>(
        'orchestrator.send',
        {
          threadId: targetThreadId,
          content: body.content,
          requestId,
          // The composer sends a message again with the same id only when it may have arrived, so the
          // service answers with the run it already has instead of running it twice.
          clientRequestId,
          mode: body.mode,
          images: body.images,
          ...routedSendFiles(targetThreadId, body.files),
          source: 'gui',
          ...(body.conversationBranchId ? { conversationBranchId: body.conversationBranchId } : {}),
          ...(body.continuationOfRunId ? { continuationOfRunId: body.continuationOfRunId, ...(body.acknowledgeUncertain ? { acknowledgeUncertain: true } : {}) } : {}),
          ...(body.expect ? { expect: body.expect } : {}),
          // Steer goes with the message, to a thread here or on another computer (whose router sends an older one the
          // message, then sends it now).
          ...(body.steer ? { steer: true, ...(body.steerRunId ? { steerRunId: body.steerRunId } : {}) } : {}),
          // Opt-in: answer once the run is committed, so a caller that watches the turn is not held for all of it.
          ...(body.await === 'ack' ? { await: 'ack' } : {})
        },
        body.spoken
      )
      if (result.heldByPause) {
        // The message waits behind a usage-limit pause: nothing started, so the thread shows what it showed before.
        // Only this send's own marking is undone: another thread's turn may have started or ended meanwhile.
        if (activityTrackerFor().getBusyThreadId() === targetThreadId) activityTrackerFor().setBusyThreadId(previousBusyThreadId)
        setThreadActivity(targetThreadId, previousActivity ?? 'paused')
      } else if (result.queued) {
        setThreadActivity(targetThreadId, 'processing')
      }
      return result
    } catch (err) {
      // A send to another computer that was not confirmed: the window reads the thread in view again.
      noteUncertainOutcome(err)
      const { error, answer } = guiSendFailureAnswer(err)
      if (answer.requestAcknowledged === false) {
        setThreadActivity(targetThreadId, 'idle')
        activityTrackerFor().setBusyThreadId(null)
      }
      console.error('GUI chat request failed', errorDiagnostic(error, 'orchestrator.send'))
      return answer
    }
  }

  registerHandler('orchestrator:send', async (_e, request: OrchestratorSendInput) =>
    runSend(request, currentPresentation().getActiveThreadId())
  )
  registerHandler(
    'orchestrator:sendToThread',
    async (_e, threadId: string, request: OrchestratorSendInput) => runSend(request, threadId)
  )

  // A side chat's whole transcript: the newest page, then each older page before it until none is left. The panel
  // keeps every row, so a replacement that begins at a row it holds keeps the shared rows before it.
  registerHandler('orchestrator:getMessages', async (_e, threadId?: string) => {
    const id = threadId ?? currentPresentation().getActiveThreadId()
    if (!id) return []
    const snap = await guiMms.snapshotThread(id)
    let messages = snap.messages as unknown[]
    let earlier = snap.earlier
    while (earlier) {
      const page = await guiMms.request<{ messages: unknown[]; earlier?: { before: string; count: number } }>(
        'thread.messages',
        withThreadId({ before: earlier.before, limit: EARLIER_PAGE_MESSAGES }, id)
      )
      if (!page.messages.length) break
      messages = [...page.messages, ...messages]
      earlier = page.earlier
    }
    return messages
  })

  registerHandler(
    'orchestrator:getContextUsage',
    async (_e, request?: OrchestratorContextUsageInput) => {
      // The thread the window shows, named by the window: right after a switch the active thread here may
      // still be the one before.
      const named = typeof request === 'object' && typeof request?.threadId === 'string' && request.threadId ? request.threadId : undefined
      const threadId = named ?? currentPresentation().getActiveThreadId()
      const body =
        typeof request === 'string'
          ? { draftInput: request, threadId }
          : {
              draftInput: request?.draftInput ?? '',
              mode: request?.mode,
              threadId
            }
      return guiMms.request('orchestrator.contextUsage', body)
    }
  )

  // A person's answer is sent again quietly while the computer that asked is busy or out of reach, always with the
  // same key, so it is taken once (`questionAnswerSender`).
  const answerSender = createQuestionAnswerSender({
    attempt: ({ requestId, answers, threadId, attachments, clientRequestId }) =>
      guiMms.request<QuestionAnswerOutcome>('orchestrator.answerQuestions', withThreadId({
        requestId,
        answers,
        clientRequestId,
        // Images sent with the answers, by question id; the daemon checks them.
        ...(attachments && typeof attachments === 'object' && Object.keys(attachments).length ? { attachments: attachments as UserQuestionAttachments } : {})
      }, threadId)),
    describe: (error) => {
      // This app's link to the service is down for now (it reconnects): nothing was sent.
      if (error instanceof Error && error.message === 'Not connected') return { code: 'service_connection_lost', message: error.message }
      const known = guiChatRequestError(error)
      return { code: known.code, message: known.message }
    },
    log: (line) => console.warn(line)
  })
  const answerQuestions = async (requestId: string, answers: UserQuestionAnswers, threadId?: unknown, attachments?: unknown): Promise<QuestionAnswerOutcome> => {
    const res = await answerSender.send({ requestId, answers, threadId, attachments })
    const busy = activityTrackerFor().getBusyThreadId()
    if (res.ok && busy) setThreadActivity(busy, 'processing')
    return res
  }
  registerHandler(
    'orchestrator:answerQuestions',
    async (_e, requestId: string, answers: UserQuestionAnswers, threadId?: unknown) => {
      const outcome = await answerQuestions(requestId, answers, threadId)
      // Not through (still being sent, or refused on the way): the request still waits, so the caller keeps its prompt,
      // as it does for any call that fails.
      if (!outcome.ok && (outcome.reason === 'not_sent' || outcome.reason === 'failed')) throw new Error(outcome.message ?? 'The answer was not sent.')
      return outcome.ok
    }
  )
  // The same answer with its outcome: when another client answered a saved approval request first,
  // the card says who decided what (SPEC §17.4).
  registerHandler(
    'orchestrator:answerQuestionsDetailed',
    async (_e, requestId: string, answers: UserQuestionAnswers, threadId?: unknown, attachments?: unknown) => answerQuestions(requestId, answers, threadId, attachments)
  )
  registerHandler('orchestrator:dismissQuestions', async (_e, requestId: string, threadId?: unknown) => {
    // Dismissed: an answer to it that has not gone through yet is never sent later.
    answerSender.cancel(requestId)
    const res = await guiMms.request<{ ok: boolean }>('orchestrator.dismissQuestions', withThreadId({
      requestId
    }, threadId))
    return res.ok
  })
  // A thread's saved approval requests and their answers, which its transcript shows where they were asked.
  registerHandler('orchestrator:approvalRequests', async (_e, threadId: string) => {
    const res = await guiMms.request<{ requests: ThreadApprovalRequest[] }>('threads.approvalRequests', { threadId })
    return res.requests
  })
  // Every thread's waiting questions and approval requests, so the sidebar can tell which threads wait for an approval.
  // Given a thread, only its own: a thread of another computer is read there (`orchestrator.pendingQuestions` routes).
  registerHandler('orchestrator:pendingQuestions', async (_e, threadId?: string) => {
    const res = await guiMms.request<{ pending: PendingUserQuestions[] }>('orchestrator.pendingQuestions', withThreadId({}, threadId))
    return res.pending
  })

  registerHandler('orchestrator:abort', async (_e, threadId?: string) => {
    const id = threadId ?? currentPresentation().getActiveThreadId()
    if (!id) return false
    const res = await guiMms.request<{ ok: boolean }>('orchestrator.abort', { threadId: id })
    return res.ok
  })

  registerHandler('orchestrator:steer', async (_e, text: string, threadId?: string): Promise<OrchestratorSteerResult> => {
    const id = threadId ?? currentPresentation().getActiveThreadId()
    if (!id) return false
    try {
      const res = await guiMms.request<{ ok: boolean; steered?: boolean; queued?: boolean }>('orchestrator.steer', {
        threadId: id,
        text: String(text ?? '')
      })
      // Queued instead (the running turn could not take it): said apart, so the composer does not call it steered.
      if (res.ok && res.steered === false && res.queued) return 'queued'
      return res.ok
    } catch (err) {
      noteUncertainOutcome(err)
      const error = guiChatRequestError(err)
      if (error.code === 'outcome_uncertain' || error.code === 'workspace_connection_lost') return 'uncertain'
      return { refused: true, code: error.code, message: error.message }
    }
  })

  registerHandler('orchestrator:steerNow', async (_e, request: { threadId: string; runId: string; holdGeneration: number; itemIds: string[]; clientRequestId: string }) => {
    const res = await guiMms.request<{ ok: boolean; reason?: string }>('orchestrator.steerNow', {
      threadId: String(request?.threadId ?? ''),
      runId: String(request?.runId ?? ''),
      holdGeneration: Number(request?.holdGeneration),
      itemIds: Array.isArray(request?.itemIds) ? request.itemIds.map(String) : [],
      clientRequestId: String(request?.clientRequestId ?? '')
    })
    return { ok: res.ok === true, ...(res.reason ? { reason: res.reason } : {}) }
  })

  registerHandler('orchestrator:isTurnActive', async (_e, threadId?: string) => {
    const id = threadId ?? currentPresentation().getActiveThreadId()
    if (!id) return false
    const res = await guiMms.request<{ active: boolean }>('orchestrator.isTurnActive', {
      threadId: id
    })
    return res.active === true
  })

  registerHandler('turn:getSnapshot', async () => getTurnSnapshot())
  registerHandler('turns:getState', async () => getTurnSnapshot())

  registerHandler('orchestrator:retryConnection', async (_e, threadId?: string) => {
    const res = await guiMms.request<{ ok: boolean }>('orchestrator.retry', {
      threadId: threadId ?? currentPresentation().getActiveThreadId() ?? undefined
    })
    return res.ok
  })

  registerHandler('orchestrator:trustSetupFolder', async (_e, threadId: string, at?: string) =>
    await guiMms.request<{ path: string; added: boolean }>('orchestrator.trustSetupFolder', { threadId, ...(typeof at === 'string' ? { at } : {}) })
  )
  registerHandler('orchestrator:retrySetup', async (_e, threadId: string) => {
    return await guiMms.request<{ ok: boolean; queued: boolean }>('orchestrator.retrySetup', { threadId })
  })

  registerHandler('queue:list', async (_e, threadId: string) => {
    const res = await guiMms.request<{ items: unknown[] }>('queue.list', { threadId })
    return res.items
  })
  registerHandler(
    'queue:enqueue',
    async (_e, threadId: string, request: OrchestratorSendInput) => {
      const body = normalizeSendContent(request)
      const res = await sendWithSpokenHint<{ item: unknown }>(
        'queue.enqueue',
        {
          threadId,
          content: body.content,
          requestId: body.requestId ?? randomUUID(),
          mode: body.mode,
          images: body.images,
          ...routedSendFiles(threadId, body.files),
          source: 'gui'
        },
        body.spoken
      )
      return res.item
    }
  )
  registerHandler('queue:remove', async (_e, threadId: string, itemId: string) => {
    const res = await guiMms.request<{ removed: unknown }>('queue.remove', {
      threadId,
      itemId
    })
    return res.removed
  })
  // Replaces a queued message's text; it keeps its place in the queue. With `expectedContent` (the content the
  // edit started from), text that changed meanwhile (another window, another computer) is not overwritten: the
  // message is read with the queue's revision, and the edit names that revision so nothing can change in between.
  registerHandler('queue:edit', async (_e, threadId: string, itemId: string, content: string, expectedContent?: unknown): Promise<QueueEditResult> => {
    if (typeof expectedContent !== 'string') {
      const res = await guiMms.request<{ item: QueuedMessage }>('queue.edit', { threadId, itemId, content })
      return { item: res.item }
    }
    for (let attempt = 1; ; attempt += 1) {
      const listed = await guiMms.request<{ items: QueuedMessage[]; revision?: string }>('queue.list', { threadId })
      const current = listed.items.find((item) => item.id === itemId)
      if (current && current.content !== expectedContent) return { item: current, changed: true }
      try {
        const res = await guiMms.request<{ item: QueuedMessage }>('queue.edit', {
          threadId,
          itemId,
          content,
          ...(listed.revision ? { expectedRevision: listed.revision } : {})
        })
        return { item: res.item }
      } catch (error) {
        // Another message of the queue changed between the read and the edit: read it again.
        if ((error as { code?: unknown } | null)?.code !== 'revision_mismatch' || attempt >= 3) throw error
      }
    }
  })
  registerHandler('queue:reorder', async (_e, threadId: string, orderedIds: string[]) => {
    const res = await guiMms.request<{ items: unknown[] }>('queue.reorder', {
      threadId,
      orderedIds
    })
    return res.items
  })
  registerHandler('queue:promoteToSteer', async (_e, threadId: string, itemId: string) => {
    const res = await guiMms.request<{ ok: boolean; notice?: 'compaction_finished' }>('queue.promoteToSteer', {
      threadId,
      itemId
    })
    return { ok: res.ok, ...(res.notice ? { notice: res.notice } : {}) }
  })

  // ── Projects / threads (protocol) ────────────────────────────────────────

  registerHandler('workspace:getStatus', async (_e, threadId: string, fresh?: boolean) =>
    guiMms.request('workspace.getStatus', { threadId }, undefined, { fresh: fresh === true })
  )
  registerHandler('workspace:restore', async (_e, threadId: string, expectedJournalGeneration?: number) =>
    guiMms.request('workspace.restore', { threadId, expectedJournalGeneration })
  )
  // The window asks the person before it calls this.
  registerHandler('workspace:discardPendingChanges', async (_e, threadId: string) =>
    guiMms.request('workspace.discardPendingChanges', { threadId, confirmed: true })
  )
  // `view: 'prompts'` asks for only what the thread's prompts show (`PromptHistory`).
  registerHandler('actions:list', async (_e, threadId: string, options?: { view?: unknown }) =>
    guiMms.request('actions.list', options?.view === PROMPT_HISTORY_VIEW ? { threadId, view: PROMPT_HISTORY_VIEW } : { threadId })
  )
  registerHandler('review:files', async (_e, params: Record<string, unknown>) => guiMms.request('review.files', params))
  registerHandler('review:file', async (_e, params: Record<string, unknown>) => guiMms.request('review.file', params))
  registerHandler('review:turnFile', async (_e, params: Record<string, unknown>) => guiMms.request('review.turnFile', params))
  registerHandler('actions:pin', async (_e, params: Record<string, unknown>) => guiMms.request('actions.pin', params))
  registerHandler('actions:configureRetention', async (_e, params: Record<string, unknown>) => guiMms.request('actions.configureRetention', params))
  registerHandler('actions:sweepRetention', async (_e, threadId: string) => guiMms.request('actions.sweepRetention', { threadId }))
  registerHandler('actions:undoLatest', async (_e, threadId: string, expectedJournalGeneration: number, expectedTurnId?: string) =>
    withPendingChangesFailure(() => guiMms.request('actions.undoLatest', { threadId, expectedJournalGeneration, expectedTurnId }))
  )
  registerHandler('actions:revertCode', async (_e, params: Record<string, unknown>) =>
    guiMms.request('actions.revertCode', params)
  )
  registerHandler('actions:redo', async (_e, threadId: string, expectedJournalGeneration: number) =>
    withPendingChangesFailure(() => guiMms.request('actions.redo', { threadId, expectedJournalGeneration }))
  )
  registerHandler('actions:fork', async (_e, params: Record<string, unknown>) =>
    guiMms.request('actions.fork', params)
  )
  registerHandler('actions:activateBranch', async (_e, params: Record<string, unknown>) =>
    guiMms.request('actions.activateBranch', params)
  )
  registerHandler('publish:start', async (_e, params: Record<string, unknown>) =>
    guiMms.request('publish.start', params)
  )
  registerHandler('operations:abort', async (_e, params: Record<string, unknown>) =>
    guiMms.request('operations.abort', params)
  )
  registerHandler('operations:recover', async (_e, threadId: string) =>
    guiMms.request('operations.recover', { threadId })
  )
  registerStorageHandler('storage:policy', async () => guiMms.request('storage.policy', {}))
  registerStorageHandler('storage:reviewDismiss', async () => guiMms.request('storage.reviewDismiss', {}))
  registerStorageHandler('storage:configure', async (_e, policy: unknown) => guiMms.request('storage.configure', { policy }))
  // The dry run measures what a run would remove, so it can take as long as the scan phase of a run.
  registerStorageHandler('storage:cleanupPlan', async () => guiMms.request('storage.cleanup.plan', {}, 5 * 60_000))
  // A run may purge large trees; it must not hit the 60 s default.
  registerStorageHandler('storage:cleanupRun', async (_e, token?: unknown) => guiMms.request('storage.cleanup.run', token === undefined ? {} : { token }, 15 * 60_000))
  registerStorageHandler('storage:cleanupLastReport', async () => guiMms.request('storage.cleanup.lastReport', {}))
  // Settings → Storage → Worktree folder. The folder is picked here, with the system's folder picker, and checked by the daemon.
  registerStorageHandler('storage:worktreeFolder', async () => guiMms.request('storage.worktreeFolder', {}))
  registerStorageHandler('storage:chooseWorktreeFolder', async (event) => {
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose a folder for new worktrees',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return guiMms.request('storage.setWorktreeFolder', { folder: result.filePaths[0] })
  })
  registerStorageHandler('storage:resetWorktreeFolder', async () => guiMms.request('storage.setWorktreeFolder', { folder: null }))
  // The first call on a profile measures it, which can take most of the scan budget.
  registerStorageHandler('storage:usage', async (_e, options?: { refresh?: boolean }) =>
    guiMms.request('storage.usage', options?.refresh === true ? { refresh: true } : {}, 120_000)
  )

  registerHandler('projects:list', async () => {
    const res = await guiMms.request<{ projects: unknown[] }>('projects.list')
    return res.projects
  })

  // With no folder, asks for one. A typed folder (New project) is opened as it is; with `create`, it is made first, as a
  // new empty project, and becomes a Git repository.
  registerHandler('projects:open', async (event, target?: { path?: unknown; create?: unknown }) => {
    let path: string
    const create = target?.create === true
    if (typeof target?.path === 'string') {
      path = expandFolderPath(target.path)
      if (create) await makeProjectFolder(path)
    } else {
      const win = windowBySender(event.sender.id)
      const result = win
        ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] })
      if (result.canceled || result.filePaths.length === 0) return null
      path = result.filePaths[0]!
    }
    const res = await guiMms.request<{ project: { id: string }; projects: unknown[] }>('projects.open', { path })
    if (create) {
      // The project is there either way; without Git (not installed, say) it is a plain folder.
      await guiMms.request('git.init', { projectId: res.project.id }).catch((error: unknown) => {
        console.warn('the new project could not be made a Git repository', error instanceof Error ? error.message : String(error))
      })
    }
    broadcast('projects:updated', res.projects)
    const threads = await guiMms.request<{ threads: unknown[] }>('threads.list')
    broadcast('threads:updated', threadListPayload(threads))
    return res.project
  })

  registerHandler('projects:remove', async (_e, projectId: string) => {
    const res = await guiMms.request<{ projects: unknown[] }>('projects.remove', {
      projectId
    })
    broadcast('projects:updated', res.projects)
  })
  registerHandler('projects:rename', async (_e, projectId: string, name: string) => {
    const res = await guiMms.request<{ project: unknown; projects: unknown[] }>(
      'projects.rename',
      { projectId, name }
    )
    broadcast('projects:updated', res.projects)
    return res.project
  })
  // Asks for the project's new folder, starting at its current one; null when cancelled.
  registerHandler('projects:changeFolder', async (event, projectId: string, defaultPath?: unknown) => {
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose the project folder',
      properties: ['openDirectory'],
      ...(typeof defaultPath === 'string' && defaultPath.length <= 4096 ? { defaultPath } : {})
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    const res = await guiMms.request<{ project: unknown; projects: unknown[] }>('projects.setPath', { projectId, path: result.filePaths[0] })
    broadcast('projects:updated', res.projects)
    return res.project
  })
  // A project of another computer: the folder there was picked by browsing that computer's folders, not in a picker here.
  registerHandler('projects:setFolder', async (_e, projectId: string, path: string) => {
    const res = await guiMms.request<{ project: unknown; projects: unknown[] }>('projects.setPath', { projectId, path })
    broadcast('projects:updated', res.projects)
    return res.project
  })
  registerHandler('projects:pin', async (_e, projectId: string, pinned: boolean) => {
    const res = await guiMms.request<{ project: unknown; projects: unknown[] }>(
      'projects.pin',
      { projectId, pinned }
    )
    broadcast('projects:updated', res.projects)
    return res.project
  })
  registerHandler('projects:trustGitSettings', async (_e, projectId: string) =>
    guiMms.request<{ filters: string[] }>('projects.trustGitSettings', { projectId })
  )
  // A project's icon: the daemon reads and checks the file and answers a data URL, so the window never reads files.
  registerHandler('projects:icon', async (_e, projectId: string) => {
    try {
      const res = await guiMms.request<{ icon: ProjectIconImage | null }>('projects.icon', { projectId })
      // The next launch shows this icon before the service answers.
      warmStart?.noteProjectIcon(guiMms.getWindowBinding()?.profileId, projectId, res.icon ?? null)
      return res.icon ?? null
    } catch (error) {
      // A daemon from before project icons: the folder glyph.
      if ((error as { code?: unknown } | null)?.code === 'method_not_allowed') return null
      throw error
    }
  })
  registerHandler('projects:setIcon', async (_e, projectId: string, choice: ProjectIconChoice) => {
    const res = await guiMms.request<{ project: unknown; projects: unknown[] }>('projects.setIcon', {
      projectId,
      mode: choice?.mode,
      ...(choice?.mode === 'custom' ? { path: choice.path } : {})
    })
    broadcast('projects:updated', res.projects)
    return res.project
  })
  /** Settings → Computer use: the person picks a Cua Driver file; the page saves its path and the daemon checks it. */
  registerHandler('computerUse:chooseDriver', async (event) => {
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose Cua Driver',
      buttonLabel: 'Use this driver',
      properties: ['openFile'],
      ...(process.platform === 'win32' ? { filters: [{ name: 'Programs', extensions: ['exe'] }] } : {})
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  /** The icon file picker, starting in the project's folder. */
  registerHandler('projects:pickIcon', async (event, defaultPath: unknown) => {
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose an icon',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: [...PROJECT_ICON_EXTENSIONS] }],
      ...(typeof defaultPath === 'string' && defaultPath.length <= 4096 ? { defaultPath } : {})
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  // Theme wallpapers. The file dialog and the import are one step here, so the page never names a file; the daemon keeps
  // its own copy (`WallpaperStore`). Each call carries the profile it was made for, and the daemon refuses it once the
  // window shows another one.
  registerHandler('appearance:chooseWallpaper', async (event, profileId: unknown) => {
    const expectedProfileId = typeof profileId === 'string' ? profileId : guiMms.getWindowBinding()?.profileId
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose a wallpaper',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    const res = await guiMms.request<{ wallpaper: unknown }>('appearance.wallpaperImport', { path: result.filePaths[0], expectedProfileId })
    return res.wallpaper
  })
  registerHandler('appearance:importWallpaperBytes', async (_e, profileId: unknown, dataBase64: unknown) => {
    const res = await guiMms.request<{ wallpaper: unknown }>('appearance.wallpaperImportBytes', {
      dataBase64,
      expectedProfileId: typeof profileId === 'string' ? profileId : undefined
    })
    return res.wallpaper
  })
  registerHandler('appearance:readWallpaper', async (_e, profileId: unknown, id: unknown, bucket: unknown, offset: unknown) =>
    guiMms.request('appearance.wallpaperRead', {
      id,
      ...(bucket == null ? {} : { bucket }),
      offset,
      expectedProfileId: typeof profileId === 'string' ? profileId : undefined
    })
  )
  registerHandler('appearance:saveWallpaperCopy', async (_e, profileId: unknown, id: unknown, bucket: unknown, dataBase64: unknown, replace: unknown) => {
    const res = await guiMms.request<{ saved: boolean }>('appearance.wallpaperSaveCopy', {
      id,
      bucket,
      dataBase64,
      replace: replace === true,
      expectedProfileId: typeof profileId === 'string' ? profileId : undefined
    })
    return res.saved
  })
  /** The longest edge of the largest display, in physical pixels: the size of the wallpaper copy windows show. */
  registerHandler('appearance:displayLongEdge', () =>
    Math.max(0, ...screen.getAllDisplays().map((display) => Math.round(Math.max(display.size.width, display.size.height) * display.scaleFactor)))
  )
  if (!displaysWatched) {
    displaysWatched = true
    const changed = (): void => broadcast('appearance:displaysChanged', null)
    screen.on('display-added', changed)
    screen.on('display-removed', changed)
    screen.on('display-metrics-changed', changed)
  }
  registerHandler('projects:reorder', async (_e, projectIds: string[]) => {
    const res = await guiMms.request<{ projects: unknown[] }>('projects.reorder', {
      projectIds
    })
    broadcast('projects:updated', res.projects)
    return res.projects
  })
  registerHandler('projects:threads', async (_e, projectId: string) => {
    const res = await guiMms.request<{ threads: unknown[] }>('threads.list', { projectId })
    return res.threads
  })

  registerHandler('threads:list', async () => {
    const res = await guiMms.request<{ threads: unknown[] }>('threads.list', {})
    // Standalone only — filter when projectId omitted returns all; match prior listThreads()
    return (res.threads as { projectId?: string }[]).filter((t) => !t.projectId)
  })
  registerHandler('threads:listAll', async () => {
    const res = await guiMms.request<{ threads: unknown[] }>('threads.list')
    return res.threads
  })
  // The window's own fallback read, with the snapshot's version, so it is ordered like every pushed list.
  registerHandler('threads:listAllVersioned', async () => threadListPayload(await guiMms.request<{ threads: unknown[] }>('threads.list')))
  registerHandler('threads:active', () => currentPresentation().getActiveThreadId())
  // A window reads what every thread is doing from the service when it opens. The events it replays on connecting
  // are the service's last 512 (less when they are large), so after a long reply they hold no status at all, and the
  // sidebar showed no Done, Working or Input icon until some thread's status changed.
  registerHandler('threads:activity', async (event) => {
    const profileId = currentProfileKey()
    const { tracker, order } = activityForWindow(windowBySender(event.sender.id), profileId)
    try {
      const result = await guiMms.request<{ activity?: ThreadActivitySnapshot; revision?: number }>('activity.snapshot')
      const readOrder = orderInWindow(result)
      if (result?.activity && typeof result.activity === 'object' && !Array.isArray(result.activity)) {
        tracker.reconcileSnapshot(result.activity, (threadId) => Boolean(readOrder && !order.mayApply('activity', readOrder, threadId)))
      }
    } catch (error) {
      console.warn('thread statuses could not be read; showing the last ones received', error)
    }
    const snapshot = tracker.getSnapshot()
    if (getMainWindow()?.webContents.id === event.sender.id) {
      warmStart?.observe(guiMms.getWindowBinding()?.profileId, 'threads:activity', snapshot)
    }
    return snapshot
  })

  // The renderer calls this after it knows its trusted profile and subscribes.
  // Coalesce Strict Mode's concurrent effects without caching across reloads.
  const presentationBootstraps = new Map<string, Promise<void>>()
  registerHandler('threads:initialize', (event) => {
    if (isPillSender(event.sender.id)) throw new Error('The pill has its own thread view.')
    const binding = guiMms.getWindowBindingForSender(event.sender.id)
    if (!binding) throw new Error('Window MMS profile binding is unavailable')
    const key = `${event.sender.id}:${binding.profileId}:${binding.epoch}`
    const pending = presentationBootstraps.get(key)
    if (pending) return pending
    const isCurrent = (): boolean => {
      const current = guiMms.getWindowBindingForSender(event.sender.id)
      return !event.sender.isDestroyed() && current?.profileId === binding.profileId && current.epoch === binding.epoch
    }
    const target = (channel: string, data: unknown): void => {
      if (!isCurrent()) return
      if (channel === 'threads:updated') notificationThreads.note(binding.profileId, data)
      if (channel === 'projects:updated') notificationThreads.noteProjects(binding.profileId, data)
      warmStart?.observe(binding.profileId, channel, data)
      event.sender.send(channel, data)
    }
    warmStart?.noteProfile(binding.profileId)
    const promise = bootstrapPresentation(guiMms, currentPresentation(), target, {
      isCurrent,
      onTurnSnapshot: syncDaemonTurnSnapshot,
      // A new window opens on the thread this profile's window showed last, as its warm start showed it.
      preferThreadId: warmStart?.lastActiveThread(binding.profileId) ?? undefined
    }).finally(() => presentationBootstraps.delete(key))
    presentationBootstraps.set(key, promise)
    return promise
  })

  /** Monotonic generation so rapid switches drop stale snapshot replies. */
  let selectGeneration = 0

  const assertCanSelectThread = (senderId: number | null): void => {
    if (senderId !== null && isPillSender(senderId)) throw new Error('Open the thread in Mousse to select it.')
  }

  const selectThread = async (threadId: string): Promise<void> => {
    assertCanSelectThread(guiMms.getCurrentSenderId())
    const gen = ++selectGeneration
    const presentation = currentPresentation()
    const previous = presentation.getActiveThreadId()
    presentation.setActiveThreadId(threadId)
    // Publish selection immediately so the sidebar/highlight updates before the
    // (potentially large) thread.snapshot round-trip completes.
    broadcast('thread:selected', { id: threadId })
    // The thread's own read below says what its turn is now; an ended one held from before is not shown meanwhile.
    const turnProfile = currentProfileKey()
    const forgotten = forgetEndedTurn(threadId, turnProfile)

    // A shown thread stays loaded locally or keeps its stream from another computer. Let go only once neither pane shows it.
    if (previous && previous !== threadId && !presentation.showsSideThread(previous)) {
      void guiMms.request('threads.focus', { threadId: previous, focused: false }).catch(() => undefined)
    }
    if (!isQualifiedId(threadId)) void guiMms.request('threads.focus', { threadId, focused: true }).catch(() => undefined)
    if (isQualifiedId(threadId)) {
      try {
        await guiMms.request('threads.focus', { threadId, focused: true })
      } catch (error) {
        console.warn('threads.focus failed:', errorCodeOf(error))
      }
    }
    // Opening a thread clears its Done (on the computer that owns it, for every window). Nothing waits for it.
    void guiMms.request('threads.markSeen', { threadId }).catch(() => undefined)

    let snap: Awaited<ReturnType<typeof guiMms.snapshotThread>>
    try {
      snap = await guiMms.snapshotThread(threadId)
    } catch (error) {
      // Not read: the thread keeps the turn it had, unless it was opened again meanwhile (that open's read says).
      if (gen === selectGeneration || currentPresentation().getActiveThreadId() !== threadId) keepForgottenTurn(forgotten, turnProfile)
      throw error
    }
    // A newer select won the race — discard this snapshot.
    if (gen !== selectGeneration || currentPresentation().getActiveThreadId() !== threadId) {
      // Opened again meanwhile (a double click, or away and back): that open's read says its turn.
      if (currentPresentation().getActiveThreadId() !== threadId) keepForgottenTurn(forgotten, turnProfile)
      return
    }

    const full = snap as {
      activity?: import('../../shared/types').ThreadActivityState
    }
    // The runtime activity label is normally authoritative. During reconnects or
    // startup it can briefly lag the session snapshot, though; never clear a spinner
    // for a thread whose turn is still active.
    // Selecting a thread must not reset an activity state already tracked for it. The
    // snapshot only fills in a state when this GUI has not observed that thread yet;
    // otherwise an older/partial snapshot can dismiss its sidebar spinner.
    // Skip rebroadcasting the full activity map when we already track this thread —
    // that re-render used to hitch every switch even for idle chats.
    if (activityTrackerFor().getState(threadId) === undefined) {
      const hasPendingWork =
        snap.activeTurn.active ||
        snap.activeTurn.running ||
        snap.queue.length > 0 ||
        snap.claimed.length > 0
      const activity: import('../../shared/types').ThreadActivityState =
        full.activity && full.activity !== 'idle'
          ? full.activity
          : hasPendingWork
            ? 'processing'
            : 'idle'
      setThreadActivity(threadId, activity)
    }
    // The window's own selection, which `threads:select` just set (see `resnapshotBase`). The same path a catch-up
    // takes, so reopening a thread and catching up cannot disagree; a turn update that arrived while the service
    // loaded the thread is newer than this answer and stays (#1042).
    showThreadSnapshot(threadId, snap, { send: broadcast, presentation: currentPresentation(), order: orderInWindow(snap, threadId) })
    const senderId = guiMms.getCurrentSenderId()
    if (senderId !== null) noteShown(senderId)
    // Selecting a thread does not mutate the thread list — skip threads.list
    // (full project scan) on the hot path.
  }

  /**
   * After a call that changes this computer's threads, the daemon sends every window one `threads.updated`
   * itself, so the list in the reply is not broadcast again. A call another computer answered (a qualified id)
   * still is: that computer's rows would otherwise arrive only with its next list.
   */
  const broadcastIfRouted = (ids: ReadonlyArray<string | undefined>, reply: unknown, list: 'threads' | 'all' = 'threads'): void => {
    if (ids.some((id) => typeof id === 'string' && isQualifiedId(id))) broadcast('threads:updated', threadListPayload(reply, list))
  }

  /** `opts.node`: create the chat on another of the user's computers; the daemon sends the call there. */
  const createParams = (name: string | undefined, projectId: string | undefined, opts: { worktreeEnabled?: boolean; node?: string; localOnly?: boolean; incognito?: boolean; answeredAs?: ThreadAnsweredAsInput; expiresAt?: string; expiryStopsRun?: boolean; baseBranch?: string; started?: boolean; prepare?: boolean; rememberedChoices?: boolean; model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }; permissionMode?: PermissionMode; picked?: Array<'model' | 'permissionMode' | 'worktreeEnabled'> } | undefined) => ({
    name: name?.trim() || 'New Chat',
    projectId,
    ...(typeof opts?.worktreeEnabled === 'boolean' ? { worktreeEnabled: opts.worktreeEnabled } : {}),
    ...(typeof opts?.node === 'string' && opts.node ? { node: opts.node } : {}),
    // A private thread stays on this computer; the daemon refuses one sent to another computer.
    ...(opts?.localOnly === true ? { localOnly: true } : {}),
    // An incognito chat (`Thread.incognito`): private, in no project, deleted once no window shows it. Only this window's
    // own computer makes one.
    ...(opts?.incognito === true ? { incognito: true } : {}),
    ...(opts?.answeredAs !== undefined ? { answeredAs: opts.answeredAs } : {}),
    ...(typeof opts?.expiresAt === 'string' ? { expiresAt: opts.expiresAt, ...(opts.expiryStopsRun === true ? { expiryStopsRun: true } : {}) } : {}),
    // A new worktree started from another branch, on this computer or another (one too old to take it refuses the create).
    ...(typeof opts?.baseBranch === 'string' && opts.baseBranch ? { baseBranch: opts.baseBranch } : {}),
    // A new chat of this window takes its project's remembered choices; another computer is never asked to.
    ...(opts?.rememberedChoices === true && !opts.node ? { rememberedChoices: true } : {}),
    // The model and mode the composer shows; another computer's create takes neither, so they are set there afterwards.
    ...(opts?.model && !opts.node ? { model: opts.model } : {}),
    ...(typeof opts?.permissionMode === 'string' && !opts.node ? { permissionMode: opts.permissionMode } : {}),
    // Which of them the person picked, so only those are remembered for the project.
    ...(Array.isArray(opts?.picked) && opts.picked.length && !opts.node ? { picked: opts.picked } : {}),
    // A chat created for a message being sent is listed at once; a chat on another computer is listed when its message arrives.
    ...(opts?.started === true && !opts.node ? { started: true } : {}),
    // A chat on another computer made while its first message is typed: that computer makes its worktree at once.
    ...(opts?.prepare === true && opts.node ? { prepare: true } : {})
  })

  registerHandler('threads:create', async (_e, name?: string, projectId?: string, opts?: { worktreeEnabled?: boolean; node?: string; localOnly?: boolean; incognito?: boolean; answeredAs?: ThreadAnsweredAsInput; expiresAt?: string; expiryStopsRun?: boolean; baseBranch?: string; started?: boolean; prepare?: boolean; rememberedChoices?: boolean; model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }; permissionMode?: PermissionMode; picked?: Array<'model' | 'permissionMode' | 'worktreeEnabled'> }) => {
    const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>(
      'threads.create',
      createParams(name, projectId, opts)
    )
    if (opts?.node) broadcast('threads:updated', threadListPayload(res))
    else broadcastIfRouted([projectId], res)
    return res.thread
  })

  registerHandler(
    'threads:createAndSelect',
    async (event, name?: string, projectId?: string, opts?: { worktreeEnabled?: boolean; node?: string; localOnly?: boolean; incognito?: boolean; answeredAs?: ThreadAnsweredAsInput; expiresAt?: string; expiryStopsRun?: boolean; baseBranch?: string; started?: boolean; prepare?: boolean; rememberedChoices?: boolean; model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }; permissionMode?: PermissionMode; picked?: Array<'model' | 'permissionMode' | 'worktreeEnabled'> }) => {
      assertCanSelectThread(event.sender.id)
      const res = await guiMms.request<{ thread: { id: string }; threads: unknown[] }>(
        'threads.create',
        createParams(name, projectId, opts)
      )
      if (opts?.node) broadcast('threads:updated', threadListPayload(res))
      else broadcastIfRouted([projectId], res)
      await selectThread(res.thread.id)
      return res.thread
    }
  )

  registerHandler('threads:select', async (_event, threadId: string) => {
    await selectThread(threadId)
  })

  // The window shows the blank new-chat composer, which is no thread: the thread it showed is let go as a selection of
  // another thread lets it go, unless the side panel still shows it. An incognito chat is deleted once no window shows it.
  registerHandler('threads:showNone', async (event) => {
    assertCanSelectThread(event.sender.id)
    // A reply still on its way for the thread this window selected before is dropped, since the window no longer shows
    // that thread (`selectThread`); other windows' selections are left alone.
    const presentation = currentPresentation()
    const previous = presentation.getActiveThreadId()
    presentation.setActiveThreadId(null)
    if (previous && !presentation.showsSideThread(previous)) {
      await guiMms.request('threads.focus', { threadId: previous, focused: false }).catch(() => undefined)
    }
  })

  // A long thread of another computer arrives as its newest part. These read the rest: a page of the
  // messages before one, and an image of a message that was sent without its bytes.
  registerHandler('threads:loadEarlier', async (_e, threadId: string, before: string) =>
    guiMms.request<{ messages: unknown[]; earlier?: { before: string; count: number } }>(
      'thread.messages',
      withThreadId({ before, limit: EARLIER_PAGE_MESSAGES }, threadId)
    )
  )
  registerHandler('threads:messageImage', async (_e, threadId: string, messageId: string, index: number) =>
    guiMms.request<{ name: string; mimeType: string; data: string }>(
      'thread.messageImage',
      withThreadId({ messageId, index }, threadId)
    )
  )
  registerHandler('threads:queueImage', async (_e, threadId: string, queueItemId: string, index: number) =>
    guiMms.request<{ name: string; mimeType: string; data: string }>(
      'thread.messageImage',
      withThreadId({ queueItemId, index }, threadId)
    )
  )
  // A picture a reply of another computer's thread shows by its file's path: that computer reads it, in pieces.
  registerHandler('threads:replyImage', async (_e, threadId: string, messageId: string, src: string): Promise<FileAsset> =>
    readAssetInPieces((offset, length) =>
      guiMms.request<AssetPiece>('thread.replyImage', withThreadId({ messageId, src, offset, length }, threadId))
    )
  )
  // What each file a reply hands the person (`files_attach`) is now. Reading and saving one: with the attachment copies below.
  registerHandler('threads:handedFileStates', async (_e, threadId: string, messageId: string) =>
    guiMms.request<{ files: Array<{ id: string; state: HandedFileState }> }>('thread.handedFileStates', withThreadId({ messageId }, threadId)))

  // What a window has in view may be older than what happened on the other computer once a call there is
  // not confirmed ("may have happened"): read it again.
  refreshAfterUncertain = (node) => {
    const activeId = currentPresentation().getActiveThreadId()
    if (!activeId || parseQualifiedId(activeId)?.node !== node) return
    void selectThread(activeId).catch(() => undefined)
    void guiMms.request<{ threads: unknown[] }>('threads.list').then((res) => broadcast('threads:updated', threadListPayload(res)), () => undefined)
  }

  // Deletes an archived thread for good; its worktrees, branches and Git refs stay. The window asked first, so scratch
  // files only the thread had go with it. A window showing the thread leaves it when the list without it arrives
  // (`watchDeletedShownThread`), as for a delete from anywhere else. Another computer's thread is deleted on that computer, the same way.
  registerStorageHandler('threads:delete', async (_e, threadId: string) => {
    const res = await guiMms.request<{ threads: Pick<Thread, 'id' | 'archivedAt' | 'lineage'>[] }>(
      'threads.delete',
      { threadId, discard: true }
    ).catch((error: unknown) => {
      // The request's time limit passed: the window says so in plain words instead of an unknown error.
      if (error instanceof Error && /^Request timeout:/.test(error.message)) throw knownAppError({ code: 'delete_timeout', message: DELETE_TOO_LONG }, { category: 'unavailable', retryable: true })
      throw error
    })
    broadcastIfRouted([threadId], res)
  })

  // The new chat a window goes to after the thread it showed was deleted. Every window of a profile that showed it asks
  // at once; they share one chat instead of making one each.
  let chatAfterDelete: { profile: string; at: number; thread: Promise<Thread> } | undefined
  registerHandler('threads:newChatAfterDelete', async () => {
    const profile = currentProfileKey()
    if (chatAfterDelete && chatAfterDelete.profile === profile && Date.now() - chatAfterDelete.at < 10_000) return chatAfterDelete.thread
    const thread = guiMms.request<{ thread: Thread }>('threads.create', { name: 'New Chat' }).then((res) => res.thread)
    const made = { profile, at: Date.now(), thread }
    chatAfterDelete = made
    thread.catch(() => { if (chatAfterDelete === made) chatAfterDelete = undefined })
    return thread
  })

  registerHandler('threads:rename', async (_e, threadId: string, name: string) => {
    const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>(
      'threads.rename',
      { threadId, name }
    )
    broadcastIfRouted([threadId], res)
    return res.thread
  })

  // `/fork`: the same fork agents make with `thread_fork`, after the thread's latest finished turn. Fork on a turn
  // passes that turn's run: the fork starts after it, from the code it left.
  registerHandler('threads:fork', async (event, threadId: string, options?: { atRunId?: string }) => {
    assertCanSelectThread(event.sender.id)
    const atRunId = typeof options?.atRunId === 'string' && options.atRunId ? options.atRunId : undefined
    const run = atRunId ? (await guiMms.request<{ run: { ordinal: number; threadId: string } }>('runs.get', { threadId, runId: atRunId })).run : undefined
    // The turn must be this thread's: an ordinal of another thread's run would fork this one at an unrelated turn.
    if (run && unqualifyId(run.threadId) !== unqualifyId(threadId)) throw new Error("That turn isn't part of this thread.")
    const at = run
      ? { atRunOrdinal: run.ordinal }
      // Only when the latest run kept no code checkpoint (a /compact, an undo): the thread's code as it is now. An
      // earlier turn without one is refused instead of starting from today's code.
      : { atRunOrdinal: 'latest_stable', seedFrom: 'current_head' }
    const forked = await guiMms.request<{ threadId: string }>('thread.fork', {
      sourceThreadId: threadId,
      ...at,
      clientRequestId: randomUUID()
    })
    if (isQualifiedId(threadId)) {
      const threads = await guiMms.request<{ threads: unknown[] }>('threads.list')
      broadcast('threads:updated', threadListPayload(threads))
    }
    await selectThread(forked.threadId)
    return { threadId: forked.threadId }
  })

  // A side chat: a fork of the thread as it is now, kept in its side panel. The open thread stays open. A side chat of a
  // thread on another computer is made there, and reaches this computer's lists with that computer's next list.
  registerHandler('threads:newSideChat', async (_e, threadId: string) => {
    const forked = await guiMms.request<{ threadId: string }>('thread.fork', {
      sourceThreadId: threadId,
      atRunOrdinal: 'latest_stable',
      seedFrom: 'current_head',
      sideChat: true,
      clientRequestId: randomUUID()
    })
    return { threadId: forked.threadId }
  })

  // A thread in the side panel is also shown in this window. It gets live events and keeps the same daemon lease
  // as the selected thread while either pane shows it.
  registerHandler('threads:focus', async (_e, threadId: string, focused: boolean) => {
    if (typeof threadId !== 'string' || threadId.length === 0) return
    const presentation = currentPresentation()
    presentation.setSideThreadFocused(threadId, focused === true)
    if (presentation.getActiveThreadId() === threadId) return
    if (focused !== true) {
      await guiMms.request('threads.focus', { threadId, focused: false })
      return
    }
    // A panel opening the thread: its turn is read as opening it in the main pane reads it (`forgetEndedTurn`). The
    // panel reads only the transcript itself, and does not wait for this.
    const profileId = currentProfileKey()
    const open = openSideTurn(threadId, profileId)
    try {
      await guiMms.request('threads.focus', { threadId, focused: true })
    } catch (error) {
      settleSideTurn(open)
      throw error
    }
    void showSideThreadTurn(open)
  })

  /**
   * Side panels' opens whose turn read has not answered, by profile and thread: the newest one, and the ended turn
   * forgotten for it, carried from an earlier open the newer one replaced (its read no longer decides anything).
   */
  const sideTurnReads = new Map<string, { open: number; forgotten?: TurnState }>()
  let sideOpens = 0
  type SideOpen = { threadId: string; profileId: string; key: string; open: number }
  const openSideTurn = (threadId: string, profileId: string): SideOpen => {
    const key = `${profileId}\u0000${threadId}`
    const open = ++sideOpens
    const forgotten = forgetEndedTurn(threadId, profileId) ?? sideTurnReads.get(key)?.forgotten
    sideTurnReads.set(key, { open, ...(forgotten ? { forgotten } : {}) })
    return { threadId, profileId, key, open }
  }
  /** The newest open's read did not say the turn: the thread keeps the one it had. A replaced open changes nothing. */
  const settleSideTurn = (side: SideOpen): void => {
    const pending = sideTurnReads.get(side.key)
    if (pending?.open !== side.open) return
    sideTurnReads.delete(side.key)
    keepForgottenTurn(pending.forgotten, side.profileId)
  }

  /** The turn of a thread a side panel opened, as the service has it now. */
  const showSideThreadTurn = async (side: SideOpen): Promise<void> => {
    const { threadId, profileId } = side
    const senderId = guiMms.getCurrentSenderId()
    let status: Awaited<ReturnType<typeof guiMms.turnStatusForSender>> | undefined
    try {
      if (senderId !== null) status = await guiMms.turnStatusForSender(senderId, threadId)
    } catch {
      status = undefined
    }
    if (!status) return settleSideTurn(side)
    // The panel opened the thread again since: that open's read decides.
    if (sideTurnReads.get(side.key)?.open !== side.open) return
    sideTurnReads.delete(side.key)
    // A copy kept on disk is not the turn now: the live thread's `turn.state` is.
    if (status.savedCopy) return
    const map = turnStateMapFor(profileId)
    const held = map.get(threadId)
    const turn = held && !answerApplies(profileId, 'turn', status, threadId) ? held : resnapshotTurnState(threadId, status, held)
    map.set(threadId, turn)
    broadcast('orchestrator:turn-state', turn, profileId)
  }

  registerHandler('threads:clearContext', async (_e, threadId: string) => {
    await guiMms.request('threads.clearContext', { threadId })
  })

  registerHandler('threads:compact', async (_e, threadId: string, focus?: string) => {
    await guiMms.request('threads.compact', { threadId, ...(focus ? { focus } : {}) })
  })

  registerHandler('threads:stopCompaction', async (_e, threadId: string) => {
    await guiMms.request('threads.stopCompaction', { threadId })
  })

  registerHandler('threads:regenerateTitle', async (_e, threadId: string) => {
    const res = await guiMms.request<{ thread: unknown }>('threads.regenerateTitle', {
      threadId
    })
    if (isQualifiedId(threadId)) {
      const threads = await guiMms.request<{ threads: unknown[] }>('threads.list')
      broadcast('threads:updated', threadListPayload(threads))
    }
    return res.thread
  })

  registerHandler(
    'threads:setModel',
    async (
      _e,
      threadId: string,
      model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }
    ) => {
      const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>('threads.setModel', {
        threadId,
        model
      })
      broadcastIfRouted([threadId], res)
      return res.thread
    }
  )

  registerHandler('threads:pin', async (_e, threadId: string, pinned: boolean) => {
    const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>(
      'threads.pin',
      { threadId, pinned }
    )
    broadcastIfRouted([threadId], res)
    return res.thread
  })
  // One thread as the computer that runs it has it now (its settings revision included), or null.
  // A thread the service no longer has is null; one whose delete is still under way (in the trash) is an error, as it
  // may yet be put back.
  registerHandler('threads:get', async (_e, threadId: string) => {
    try {
      const res = await guiMms.request<{ thread?: unknown }>('threads.get', { threadId })
      return res.thread ?? null
    } catch (error) {
      const details = error instanceof MmsProtocolError ? error.details as { deleting?: unknown } | undefined : undefined
      if (error instanceof MmsProtocolError && error.code === 'thread_not_found' && details?.deleting !== true) return null
      throw error
    }
  })
  registerHandler('threads:setWorktreeEnabled', async (_e, threadId: string, enabled: boolean, picked?: boolean) => {
    try {
      const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>(
        'threads.setWorktreeEnabled',
        // Another computer does not remember this computer's picks, and its row takes no `picked`.
        { threadId, enabled, ...(picked === true && !isQualifiedId(threadId) ? { picked: true } : {}) }
      )
      broadcastIfRouted([threadId], res)
      return res.thread
    } catch (error) {
      // Answered, not thrown, so the window gets the code: a send then makes a new thread for the checkout it shows.
      if (error instanceof MmsProtocolError && error.code === 'worktree_locked') return { ok: false, code: error.code, message: error.message }
      throw error
    }
  })
  /**
   * Gives a new chat's thread the model and then the permission mode its composer showed, each only while the thread's
   * settings revision is still the one the window last had (`ifRevision`): the one `threads.create` returned, then the one
   * each set returned. Nothing is retried. Any refusal (a change made elsewhere meanwhile, a computer too old to take
   * `ifRevision`, any other failure) stops it and answers with the code and the thread as it now is, so the window shows
   * what the thread really has and sends nothing.
   */
  registerHandler('threads:applySettings', async (_e, threadId: string, settings: { model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }; permissionMode?: PermissionMode }, ifRevision: number) => {
    let revision = ifRevision
    let thread: { settingsRevision?: number } | undefined
    const set = async (method: 'threads.setModel' | 'threads.setPermissionMode', params: Record<string, unknown>) => {
      const res = await guiMms.request<{ thread: { settingsRevision?: number }; threads?: unknown[] }>(method, { threadId, ...params, ifRevision: revision })
      if (Array.isArray(res.threads)) broadcast('threads:updated', threadListPayload(res))
      // A computer that took `ifRevision` answers with the new revision; without it, the next set can't be conditional.
      if (typeof res.thread?.settingsRevision !== 'number') throw Object.assign(new Error('The computer did not say which revision it applied.'), { code: 'computer_outdated' })
      thread = res.thread
      revision = res.thread.settingsRevision
    }
    try {
      if (settings.model) await set('threads.setModel', { model: settings.model })
      if (settings.permissionMode) await set('threads.setPermissionMode', { mode: settings.permissionMode })
      return { ok: true, ...(thread ? { thread } : {}) }
    } catch (error) {
      const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'failed'
      let current: unknown
      try { current = (await guiMms.request<{ thread: unknown }>('threads.get', { threadId })).thread } catch { current = undefined }
      return { ok: false, code, message: error instanceof Error ? error.message : String(error), ...(current ? { thread: current } : {}) }
    }
  })
  registerHandler('threads:setPermissionMode', async (_e, threadId: string, mode: PermissionMode) => {
    const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>(
      'threads.setPermissionMode',
      { threadId, mode }
    )
    broadcastIfRouted([threadId], res)
    return res.thread
  })
  registerHandler('threads:setExpiry', async (_e, threadId: string, expiresAt: string | null, stopsRun?: boolean) => {
    const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>(
      'threads.setExpiry',
      { threadId, expiresAt, ...(stopsRun === true ? { stopsRun: true } : {}) }
    )
    broadcastIfRouted([threadId], res)
    return res.thread
  })
  registerHandler('threads:archive', async (_e, threadId: string, archived: boolean, options?: { force?: boolean }) => {
    try {
      // `force`: Stop and archive. A service from before it takes no such key and archives as it always did.
      const res = await guiMms.request<{ thread: unknown; threads: unknown[] }>('threads.archive', { threadId, archived, ...(options?.force === true ? { force: true } : {}) })
      broadcastIfRouted([threadId], res)
      return res.thread
    } catch (error) {
      // Answered, not thrown, so the window gets what still runs: it offers Stop and archive.
      if (error instanceof MmsProtocolError && error.code === 'thread_busy') {
        const blockers = (error.details as { blockers?: unknown } | undefined)?.blockers
        return { ok: false, code: error.code, message: error.message, blockers: Array.isArray(blockers) ? blockers : [] }
      }
      throw error
    }
  })
  registerHandler(
    'threads:reorder',
    async (_e, projectId: string | undefined, threadIds: string[]) => {
      const res = await guiMms.request<{ threads: unknown[]; all: unknown[] }>(
        'threads.reorder',
        { projectId, threadIds }
      )
      broadcastIfRouted([projectId, ...threadIds], res, 'all')
      return res.threads
    }
  )
  registerHandler('threads:search', async (_e, query: string, limit?: number, options?: { perThread?: boolean; titlesOnly?: boolean; others?: boolean }) => {
    const perThread = options?.perThread === true
    const titlesOnly = !perThread && options?.titlesOnly === true
    const res = await guiMms.request<ThreadSearchResponse>('threads.search', {
      query,
      limit,
      ...(perThread ? { perThread: true } : {}),
      ...(titlesOnly ? { titlesOnly: true } : {}),
      ...((perThread || titlesOnly) && options?.others === true ? { others: true } : {})
    })
    // The computers that were not searched are named with the matches of the others.
    return { results: res.results, ...(res.skipped?.length ? { skipped: res.skipped } : {}) }
  })

  // ── Phase 4: agents / tasks / PTY / Mousse subagents (protocol) ──────────

  registerHandler('agents:list', async (_e, threadId?: string) => {
    const id =
      typeof threadId === 'string' && threadId.trim()
        ? threadId.trim()
        : currentPresentation().getActiveThreadId()
    if (!id) return []
    const res = await guiMms.request<{ agents: unknown[] }>('agents.list', { threadId: id })
    return res.agents
  })
  registerHandler('agents:stop', async (_e, agentId: string, requestedThreadId?: string) => {
    const threadId = requestedThreadId ?? currentPresentation().getActiveThreadId()
    if (!threadId) throw new Error('No active thread')
    const res = await guiMms.request<{ logs: string[] }>('agents.stop', { threadId, agentId })
    return res.logs
  })
  registerHandler('subagents:stopAll', async (_e, threadId: string) => {
    const res = await guiMms.request<{ ok: boolean }>('subagents.stopAll', { threadId })
    return res.ok
  })
  registerHandler('threads:backgroundWork', async (_e, threadId: string) => guiMms.request<ThreadBackgroundWork>('threads.backgroundWork', { threadId }))
  registerHandler('threads:stopBackground', async (_e, threadId: string, id: string) => {
    const res = await guiMms.request<{ ok: boolean }>('threads.stopBackground', { threadId, id })
    return res.ok
  })
  // A runtime workflow's agent log, read where the run writes it on this computer: only a run folder's own agent log,
  // its end only, off the window's event loop.
  registerHandler('agentWorkflows:agentLog', async (_e, dir: unknown, agentId: unknown) => readWorkflowAgentLog(dir, agentId))
  registerHandler('subagents:list', async (_e, threadId: string) => {
    const res = await guiMms.request<{ subagents: SubagentSummary[]; removed?: SubagentSummary[] }>('subagents.list', { threadId })
    // Subagents whose thread is gone follow the live ones, each marked `removed` (an older daemon sends none).
    return [...res.subagents, ...(res.removed ?? []).map((row) => ({ ...row, removed: true as const }))]
  })
  registerHandler('tasks:list', async () => {
    const threadId = currentPresentation().getActiveThreadId()
    if (!threadId) return []
    const res = await guiMms.request<{ tasks: unknown[] }>('tasks.list', { threadId })
    return res.tasks
  })
  registerHandler(
    'tasks:create',
    async (
      _e,
      input: { description: string; agentId?: string; status?: import('../../shared/types').TaskStatus }
    ) => {
      const threadId = currentPresentation().getActiveThreadId()
      if (!threadId) throw new Error('No thread selected')
      const res = await guiMms.request<{ task: unknown }>('tasks.create', {
        threadId,
        ...input
      })
      const list = await guiMms.request<{ tasks: unknown[] }>('tasks.list', { threadId })
      broadcast('tasks:updated', list.tasks)
      return res.task
    }
  )
  registerHandler(
    'tasks:update',
    async (
      _e,
      input: {
        id: string
        description?: string
        status?: import('../../shared/types').TaskStatus
        progress?: number
        message?: string
        summary?: string
        agentId?: string | null
      }
    ) => {
      const threadId = currentPresentation().getActiveThreadId()
      if (!threadId) throw new Error('No thread selected')
      const res = await guiMms.request<{ task: unknown }>('tasks.update', {
        threadId,
        ...input
      })
      const list = await guiMms.request<{ tasks: unknown[] }>('tasks.list', { threadId })
      broadcast('tasks:updated', list.tasks)
      return res.task
    }
  )
  // A terminal on another computer is reached through its thread (`threadId` is what the daemon routes by).
  registerHandler('pty:write', async (_e, ptyId: string, data: string, threadId?: unknown) => {
    await guiMms.request('pty.write', withThreadId({ ptyId, data }, threadId))
  })
  registerHandler('pty:resize', async (_e, ptyId: string, cols: number, rows: number, threadId?: unknown) => {
    await guiMms.request('pty.resize', withThreadId({ ptyId, cols, rows }, threadId))
  })
  registerHandler('pty:list', async (_e, named?: unknown) => {
    // The thread the panel lists for, so a list answered after the window moved on still names its own thread.
    if (named !== undefined && (typeof named !== 'string' || !named || named.length > 256)) throw new Error('Invalid terminal thread')
    const threadId = named ?? currentPresentation().getActiveThreadId() ?? undefined
    const res = await guiMms.request<{ ptys: unknown[] }>('pty.list', { threadId })
    return res.ptys
  })
  // The tab of a terminal found on another computer closed: this computer stops reading it; it keeps running there.
  registerHandler('pty:detach', async (_e, ptyId: string, threadId?: unknown) => {
    await guiMms.request('pty.detach', withThreadId({ ptyId }, threadId))
  })
  registerHandler('pty:isAlive', async (_e, ptyId: string, threadId?: unknown) => {
    const res = await guiMms.request<{ alive: boolean }>('pty.isAlive', withThreadId({ ptyId }, threadId))
    return res.alive
  })
  registerHandler('pty:lookup', async (_e, ptyId: string, threadId?: unknown) => {
    return guiMms.request('pty.lookup', withThreadId({ ptyId }, threadId))
  })
  registerHandler(
    'pty:create',
    async (
      _e,
      request: {
        agentId: string
        cwd?: string
        threadId?: unknown
        command?: string
        env?: Record<string, string>
        shellArgs?: string[]
        label?: string
      }
    ) => {
      // The terminal belongs to the thread its tab names, not to whichever thread the window shows when it starts.
      // Project terminals also exist with no thread (null, or no thread selected). Keep those sessions explicitly
      // unbound instead of making the terminal silently fail.
      const named = request.threadId
      if (named !== undefined && named !== null && (typeof named !== 'string' || !named || named.length > 256))
        throw new Error('Invalid terminal thread')
      const threadId = (named === undefined ? currentPresentation().getActiveThreadId() : named) ?? '__unbound__'
      // A terminal of no thread that names no folder (a shell on this computer in a thread of another computer, with no
      // checkout of its repository here) starts in the home folder: the service picks it (`pty.create`).
      const cwd = request.cwd
      // On another computer the terminal takes the folder, command, shell arguments and variables a window names, as here
      // (that computer holds the folder to the thread's); only what is set is sent, so an older computer opens it as before.
      const remote = isQualifiedId(threadId)
      const res = await guiMms.request<{ ptyId: string }>(
        'pty.create',
        remote
          ? {
              threadId,
              agentId: request.agentId,
              ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
              ...(request.command !== undefined ? { command: request.command } : {}),
              ...(request.env !== undefined ? { env: request.env } : {}),
              ...(request.shellArgs !== undefined ? { shellArgs: request.shellArgs } : {})
            }
          : {
              threadId,
              agentId: request.agentId,
              cwd,
              command: request.command,
              env: request.env,
              shellArgs: request.shellArgs,
              ...(typeof request.label === 'string' && request.label.trim() ? { label: request.label.trim().slice(0, 60) } : {})
            }
      )
      return { ptyId: res.ptyId }
    }
  )
  registerHandler('pty:kill', async (_e, ptyId: string, threadId?: unknown) => {
    await guiMms.request('pty.kill', withThreadId({ ptyId }, threadId))
  })
  // A bot's terminals: the daemon opens one in the bot's files folder here, or routes the call to the computer `node`
  // names, which picks its own folder. The window never names a folder.
  registerHandler('pty:bot:create', async (_e, ref: unknown, agentId: unknown) => {
    if (typeof agentId !== 'string' || !agentId || agentId.length > 256) throw new Error('Invalid terminal agent')
    return guiMms.request<BotTerminalCreated>('pty.bot.create', { ...botTerminalRef(ref), agentId })
  })
  registerHandler('pty:bot:write', async (_e, ref: unknown, ptyId: string, data: string) => {
    await guiMms.request('pty.bot.write', { ...botTerminalRef(ref), ptyId, data })
  })
  registerHandler('pty:bot:resize', async (_e, ref: unknown, ptyId: string, cols: number, rows: number) => {
    await guiMms.request('pty.bot.resize', { ...botTerminalRef(ref), ptyId, cols, rows })
  })
  registerHandler('pty:bot:kill', async (_e, ref: unknown, ptyId: string) => {
    await guiMms.request('pty.bot.kill', { ...botTerminalRef(ref), ptyId })
  })
  registerHandler('pty:bot:isAlive', async (_e, ref: unknown, ptyId: string) => {
    const res = await guiMms.request<{ alive: boolean }>('pty.bot.isAlive', { ...botTerminalRef(ref), ptyId })
    return res.alive
  })

  // ── Scheduler / mcp / skills (daemon protocol) ─────────────────────────

  registerHandler('scheduled:list', async () => {
    const res = await guiMms.request<{ jobs: unknown[] }>('scheduled.list')
    return res.jobs
  })
  registerHandler('scheduled:get', async (_e, id: string) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.get', { id })
    return res.job
  })
  // `node`: the other computer that owns the automation; the daemon sends it there (it never falls back to this one).
  registerHandler('scheduled:create', async (_e, input: CreateScheduledJobInput, node?: unknown) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.create', { input, ...(typeof node === 'string' && node ? { node } : {}) })
    return res.job
  })
  registerHandler(
    'scheduled:update',
    async (_e, id: string, patch: ScheduledJobPatch) => {
      const res = await guiMms.request<{ job: unknown }>('scheduled.update', { id, patch })
      return res.job
    }
  )
  // The secret is in the enable and rotate answers only. It is passed on untouched and never kept or logged here.
  const webhookGrant = (res: ScheduledWebhookGrant): ScheduledWebhookGrant => ({
    job: res.job,
    url: res.url,
    ...(res.secret ? { secret: res.secret } : {}),
    ...(res.listening === undefined ? {} : { listening: res.listening }),
    ...(res.error ? { error: res.error } : {}),
    ...(res.warning ? { warning: res.warning } : {})
  })
  registerHandler('scheduled:webhook:enable', async (_e, id: string) =>
    webhookGrant(await guiMms.request<ScheduledWebhookGrant>('scheduled.webhook.enable', { id }))
  )
  registerHandler('scheduled:webhook:rotate', async (_e, id: string) =>
    webhookGrant(await guiMms.request<ScheduledWebhookGrant>('scheduled.webhook.rotate', { id }))
  )
  registerHandler('scheduled:webhook:disable', async (_e, id: string) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.webhook.disable', { id })
    return res.job
  })
  registerHandler('scheduled:webhook:deliveries', async (_e, id: string) => {
    const res = await guiMms.request<ScheduledWebhookDeliveryLog>('scheduled.webhook.deliveries', { id })
    return { deliveries: res.deliveries, url: res.url }
  })
  registerHandler('scheduled:delete', async (_e, id: string) => {
    const res = await guiMms.request<{ ok: boolean }>('scheduled.delete', { id })
    return res.ok
  })
  registerHandler('scheduled:pause', async (_e, id: string, reason?: string, until?: string) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.pause', { id, reason, ...(typeof until === 'string' && until ? { until } : {}) })
    return res.job
  })
  registerHandler('scheduled:resume', async (_e, id: string) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.resume', { id })
    return res.job
  })
  registerHandler('scheduled:run', async (_e, id: string) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.run', { id })
    return res.job
  })
  registerHandler('scheduled:status', async () => {
    const res = await guiMms.request<{ status: unknown }>('scheduled.status')
    return res.status
  })
  registerHandler('scheduled:extend', async (_e, id: string) => {
    const res = await guiMms.request<{ job: unknown }>('scheduled.extend', { id })
    return res.job
  })
  registerHandler('scheduled:settings:get', async () => {
    const res = await guiMms.request<{ settings: unknown }>('scheduled.settings.get')
    return res.settings
  })
  registerHandler('scheduled:settings:set', async (_e, update: ScheduledSettingsUpdate) => {
    const res = await guiMms.request<{ settings: unknown }>('scheduled.settings.set', { ...update })
    return res.settings
  })

  registerHandler('mcp:listServers', async (_e, projectId?: string) => {
    const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
    const res = await guiMms.request<{ servers: unknown[] }>('mcp.listServers', {
      projectPath
    })
    return res.servers
  })
  registerHandler('mcp:listTools', async (_e, serverId: string, projectId?: string) => {
    const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
    const res = await guiMms.request<{ tools: unknown[] }>('mcp.listTools', {
      serverId,
      projectPath
    })
    return res.tools
  })
  registerHandler('mcp:testServer', async (_e, serverId: string, projectId?: string) => {
    const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
    const res = await guiMms.request<{ result: unknown }>('mcp.testServer', {
      serverId,
      projectPath
    })
    return res.result
  })
  registerHandler('mcp:authenticate', async (_e, serverId: string, projectId?: string) => {
    const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
    const res = await guiMms.request<{ result: unknown }>('mcp.authenticate', {
      serverId,
      projectPath
    })
    return res.result
  })
  registerHandler('mcp:restartServer', async (_e, serverId: string) => {
    await guiMms.request('mcp.restartServer', { serverId })
    broadcast('mcp:changed', null)
  })
  registerHandler('mcp:getConfigSources', async (_e, projectId?: string) => {
    const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
    const res = await guiMms.request<{ sources: unknown[] }>('mcp.getConfigSources', {
      projectPath
    })
    return res.sources
  })
  registerHandler(
    'mcp:writeCursorConfig',
    async (_e, scope: 'global' | 'project', patch: Record<string, unknown>, projectId?: string) => {
      const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
      await guiMms.request('mcp.writeCursorConfig', { scope, patch, projectPath })
      broadcast('mcp:changed', null)
    }
  )
  registerHandler(
    'mcp:openConfig',
    async (_e, scope: 'global' | 'project', projectId?: string) => {
      const projectPath = projectId ? await resolveProjectPath(projectId) : undefined
      // Daemon returns canonical path from known config roots only.
      const res = await guiMms.request<{ intent: { path?: string; kind?: string } }>(
        'mcp.openConfigIntent',
        { scope, projectPath }
      )
      if (!res.intent?.path || res.intent.kind !== 'open-mcp-config') {
        return 'Config source not found.'
      }
      return shell.openPath(res.intent.path)
    }
  )

  // Project-scoped skills (.opencode/skills etc.) are only discoverable with a
  // project path. Renderer callers rarely know the daemon project id, so fall
  // back to the active thread's project; standalone threads resolve to
  // undefined and keep the previous global-only behavior.
  const resolveSkillsProjectPath = async (projectId?: string): Promise<string | undefined> => {
    if (projectId) return resolveProjectPath(projectId)
    return resolveProjectPath(undefined, currentPresentation().getActiveThreadId())
  }

  registerHandler('skills:list', async (_e, projectId?: string) => {
    const projectPath = await resolveSkillsProjectPath(projectId)
    const res = await guiMms.request<{ snapshot: unknown }>('skills.list', { projectPath })
    return res.snapshot
  })
  registerHandler('skills:read', async (_e, skillId: string, projectId?: string) => {
    const projectPath = await resolveSkillsProjectPath(projectId)
    const res = await guiMms.request<{ result: unknown }>('skills.read', {
      skillId,
      projectPath
    })
    return res.result
  })
  registerHandler('skills:refresh', async (_e, projectId?: string) => {
    const projectPath = await resolveSkillsProjectPath(projectId)
    const res = await guiMms.request<{ snapshot: unknown }>('skills.refresh', {
      projectPath
    })
    broadcast('skills:changed', res.snapshot)
    return res.snapshot
  })
  registerHandler(
    'skills:openFolder',
    async (_e, scope: 'global' | 'project', projectId?: string) => {
      const projectPath = await resolveSkillsProjectPath(projectId)
      const res = await guiMms.request<{ intent: { path?: string; kind?: string } }>(
        'skills.openFolderIntent',
        { scope, projectPath }
      )
      if (!res.intent?.path || res.intent.kind !== 'open-skills-folder') {
        return 'Skills root not found.'
      }
      return shell.openPath(res.intent.path)
    }
  )

  // These checks and the Windows settings window belong to this desktop, never to a paired computer.
  const lanFirewall = createWindowsLanFirewall(process.execPath)
  registerHandler('lanFirewall:status', () => app.isPackaged ? lanFirewall.status() : 'unknown')
  registerHandler('lanFirewall:openSettings', () => app.isPackaged && lanFirewall.openSettings())

  // ── Settings/providers are daemon-owned (above). Electron-local: files/git/browser/window.

  const projectPathCache = new Map<string, string>()

  const resolveProjectPath = async (
    projectId?: string,
    threadId?: string | null
  ): Promise<string | undefined> => {
    if (projectId && projectPathCache.has(projectId)) {
      return projectPathCache.get(projectId)
    }
    try {
      const projects = await guiMms.request<{
        projects: { id: string; path: string }[]
      }>('projects.list')
      // The daemon is authoritative: project ids can be removed or reopened at a new path.
      projectPathCache.clear()
      for (const p of projects.projects) {
        projectPathCache.set(p.id, p.path)
      }
      if (projectId) return projectPathCache.get(projectId)
      if (threadId) {
        const t = await guiMms.request<{ thread: { projectId?: string } }>('threads.get', {
          threadId
        })
        if (t.thread.projectId) return projectPathCache.get(t.thread.projectId)
      }
    } catch {
      /* ignore */
    }
    return undefined
  }


  // The computer name is looked up once; starting it here keeps getInfo fast.
  void getComputerName()
  registerHandler('app:getInfo', async () => {
    const info = {
      platform: process.platform,
      deviceName: await getComputerName(),
      repoRoot,
      llmProvider: settings.get().provider.llmProvider
    }
    // The rows' provider marks and the computer's name, for the next launch's warm start.
    warmStart?.noteAppInfo(guiMms.getWindowBinding()?.profileId, info)
    return info
  })

  // The app's link to its background service, as the composers show it (Connecting… until it is `ready`). Every
  // window hears each change; a window that opens later asks once (`lib/serviceConnection.ts`).
  registerHandler('app:serviceConnection', () => guiMms.connectionState)
  guiMms.on('state', (state: string) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('app:serviceConnectionChanged', state)
    }
  })

  registerHandler('app:gitSetup', () => guiMms.gitPrerequisite)
  registerHandler('app:installGit', (event) => {
    if (event.senderFrame !== event.sender.mainFrame || !BrowserWindow.fromWebContents(event.sender)) {
      throw new Error('Git setup is only available from the workspace window')
    }
    return guiMms.installGit()
  })
  guiMms.on('git-setup', (setup: import('../../shared/gitSetup').GitSetup) => {
    // This runs before any window has a profile binding.
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('app:gitSetupChanged', setup)
    }
  })

  // Profile operations are installation metadata plus a trusted per-window
  // binding. The renderer supplies only an id/slug; daemon admission resolves
  // the owned profile root and changes the sender's session epoch.
  registerHandler('profiles:list', async () => {
    const listed = await guiMms.request<{ profiles?: ProfilePublicDto[] }>('profiles.list')
    // The bound profile's name, colour and avatar, for the warm start's profile button.
    const bound = guiMms.getWindowBinding()?.profileId
    const profile = bound ? listed?.profiles?.find((entry) => entry?.id === bound) : undefined
    if (bound && profile) warmStart?.noteProfile(bound, profile)
    return listed
  })
  // What this profile's window showed last, read from disk at startup; it never waits for the service. The window's
  // preload asks once, synchronously, so its first frame already shows it. Only the main window's own page is answered.
  answerWarmStartView = (event) => {
    const win = getMainWindow()
    const fromWindow = Boolean(win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame?.parent === null)
    if (!fromWindow || !warmStart) {
      event.returnValue = null
      return
    }
    // The file is read as the app starts, before the window loads; this waits only if that read is still going.
    void warmStart.view().then((view) => { event.returnValue = view ?? null }, () => { event.returnValue = null })
  }
  if (!warmStartViewListening) {
    warmStartViewListening = true
    ipcMain.on('app:warmStartView', (event) => answerWarmStartView(event))
  }
  // A Let a device in dialog shows (or stopped showing) an invitation: its requests are answered there.
  ipcMain.removeAllListeners(INVITE_ASK_IPC.shown)
  ipcMain.on(INVITE_ASK_IPC.shown, (event, payload: unknown) => {
    const { profileId, invitation, shown } = (payload ?? {}) as { profileId?: unknown; invitation?: unknown; shown?: unknown }
    if (typeof profileId !== 'string' || typeof invitation !== 'string' || typeof shown !== 'boolean') return
    const id = event.sender.id
    if (!inviteAskWindows.has(id)) {
      inviteAskWindows.add(id)
      event.sender.once('destroyed', () => {
        inviteAskWindows.delete(id)
        inviteAsks.windowGone(id)
      })
    }
    inviteAsks.shown(id, profileId, invitation, shown)
  })
  registerHandler('profiles:status', () => guiMms.request('profiles.status'))
  registerHandler('profiles:bind', async ({ sender }, profile: string) => {
    const result = await guiMms.request('profiles.bind', { profile })
    if (!sender.isDestroyed()) sender.send('meetings:activeChanged')
    return result
  })
  registerHandler('profiles:create', (_e, input: unknown) => guiMms.request('profiles.create', input))
  registerHandler('profiles:update', (_e, input: unknown) => guiMms.request('profiles.update', input))
  // A profile archived or removed is not shown at the next launch.
  const forgetProfileOf = (input: unknown): void => {
    const profileId = (input as { profileId?: unknown } | null)?.profileId
    if (typeof profileId === 'string') warmStart?.forget(profileId)
  }
  registerHandler('profiles:archive', async (_e, input: unknown) => {
    const archived = await guiMms.request('profiles.archive', input)
    forgetProfileOf(input)
    return archived
  })
  registerHandler('profiles:restore', (_e, input: unknown) => guiMms.request('profiles.restore', input))
  registerHandler('profiles:removePreview', (_e, profileId: string) => guiMms.request('profiles.removePreview', { profileId }))
  registerHandler('profiles:remove', async (_e, input: unknown) => {
    const removed = await guiMms.request('profiles.remove', input)
    forgetProfileOf(input)
    return removed
  })

  registerHandler('app:getActiveProjectPath', async (_e, threadId?: string | null) => {
    const id = threadId ?? currentPresentation().getActiveThreadId()
    return (await resolveProjectPath(undefined, id)) ?? null
  })

  // The files and Git panels name a thread or a project; the daemon resolves its folder. This process
  // never reads or writes one itself. Standalone threads intentionally browse the user's home directory
  // (the daemon does that for a window of this computer), and a ready per-thread workspace is
  // authoritative over the project's primary checkout.
  const filesScope = (projectId?: string, threadId?: string | null): Record<string, unknown> => ({
    ...(typeof projectId === 'string' && projectId ? { projectId } : {}),
    ...(typeof threadId === 'string' && threadId ? { threadId } : {})
  })

  registerHandler('app:getFilesRoot', async (_e, threadId?: string | null, fresh?: boolean) => {
    const id = threadId ?? currentPresentation().getActiveThreadId()
    return (await guiMms.request<{ root: string }>('files.root', filesScope(undefined, id), undefined, { fresh: fresh === true })).root
  })

  // `root` is a folder the Files panel browses instead of the thread's; the daemon accepts it from this computer's
  // window only. It is sent only to a service that understands it: an older one would answer for the thread's folder.
  const browseSupported = browseSupport(() => guiMms.hello?.instanceId, () => guiMms.request('capabilities'))
  const browsedRoot = (root: unknown) => browsedRootParams(root, browseSupported)

  registerHandler('fs:listDrives', () => guiMms.request<{ home: string; drives: Array<{ path: string; label: string; volume?: string }> }>('files.drives'))

  registerHandler(
    'fs:listDir',
    async (_e, dirPath?: string, projectId?: string, threadId?: string | null, root?: string) =>
      (await guiMms.request<{ entries: FileEntry[] }>('files.list', { ...filesScope(projectId, threadId), ...await browsedRoot(root), path: dirPath ?? '' })).entries
  )
  const canonicalFileParams = (include: boolean, threadId?: string | null) =>
    include && !(threadId && isQualifiedId(threadId)) ? { includeCanonicalPath: true } : {}

  registerHandler(
    'fs:readFile',
    async (_e, filePath: string, projectId?: string, threadId?: string | null, root?: string, view: boolean | { expectedRoot?: string } = false) => {
      const params = { ...filesScope(projectId, threadId), ...await browsedRoot(root), path: filePath }
      // A thread's editor binds the read to the workspace it opened; a details read also names the file's canonical path.
      if (view && typeof view === 'object') return guiMms.readThreadEditorFile({ ...params, ...canonicalFileParams(true, threadId) }, view.expectedRoot)
      const details = view === true
      const reply = await guiMms.request<FileText>('files.read', { ...params, ...canonicalFileParams(details, threadId) })
      return details ? reply : reply.content
    }
  )
  registerHandler(
    'fs:readAsset',
    // The daemon sends a preview in pieces that fit a message; they are joined here.
    async (_e, filePath: string, projectId?: string, threadId?: string | null, root?: string, details = false): Promise<FileAsset> => {
      const browsed = await browsedRoot(root)
      return readAssetInPieces((offset, length) =>
        guiMms.request('files.readAsset', {
          ...filesScope(projectId, threadId), ...browsed, ...canonicalFileParams(details && offset === 0, threadId),
          path: filePath, offset, length
        })
      )
    }
  )
  registerHandler(
    'fs:assetStamp',
    // A preview's size and write time without its bytes, so a picture read earlier is reread only when the file changed.
    async (_e, filePath: string, projectId?: string, threadId?: string | null, root?: string) => {
      const browsed = await browsedRoot(root)
      return readAssetStamp((offset, length) =>
        guiMms.request('files.readAsset', { ...filesScope(projectId, threadId), ...browsed, path: filePath, offset, length })
      )
    }
  )
  const mediaStreams = new MediaStreamRegistry()
  /** Windows whose streams main lets go when they close or leave the page, with how many times each left its page. */
  const mediaPages = new Map<number, number>()
  attachMediaProtocol(
    session.defaultSession,
    mediaStreams,
    (senderId) => guiMms.getWindowBindingForSender(senderId)?.profileId
  )
  /**
   * The profile the window is bound to now, and a check that it is still that binding (profile and epoch): a copy made
   * for one profile is never handed to the window after it switched to another. A window with no binding gets nothing:
   * a stream registered without one would skip the profile check on every read.
   */
  const bindingOf = (sender: Electron.WebContents): { profileId: string; same(): boolean } => {
    const before = guiMms.getWindowBindingForSender(sender.id)
    if (!before) throw knownAppError({ code: 'window_not_bound', message: 'This window has no profile yet.' }, { category: 'invalid', retryable: true })
    return {
      profileId: before.profileId,
      same: () => {
        const now = guiMms.getWindowBindingForSender(sender.id)
        return now?.profileId === before.profileId && now?.epoch === before.epoch
      }
    }
  }
  const rebound = () => knownAppError({ code: 'profile_changed', message: 'The window switched profiles while the file was copied.' }, { category: 'invalid', retryable: false })
  const callerGone = () => knownAppError({ code: 'media_caller_gone', message: 'The window closed, left the page or switched profiles before the video opened.' }, { category: 'invalid', retryable: false })
  /**
   * The window asking for a stream, as it was when it asked: its profile binding and the page it showed. `gone()` once
   * it closed, left that page or was bound again: its stream is not registered, so it pushes no other one out.
   * `away()` once it closed, left that page or shows another profile: a registered stream reads nothing more. A new
   * binding of the same profile (a reopened connection, or switching away and back) keeps a stream playing.
   */
  interface MediaCaller { sender: Electron.WebContents; binding: { profileId: string; same(): boolean }; gone(): boolean; away(): boolean }
  const mediaCallerOf = (sender: Electron.WebContents): MediaCaller => {
    if (sender.isDestroyed()) throw callerGone()
    const binding = bindingOf(sender)
    if (!mediaPages.has(sender.id)) {
      mediaPages.set(sender.id, 0)
      sender.once('destroyed', () => {
        mediaPages.delete(sender.id)
        mediaStreams.releaseForSender(sender.id)
      })
      sender.on('did-start-navigation', (_navEvent, _url, isInPlace, isMainFrame) => {
        if (!isMainFrame || isInPlace) return
        mediaPages.set(sender.id, (mediaPages.get(sender.id) ?? 0) + 1)
        mediaStreams.releaseForSender(sender.id)
      })
    }
    const page = mediaPages.get(sender.id)
    const left = () => sender.isDestroyed() || mediaPages.get(sender.id) !== page
    return {
      sender,
      binding,
      gone: () => left() || !binding.same(),
      away: () => left() || guiMms.getWindowBindingForSender(sender.id)?.profileId !== binding.profileId
    }
  }
  /** A streaming URL for `entry`, held for the window that asked until it closes, navigates away or lets it go. */
  const registerMediaStream = (caller: MediaCaller, entry: Omit<MediaStreamEntry, 'senderId' | 'profileId'>, thumbnail: boolean): string => {
    if (caller.gone()) throw callerGone()
    return mediaStreams.register({ ...entry, senderId: caller.sender.id, profileId: caller.binding.profileId }, thumbnail).url
  }
  registerHandler(
    'fs:openMediaUrl',
    // Streams video files in byte ranges over `mousse-media://` via the daemon's `files.readAsset`,
    // avoiding whole-file IPC transfers and in-memory Blob buffering.
    async (event, filePath: string, projectId?: string, threadId?: string | null, root?: string, details = false, thumbnail = false): Promise<FileMediaSource> => {
      // A window whose connection is being opened again is bound once its first request is answered.
      const early = guiMms.getWindowBindingForSender(event.sender.id) ? mediaCallerOf(event.sender) : undefined
      const browsed = await browsedRoot(root)
      const scope = filesScope(projectId, threadId)
      const first = await guiMms.request<AssetPiece>('files.readAsset', {
        ...scope, ...browsed, ...canonicalFileParams(details, threadId),
        path: filePath, offset: 0, length: 1
      })
      if (!first.mimeType.startsWith('video/') && !first.mimeType.startsWith('audio/')) {
        throw new Error('This file type does not support media streaming')
      }
      const caller = early ?? mediaCallerOf(event.sender)
      const url = registerMediaStream(caller, {
        mimeType: first.mimeType,
        size: first.size,
        ...(typeof first.mtimeMs === 'number' ? { mtimeMs: first.mtimeMs } : {}),
        // The player's reads come from the protocol handler, outside this window's call: each one is made as the
        // window, so it reaches the profile the window is bound to, not the default one. A piece that comes back after
        // the window left that profile or page is not handed over.
        readPiece: async (offset, length) => {
          if (caller.away()) throw callerGone()
          const piece = await guiMms.runWithSender(caller.sender, () =>
            guiMms.request<AssetPiece>('files.readAsset', { ...scope, ...browsed, path: filePath, offset, length }))
          if (caller.away()) throw callerGone()
          return piece
        }
      }, thumbnail === true)
      return {
        url,
        mimeType: first.mimeType,
        size: first.size,
        ...(typeof first.mtimeMs === 'number' ? { mtimeMs: first.mtimeMs } : {}),
        ...(first.canonicalPath ? { canonicalPath: first.canonicalPath } : {})
      }
    }
  )
  registerHandler(
    'fs:releaseMediaUrl',
    async (event, url: string): Promise<void> => {
      if (typeof url === 'string') mediaStreams.release(url, event.sender.id)
    }
  )

  // Files of another computer's thread copied whole to this computer and opened from the copy (`remoteAttachments.ts`):
  // a file in the thread's attachment folder, only by a path in that folder, so that computer reads nothing else for it;
  // and a file a reply hands the person (`files_attach`), only by the reply and the file's id, never by a path.
  const remoteAttachments = new RemoteAttachments({
    folder: join(app.getPath('userData'), 'remote-attachments'),
    read: (threadId, key, offset) => {
      const handed = parseHandedFileKey(key)
      return handed
        ? guiMms.request<HandedFilePieceReply & { offset?: number }>('thread.handedFile', { threadId, ...handed, offset, length: REMOTE_BOT_FILE_PAGE_BYTES })
          .then((piece) => handedFilePage(piece, handed.fileId, offset))
        : guiMms.request<AttachedFilePage>('thread.attachedFile', { threadId, path: key, offset })
    }
  })
  /** A file of another computer's thread, as the copies know it: the thread, and the file's path or `handedFileKey`. */
  type CopyOf = { threadId: string; path: string }
  const attachmentOf = (threadId: unknown, filePath: unknown): CopyOf => {
    const ref = parseQualifiedId(threadId)
    if (!ref || typeof filePath !== 'string' || !isThreadAttachmentPath(ref.id, filePath))
      throw knownAppError({ code: 'not_attached_file', message: 'This file is not in the thread’s attachments.' }, { category: 'invalid', retryable: false })
    return { threadId: threadId as string, path: filePath }
  }
  const handedOf = (threadId: unknown, messageId: unknown, fileId: unknown): CopyOf => {
    const id = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256
    if (!parseQualifiedId(threadId) || !id(messageId) || !id(fileId))
      throw knownAppError({ code: 'not_handed_file', message: 'This is not a file a reply of another computer’s thread hands over.' }, { category: 'invalid', retryable: false })
    return { threadId: threadId as string, path: handedFileKey(messageId as string, fileId as string) }
  }
  const readCopy = async (sender: Electron.WebContents, at: CopyOf): Promise<FileAsset & { name: string; hash: string; changed?: boolean }> => {
    const binding = bindingOf(sender)
    const held = (await remoteAttachments.use(binding.profileId, at.threadId, at.path))!
    let data: Buffer
    try {
      data = await readFile(held.copy.path)
    } finally {
      held.release()
    }
    const { copy } = held
    if (!binding.same()) throw rebound()
    if (data.length !== copy.size) throw knownAppError({ code: 'file_changed', message: 'The copy changed while it was read. Try again.' }, { category: 'unavailable', retryable: true })
    return {
      data: new Uint8Array(data.buffer, data.byteOffset, data.length), mimeType: copy.mimeType, size: copy.size, name: copy.name,
      // What Save as… checks the bytes it writes against: those the preview showed, even from a computer that does not
      // say when the file was written.
      hash: createHash('sha256').update(data).digest('hex'),
      ...(copy.mtimeMs !== undefined ? { mtimeMs: copy.mtimeMs } : {}),
      ...(copy.changed !== undefined ? { changed: copy.changed } : {})
    }
  }
  /**
   * A streaming URL for the copy of a video of type `mimeType`, and for a handed file whether it changed since it was
   * handed; null when `cachedOnly` finds no copy here, or the window closed, left the page or switched profiles
   * meanwhile. Nothing is copied for a file that is not a video.
   */
  const streamCopy = async (sender: Electron.WebContents, at: CopyOf, mimeType: string | undefined, cachedOnly: boolean): Promise<FileMediaSource | null> => {
    if (!mimeType) throw new Error('This file type does not support media streaming')
    const caller = mediaCallerOf(sender)
    // Held while the player reads it, piece by piece by its path: a newer copy or the size limit waits for it.
    const held = await remoteAttachments.use(caller.binding.profileId, at.threadId, at.path, cachedOnly)
    if (!held) return null
    const { copy, release } = held
    try {
      // A window that switched profiles, closed or left the page meanwhile gets nothing of the profile it asked in.
      if (caller.gone()) {
        release()
        return null
      }
      const url = registerMediaStream(caller, {
        mimeType,
        size: copy.size,
        ...(copy.mtimeMs !== undefined ? { mtimeMs: copy.mtimeMs } : {}),
        readPiece: (offset, length) => readCopyPiece(copy, mimeType, offset, length),
        onRelease: release
      }, cachedOnly)
      return {
        url, mimeType, size: copy.size,
        ...(copy.mtimeMs !== undefined ? { mtimeMs: copy.mtimeMs } : {}),
        ...(copy.changed !== undefined ? { changed: copy.changed } : {})
      }
    } catch (error) {
      release()
      throw error
    }
  }
  registerHandler(
    'threads:attachedFileMedia',
    // `cachedOnly`: a thumbnail, from a copy already here or none (null), so a long thread never copies every video.
    async (event, threadId: string, filePath: string, cachedOnly = false): Promise<FileMediaSource | null> => {
      const at = attachmentOf(threadId, filePath)
      return streamCopy(event.sender, at, videoTypeOf(at.path), cachedOnly === true)
    }
  )
  registerHandler('threads:attachedFile', async (event, threadId: string, filePath: string) => readCopy(event.sender, attachmentOf(threadId, filePath)))
  registerHandler('threads:saveAttachedFile', async (event, threadId: string, filePath: string, name: unknown, shown?: unknown) => {
    const shownHash = typeof shown === 'object' && shown !== null ? (shown as { hash?: unknown }).hash : undefined
    return saveHandedFileCopy(async () => {
      const asset = await readCopy(event.sender, attachmentOf(threadId, filePath))
      // Only the bytes the preview showed are saved.
      if (typeof shownHash === 'string' && asset.hash !== shownHash)
        throw new Error(`${saveName(name)} changed since you opened it. Open it again to see this version, then save.`)
      return asset
    }, name, BrowserWindow.fromWebContents(event.sender), app.getPath('downloads'), shown)
  })
  // A file a reply hands the person (`files_attach`), read on the thread's computer by the reply and the file's id;
  // `changed` says it is no longer as it was handed. Another computer's is copied here whole (at most 25 MiB, as an
  // attachment is) and read or played from the copy; this computer's is read where it is.
  registerHandler('threads:handedFile', async (event, threadId: string, messageId: string, fileId: string) => {
    if (!parseQualifiedId(threadId)) {
      return readHandedFileInPieces((offset, length) =>
        guiMms.request<HandedFilePieceReply>('thread.handedFile', withThreadId({ messageId, fileId, offset, length }, threadId)))
    }
    const asset = await readCopy(event.sender, handedOf(threadId, messageId, fileId))
    return { ...asset, changed: asset.changed === true }
  })
  // `filePath`, the file's path on its computer, says only what kind of video it is (its name may be a label without one).
  registerHandler('threads:handedFileMedia', async (event, threadId: string, messageId: string, fileId: string, filePath: unknown): Promise<FileMediaSource | null> =>
    streamCopy(event.sender, handedOf(threadId, messageId, fileId), typeof filePath === 'string' ? videoTypeOf(filePath) : undefined, false))
  // Save as… reads the file from its computer a piece at a time and writes each to disk, so it is not held to the
  // 25 MiB a preview is.
  // `saveId`, when given, names the `threads:saveProgress` events sent to the window as each piece is written.
  registerHandler('threads:saveHandedFile', async (event, threadId: string, messageId: string, fileId: string, name: unknown, shown?: unknown, saveId?: unknown) =>
    saveHandedFileInPages((offset, length) =>
      guiMms.request<HandedFilePieceReply>('thread.handedFile', withThreadId({ messageId, fileId, offset, length }, threadId)),
    name, BrowserWindow.fromWebContents(event.sender), app.getPath('downloads'), shown,
    typeof saveId === 'string' ? (saved, size) => {
      // Progress is only shown; a window that can't hear it never fails the save.
      try { if (!event.sender.isDestroyed()) event.sender.send('threads:saveProgress', { saveId, saved, size }) } catch { /* ignored */ }
    } : undefined))
  registerHandler(
    'fs:writeFile',
    async (
      _e,
      filePath: string,
      content: string,
      projectId?: string,
      threadId?: string | null,
      root?: string,
      expectedRoot?: string
    ) => {
      // A request to the daemon is one frame of at most 4 MiB; say so before sending rather than fail inside the transport.
      if (saveExceedsRequest(content)) throw new Error(SAVE_TOO_LARGE_MESSAGE)
      const params = {
        ...filesScope(projectId, threadId),
        ...await browsedRoot(root),
        path: filePath,
        content,
        expectedProfileId: guiMms.getWindowBinding()?.profileId
      }
      if (threadId && !root) await guiMms.writeThreadEditorFile(params, expectedRoot)
      else await guiMms.request('files.writeDirect', params)
    }
  )

  // Search runs in the daemon, never in this process. It deliberately skips the Files panel's
  // folder rules (`files.root`), whose home-directory fallback must never be indexed.
  // The daemon rejects `threadId` and `projectId` together, hence the sequence.
  const searchScoped = async <T>(
    method: string,
    params: Record<string, unknown>,
    projectId?: string,
    threadId?: string | null
  ): Promise<T> => {
    if (!projectId && !threadId) throw new Error('Search needs a project')
    if (threadId) {
      try {
        return await guiMms.request<T>(method, { ...params, threadId })
      } catch (error) {
        // A thread without a project workspace, or with a worktree under
        // recovery, still searches the primary checkout, as the tree shows.
        if (!projectId) throw error
      }
    }
    return guiMms.request<T>(method, { ...params, projectId })
  }
  registerHandler(
    'fs:search',
    (
      _e,
      query: string,
      options?: { limit?: number; kinds?: Array<'file' | 'directory'> },
      projectId?: string,
      threadId?: string | null
    ) => searchScoped<FileSearchResponse>('files.search', { query, ...options }, projectId, threadId)
  )
  registerHandler(
    'fs:grep',
    (
      _e,
      query: string,
      options?: { regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; limit?: number; timeoutMs?: number },
      projectId?: string,
      threadId?: string | null
    ) =>
      searchScoped<FileGrepResponse>(
        'files.grep',
        {
          query,
          regex: options?.regex,
          caseSensitive: options?.caseSensitive,
          wholeWord: options?.wholeWord,
          limit: options?.limit,
          timeoutMs: options?.timeoutMs
        },
        projectId,
        threadId
      )
  )

  // Git reads name the folder by scope, like the mutations below: the thread when the folder is its own
  // worktree, the project otherwise. The daemon resolves the folder; a path from the renderer is never used.
  // A current service (one with `git.heads`) also checks the worktree generation and takes a Retry's number.
  const gitRead = async <T,>(method: string, scope: GitScope | undefined, args?: Record<string, unknown>) => {
    const params = daemonGitReadParams(scope, await guiMms.supports('git.heads'), args)
    return guiMms.request<T>(method, params, undefined, { fresh: typeof scope?.attempt === 'number' })
  }
  registerHandler('git:status', async (_e, scope?: GitScope) =>
    (await gitRead<{ status: GitStatusSnapshot }>('git.status', scope)).status
  )
  // The branches thread cards name, read from Git's files in the daemon (`git.heads`); from the workspace records and
  // status reads of an older service that lacks it.
  registerHandler('git:heads', async (_e, request?: GitHeadsRequest) => {
    const heads: GitHeadsRequest = {
      ...(Array.isArray(request?.threadIds) ? { threadIds: request.threadIds } : {}),
      ...(Array.isArray(request?.projectIds) ? { projectIds: request.projectIds } : {}),
      ...(Number.isSafeInteger(request?.attempt) ? { attempt: request!.attempt } : {})
    }
    if (await guiMms.supports('git.heads')) return guiMms.request<GitHeadsResult>('git.heads', heads)
    return headsFromOlderService((method, params) => guiMms.request(method, params, undefined, { fresh: heads.attempt !== undefined }), heads)
  })
  registerHandler('git:log', async (_e, limit: number | undefined, scope?: GitScope) =>
    (await gitRead<{ commits: GitCommit[] }>('git.log', scope, { limit })).commits
  )
  registerHandler('git:branches', async (_e, scope?: GitScope) =>
    (await gitRead<{ branches: GitBranchInfo }>('git.branches', scope)).branches
  )
  registerHandler('git:diffStats', async (_e, scope?: GitScope) =>
    (await gitRead<{ stats: GitDiffStats }>('git.diffStats', scope)).stats
  )
  // Every Git mutation runs in the daemon, so the thread-worktree rules and the repository lease apply
  // to the GUI like any other client. Storage handlers keep the daemon's error code across IPC.
  const gitMutation = <A extends unknown[]>(channel: string, method: string, toArgs: (...args: A) => Record<string, unknown> = () => ({})): void => {
    registerStorageHandler(channel, async (_e, scope: GitScope, ...args: unknown[]) =>
      guiMms.request(method, daemonGitParams(scope, toArgs(...(args as A))))
    )
  }
  gitMutation('git:checkout', 'git.checkout', (branch: string, options?: GitCheckoutOptions) => ({ branch, dirty: options?.dirty, operationId: options?.operationId }))
  gitMutation('git:commit', 'git.commit', (message: string, options?: GitCommitOptions) => ({ message, amend: options?.amend, expectedBranch: options?.expectedBranch, operationId: options?.operationId, selection: options?.selection }))
  // A proposal, not a mutation, but it names its folder like one and its error codes (no title model) reach the renderer.
  gitMutation('git:suggestCommitMessage', 'git.suggestCommitMessage', (options?: { expectedBranch?: string; selection?: GitCommitSelection }) => ({ expectedBranch: options?.expectedBranch, selection: options?.selection }))
  // What the next commit takes: read as hunks, include or leave out, and undo the last commit of a project folder.
  gitMutation('git:changes', 'git.changes', (options?: { paths?: string[] }) => ({ paths: options?.paths }))
  gitMutation('git:include', 'git.include', (input: GitIncludeRequest | { all: true; include: boolean }) => ({ ...input }))
  gitMutation('git:undoLastCommit', 'git.undoLastCommit', (expectedHead: string) => ({ expectedHead }))
  // Revert hunks or files with a kept copy, put one back, and list those that can be.
  gitMutation('git:revert', 'git.revert', (input: GitRevertRequest) => ({ ...input }))
  gitMutation('git:restoreReverted', 'git.restoreReverted', (revertId: string) => ({ revertId }))
  gitMutation('git:revertedList', 'git.revertedList')
  gitMutation('git:push', 'git.push', (options?: GitPushOptions) => ({ expectedBranch: options?.expectedBranch, operationId: options?.operationId }))
  gitMutation('git:init', 'git.init')
  gitMutation('git:stage', 'git.stage', (input: { paths?: string[]; all?: boolean }) => ({ paths: input?.paths, all: input?.all }))
  gitMutation('git:unstage', 'git.unstage', (input: { paths?: string[]; all?: boolean }) => ({ paths: input?.paths, all: input?.all }))
  gitMutation('git:discard', 'git.discard', (paths: string[]) => ({ paths }))
  gitMutation('git:fetch', 'git.fetch', (options?: GitFetchOptions) => ({ operationId: options?.operationId }))
  gitMutation('git:pull', 'git.pull', (options?: GitPullOptions) => ({ strategy: options?.strategy, operationId: options?.operationId }))
  gitMutation('git:abortInProgress', 'git.abortInProgress', (kind: 'merge' | 'rebase') => ({ kind }))
  gitMutation('git:continueInProgress', 'git.continueInProgress', (kind: GitInProgress, options?: { operationId?: string }) => ({ kind, operationId: options?.operationId }))
  gitMutation('git:createBranch', 'git.createBranch', (name: string, options?: GitBranchOptions) => ({ name, from: options?.from, checkout: options?.checkout }))
  gitMutation('git:renameBranch', 'git.renameBranch', (name: string, newName: string) => ({ name, newName }))
  gitMutation('git:deleteBranch', 'git.deleteBranch', (name: string, options?: GitDeleteBranchOptions) => ({ name, force: options?.force }))
  // The daemon only stops an action for the window connection that started it, which is this sender's.
  registerStorageHandler('git:cancelOperation', async (_e, operationId: string, threadId?: unknown, projectId?: unknown) =>
    guiMms.request<{ cancelled: boolean }>('git.cancelOperation', withProjectId(withThreadId({ operationId }, threadId), projectId))
  )
  // A service from before the upstream check has no such method; the card then shows what the status says.
  registerHandler('git:checkUpstream', async (_e, scope?: GitScope) =>
    (await guiMms.request<{ check: GitUpstreamCheck }>('git.checkUpstream', daemonGitParams(scope))).check
  )
  registerHandler('git:lastCommitMessage', async (_e, scope?: GitScope) =>
    (await guiMms.request<{ message: string | null }>('git.lastCommitMessage', daemonGitParams(scope))).message
  )
  registerHandler('pullRequests:get', async (_e, ref: PullRequestRef | undefined, branch?: string, force?: boolean) => {
    const response = await guiMms.request<{ lookup: unknown }>('pullRequests.get', {
      ...(typeof ref?.threadId === 'string' ? { threadId: ref.threadId } : {}),
      ...(typeof ref?.projectId === 'string' ? { projectId: ref.projectId } : {}),
      ...(typeof branch === 'string' ? { branch } : {}),
      ...(force === true ? { force } : {})
    })
    return response.lookup
  })
  registerHandler('pullRequests:detail', async (_e, ref: PullRequestRef | undefined, number: number, force?: boolean) => {
    const response = await guiMms.request<{ detail: PullRequestDetail }>('pullRequests.detail', {
      ...(typeof ref?.threadId === 'string' ? { threadId: ref.threadId } : {}),
      ...(typeof ref?.projectId === 'string' ? { projectId: ref.projectId } : {}),
      number,
      ...(force === true ? { force } : {})
    })
    return response.detail
  })
  registerHandler('pullRequests:view', async (_e, identity: PullRequestIdentity | undefined, force?: boolean, threadId?: string) => {
    const response = await guiMms.request<{ detail: PullRequestDetail }>('pullRequests.view', {
      ...(typeof threadId === 'string' && threadId ? { threadId } : {}),
      host: identity?.host,
      nameWithOwner: identity?.nameWithOwner,
      number: identity?.number,
      ...(force === true ? { force } : {})
    })
    return response.detail
  })
  registerHandler('pullRequests:draft', async (_e, scope: PullRequestScope, base?: string) => {
    const response = await guiMms.request<{ title: string; body: string; base: string; source: 'model' | 'heuristic' }>(
      'pullRequests.draft',
      { ...pullRequestScopeParams(scope), ...(typeof base === 'string' && base ? { base } : {}) }
    )
    return { title: response.title, body: response.body, base: response.base, source: response.source } satisfies PullRequestDraft
  })
  registerHandler('pullRequests:create', async (_e, scope: PullRequestScope, input: PullRequestFormInput) => {
    const response = await guiMms.request<CreatePullRequestResult>('pullRequests.create', {
      ...pullRequestScopeParams(scope),
      title: input?.title,
      body: input?.body,
      base: input?.base,
      draft: input?.draft === true
    })
    return { pullRequest: response.pullRequest, existing: response.existing === true } satisfies CreatePullRequestResult
  })
  // Merge and close answer with the pull request read back; a refusal carries the host's own reason.
  registerHandler('pullRequests:merge', async (_e, ref: PullRequestRef | undefined, number: number, headSha?: string, method?: PullRequestMergeMethod) => {
    const response = await guiMms.request<PullRequestActionResult>('pullRequests.merge', {
      ...(typeof ref?.threadId === 'string' ? { threadId: ref.threadId } : {}),
      ...(typeof ref?.projectId === 'string' ? { projectId: ref.projectId } : {}),
      number,
      ...(typeof headSha === 'string' && headSha ? { headSha } : {}),
      ...(typeof method === 'string' ? { method } : {})
    })
    return { pullRequest: response.pullRequest, method: response.method } satisfies PullRequestActionResult
  })
  registerHandler('pullRequests:close', async (_e, ref: PullRequestRef | undefined, number: number) => {
    const response = await guiMms.request<PullRequestActionResult>('pullRequests.close', {
      ...(typeof ref?.threadId === 'string' ? { threadId: ref.threadId } : {}),
      ...(typeof ref?.projectId === 'string' ? { projectId: ref.projectId } : {}),
      number
    })
    return { pullRequest: response.pullRequest } satisfies PullRequestActionResult
  })
  registerHandler('pullRequests:mergeMethod', async (_e, ref: PullRequestRef | undefined) => {
    const response = await guiMms.request<{ method: PullRequestMergeMethod | null }>('pullRequests.mergeMethod', {
      ...(typeof ref?.threadId === 'string' ? { threadId: ref.threadId } : {}),
      ...(typeof ref?.projectId === 'string' ? { projectId: ref.projectId } : {})
    })
    return response.method
  })
  registerHandler('pullRequests:baseBranches', async (_e, ref: PullRequestRef | undefined) => {
    const response = await guiMms.request<{ baseBranches: PullRequestBaseBranches }>('pullRequests.baseBranches', {
      ...(typeof ref?.threadId === 'string' ? { threadId: ref.threadId } : {}),
      ...(typeof ref?.projectId === 'string' ? { projectId: ref.projectId } : {})
    })
    return response.baseBranches
  })
  registerStorageHandler('pullRequests:list', async (_e, projectId: string, force?: boolean) => {
    const response = await guiMms.request<{ pullRequests: PullRequestListItem[] }>('pullRequests.list', {
      projectId,
      ...(force === true ? { force } : {})
    })
    return response.pullRequests
  })
  // The daemon's refusals (wrong repository, closed, already has a thread) carry codes the dialog words itself.
  registerStorageHandler('pullRequests:resolve', async (_e, projectId: string, reference: string) =>
    guiMms.request<ResolvedPullRequestSummary>('pullRequests.resolve', { projectId, reference })
  )
  registerStorageHandler('pullRequests:startThread', async (_e, input: StartPullRequestThreadInput) => {
    // The window opens the thread and fills its composer; sending the seed is for clients that have no composer.
    const response = await guiMms.request<StartPullRequestThreadResult & { thread: Thread; threads: Thread[] }>('pullRequests.startThread', {
      projectId: input?.projectId,
      reference: input?.reference,
      ...(input?.allowClosed === true ? { allowClosed: true } : {}),
      ...(input?.allowDuplicate === true ? { allowDuplicate: true } : {}),
      ...(input?.allowWorktreeConfig === true ? { allowWorktreeConfig: true } : {})
    })
    return { thread: response.thread, seed: response.seed, headSha: response.headSha, headMoved: response.headMoved, sent: response.sent, withheld: response.withheld, repositoryConfigChange: response.repositoryConfigChange ?? null }
  })
  registerHandler('pullRequests:pushTarget', async (_e, threadId: string) => {
    const response = await guiMms.request<{ target: PullRequestPushTarget }>('pullRequests.pushTarget', { threadId })
    return response.target
  })
  // A thread's watch of its pull request: `off` or `notify` (a line in the thread).
  registerHandler('pullRequests:watch', async (_e, threadId: string, watch: PullRequestWatchMode, number?: number) => {
    const response = await guiMms.request<{ status: PullRequestWatchStatus }>('pullRequests.watch', {
      threadId,
      watch,
      ...(typeof number === 'number' ? { number } : {})
    })
    return response.status
  })
  registerHandler('pullRequests:watchStatus', async (_e, threadId: string) => {
    const response = await guiMms.request<{ status: PullRequestWatchStatus }>('pullRequests.watchStatus', { threadId })
    return response.status
  })
  registerHandler('editors:list', async (_e, options?: { refresh?: boolean }) =>
    listEditors(options)
  )
  registerHandler('editors:open', async (_e, editorId: string, path: string) => {
    await openInEditor(editorId, path)
  })
  // A file or folder of this computer that a bot's chat names (localFiles.ts): only an existing one by its absolute path.
  registerHandler('localFiles:open', async (_e, path: unknown) => openLocalPath(path))
  registerHandler('localFiles:showInFolder', async (_e, path: unknown) => { await showFileInFolder(path) })
  registerHandler('localFiles:saveCopy', async (event, path: unknown) =>
    saveFileCopy(path, BrowserWindow.fromWebContents(event.sender), app.getPath('downloads')))
  registerHandler('localFiles:stamp', async (_e, path: unknown) => localFileStamp(path))
  registerHandler('localFiles:readPreview', async (_e, folder: unknown, path: unknown, expected: unknown) => readFilePreview(folder, path, expected))
  registerHandler('localFiles:writePreview', async (_e, folder: unknown, path: unknown, preview: unknown, expected: unknown) => { await writeFilePreview(folder, path, preview, expected) })
  registerHandler('localFiles:savePicture', async (event, bytes: unknown, name: unknown) =>
    savePictureBytes(bytes, name, BrowserWindow.fromWebContents(event.sender), app.getPath('downloads')))
  // A file dragged out of the window into Finder, Explorer or another app (fileDrag.ts): the window names it, this
  // process checks that it belongs to the thread and starts the system's drag.
  registerHandler('files:startDrag', async (event, request: unknown) => startFileDrag(event.sender, request, {
    temp: app.getPath('temp'),
    filesRoot: async (scope) => (await guiMms.request<{ root?: string }>('files.root', scope)).root,
    messageTexts: async (threadId) => {
      const snapshot = await guiMms.request<{ messages?: Array<{ content?: unknown }> }>('thread.snapshot', { threadId, newest: 200 })
      return (snapshot.messages ?? []).flatMap((message) => (typeof message.content === 'string' ? [message.content] : []))
    }
  }))
  // A thread of another computer: its folder opens in an editor of this one over SSH. The window names the
  // thread only; the folder is the one the owner answers, and the SSH address is read here from this
  // computer's own records.
  registerHandler('editors:openRemote', async (_e, editorId: string, threadId: string): Promise<RemoteOpenResult> =>
    openRemoteInEditor(editorId, threadId, (method, params) => guiMms.request(method, params))
  )
  registerHandler('editors:remoteRoute', async (_e, threadId: string): Promise<RemoteRoute> => {
    const node = nodeOfThread(threadId)
    if (!node) return { kind: 'none' }
    const { kind } = await remoteRoute((method, params) => guiMms.request(method, params), node, { proxyReady: EDITOR_PROXY_READY })
    return { kind }
  })
  // Asks the computer that runs the thread to allow editor connections from this one. A person there answers.
  registerHandler('editors:askAccess', async (_e, threadId: string): Promise<RemoteAskResult> =>
    askForEditorAccess((method, params) => guiMms.request(method, params), threadId)
  )

  registerHandler('github:status', async () => {
    const response = await guiMms.request<{ availability: unknown }>('github.status')
    return response.availability
  })
  registerHandler('github:createRepository', async (_e, input: GitHubCreateRepositoryInput) => {
    const response = await guiMms.request<{ result: unknown }>('github.createRepository', input)
    return response.result
  })
  // New project's Change: where new and cloned projects go.
  registerHandler('projects:chooseFolder', async (event) => {
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose where new projects go',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  registerHandler('github:chooseCloneDestination', async (event) => {
    const win = windowBySender(event.sender.id)
    const options: Electron.OpenDialogOptions = {
      title: 'Choose an empty folder for the cloned repository',
      buttonLabel: 'Use this folder',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  registerHandler('github:cloneRepository', async (_e, input: GitHubCloneRepositoryInput) => {
    const response = await guiMms.request<{ project: unknown; projects: unknown[] }>(
      'github.cloneRepository',
      input
    )
    broadcast('projects:updated', response.projects)
    return { project: response.project }
  })

  const boundBrowserProfile = (): string => {
    const profileId = guiMms.getWindowBinding()?.profileId
    if (!profileId) throw new Error('Bind this window to a profile before using browser storage')
    return profileId
  }

  registerHandler('browser:navigate', (_e, url: string) => {
    browserView.setProfile(boundBrowserProfile())
    browserView.navigate(url)
    return browserView.getState()
  })
  registerHandler('browser:goBack', () => {
    browserView.setProfile(boundBrowserProfile())
    browserView.goBack()
    return browserView.getState()
  })
  registerHandler('browser:goForward', () => {
    browserView.setProfile(boundBrowserProfile())
    browserView.goForward()
    return browserView.getState()
  })
  registerHandler('browser:reload', () => {
    browserView.setProfile(boundBrowserProfile())
    browserView.reload()
    return browserView.getState()
  })
  registerHandler('browser:getState', () => {
    browserView.setProfile(boundBrowserProfile())
    return browserView.getState()
  })
  // A tab of a thread on another computer browses in that computer's session; the window names the computer (`node`).
  const clearedSession = (node: unknown) => {
    const partition = clearedPartition(boundBrowserProfile(), node)
    if (!partition) throw new Error('Unknown computer for this browser tab')
    return session.fromPartition(partition)
  }
  registerHandler('browser:clearCookies', async (_e, node?: unknown) => {
    await clearedSession(node).clearStorageData({
      storages: ['cookies']
    })
  })
  registerHandler('browser:clearCache', async (_e, node?: unknown) => {
    await clearedSession(node).clearCache()
  })
  // A deleted bot's in-app browser data: the service names the partitions (never the page), each checked to be a bot
  // partition of this window's profile before anything is cleared; the folder goes at the next start.
  registerHandler('browser:purgeDeletedBots', async () => {
    const profileId = boundBrowserProfile()
    const state = await guiMms.request<BrowserTabRequests>('browser.tabRequests', { profileId })
    let purged = 0
    for (const partition of state.botPurges ?? []) {
      try {
        await purgeBotBrowserPartition({ userDataPath: app.getPath('userData'), fromPartition: (name) => session.fromPartition(name) }, profileId, partition)
        await guiMms.request('browser.botPurged', { profileId, partition })
        purged++
      } catch (error) {
        console.warn('a deleted bot\'s browser data could not be erased', { error: error instanceof Error ? error.message : String(error) })
      }
    }
    return purged
  })
  registerHandler('browser:setVisible', (_e, visible: boolean) => {
    browserView.setProfile(boundBrowserProfile())
    browserView.setVisible(visible)
  })
  registerHandler('browser:setBounds', (_e, bounds: BrowserBounds) => {
    browserView.setProfile(boundBrowserProfile())
    browserView.setBounds(bounds)
  })

  // Daemon-owned settings/providers — chrome cache is updated from protocol only.
  registerHandler('settings:get', async () => {
    const res = await guiMms.request<{ settings: MousseSettings }>('settings.get')
    const senderId = guiMms.getCurrentSenderId()
    if (senderId !== null) {
      const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.id === senderId)
      if (win && windows.roleOf(win) === 'pill') return res.settings
      rememberWindowSettings(senderId, res.settings)
      applyWindowAccentBackground(win, res.settings)
    }
    if (guiMms.getWindowBinding()?.profileId === guiMms.getBaseBinding()?.profileId) {
      try {
        settings.set(res.settings)
      } catch {
        /* chrome mirror best-effort */
      }
    }
    return res.settings
  })
  registerHandler('settings:set', async (event, partial: MousseSettingsUpdate) => {
    const res = await guiMms.request<{ settings: MousseSettings }>('settings.set', {
      partial
    })
    const win = BrowserWindow.fromWebContents(event.sender)
    if (win && windows.roleOf(win) === 'pill') return res.settings
    rememberWindowSettings(event.sender.id, res.settings)
    if (guiMms.getWindowBinding()?.profileId === guiMms.getBaseBinding()?.profileId) {
      try {
        settings.set(res.settings)
      } catch {
        /* ignore */
      }
    }
    applyWindowAccentBackground(win, res.settings)
    return res.settings
  })
  // Chords the renderer can run when they are typed into the browser surface (see menu/guestShortcutForward).
  registerHandler('commands:setGuestShortcuts', (event, entries: unknown) => {
    setGuestShortcuts(event.sender.id, entries)
  })
  registerHandler('settings:getOptions', async () => {
    const res = await guiMms.request<{ options: unknown }>('settings.getOptions')
    return res.options
  })
  registerHandler('settings:getTitleOptions', async () => {
    const res = await guiMms.request<{ titleOptions: unknown }>('settings.titleOptions')
    return res.titleOptions
  })

  registerHandler('lineEdits:getStats', () => guiMms.request('stats.lineEdits'))
  registerHandler('usageStats:getStats', () => guiMms.request('stats.usage'))

  registerHandler('providers:getUsage', async () =>
    guiMms.request('providers.getUsage')
  )
  registerHandler('providers:usageSlots', async () => guiMms.request('providers.usageSlots'))
  // With `node`, another computer's trends, through the routed row (`routed.providers.limitTrends`).
  registerHandler('providers:limitTrends', async (_e, range: LimitTrendRange, node?: unknown) =>
    guiMms.request('providers.limitTrends', { range, ...(typeof node === 'string' && node ? { node } : {}) }))
  registerHandler('providers:watchUsage', async (_e, providerId: string) => guiMms.request('providers.watchUsage', { providerId }))
  registerHandler('usage:history', async (_e, request: UsageHistoryRequest) => guiMms.request('usage.history', request))
  registerHandler('providers:useLimitReset', async (_e, request: { providerId: string; creditId?: string }) =>
    guiMms.request('providers.useLimitReset', request)
  )
  registerHandler('providers:getUsageFor', async (_e, request: { providerId: string; accountId?: string; preview?: boolean }) =>
    guiMms.request('providers.getUsageFor', request)
  )
  registerHandler('providers:setUsageProxyKey', async (_e, providerId: string, key: string) =>
    guiMms.request('providers.setUsageProxyKey', { providerId, key })
  )
  registerHandler('providers:clearUsageProxyKey', async (_e, providerId: string) => {
    await guiMms.request('providers.clearUsageProxyKey', { providerId })
  })
  registerHandler('providers:getSubscriptionUsage', async (_e, providerId: string) => {
    const res = await guiMms.request<{ usage?: string }>('providers.getSubscriptionUsage', {
      providerId
    })
    return res.usage
  })

  // Read aloud. Local model state is installation-wide, so every window hears about it.
  const localTtsModels = new LocalModelManager({
    rootDir: defaultLocalModelsRoot('tts'),
    models: LOCAL_TTS_MODELS,
    onStatus: (status) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('readAloud:localModelStatus', status)
      }
    }
  })
  registerHandler('readAloud:localModels', () => localTtsModels.list())
  registerHandler('readAloud:downloadLocalModel', (_e, modelId: string) => localTtsModels.download(modelId))
  registerHandler('readAloud:cancelLocalModelDownload', (_e, modelId: string) => localTtsModels.cancel(modelId))
  registerHandler('readAloud:deleteLocalModel', (_e, modelId: string) => localTtsModels.delete(modelId))
  registerHandler('readAloud:readLocalModelFile', (_e, modelId: string, path: string) =>
    localTtsModels.readFile(modelId, path)
  )
  // Kokoro on the native voice engine, one process per model (see NativeTtsSlots). The text front
  // end, with its espeak-ng, loads on the first segment.
  const kokoroFrontEnds = new Map<string, Promise<KokoroFrontEnd>>()
  const kokoroFrontEnd = (model: KokoroTtsModel): Promise<KokoroFrontEnd> => {
    let frontEnd = kokoroFrontEnds.get(model.id)
    if (!frontEnd) {
      frontEnd = import('../readAloud/kokoroText').then(
        ({ KokoroFrontEnd }) => new KokoroFrontEnd(model, (path) => localTtsModels.readFile(model.id, path))
      )
      kokoroFrontEnds.set(model.id, frontEnd)
    }
    return frontEnd
  }
  const nativeTts = new NativeTtsSlots({
    spawn: () => spawnVoiceEngine(voiceEnginePath(app)),
    isDownloaded: async (modelId) => (await localTtsModels.status(modelId)).state.status === 'downloaded',
    modelPath: (model) => localTtsModels.filePath(model.id, kokoroOnnxFile(model)),
    prepare: async (model, text, voice) => (await kokoroFrontEnd(model)).prepare(text, voice)
  })
  app.on('will-quit', () => nativeTts.dispose())
  registerHandler('readAloud:nativeOpen', (event, modelId: unknown) => nativeTts.open(event.sender, modelId))
  registerHandler('readAloud:nativeSpeak', (event, slotId: unknown, text: unknown, voice: unknown, speed: unknown) =>
    nativeTts.speak(event.sender, slotId, text, voice, speed)
  )
  registerHandler('readAloud:nativeCancel', (event, slotId: unknown) => nativeTts.cancel(event.sender, slotId))
  registerHandler('readAloud:nativeClose', (event, slotId: unknown) => nativeTts.close(event.sender, slotId))
  registerHandler('readAloud:synthesizeWithProvider', async (_e, request: ProviderSpeechRequest): Promise<ProviderSpeechResult> => {
    const res = await guiMms.request<{ audioBase64: string; mimeType: string }>('providers.synthesizeSpeech', {
      providerId: request?.providerId,
      modelId: request?.modelId,
      text: request?.text,
      voice: request?.voice
    })
    return { audio: Buffer.from(res.audioBase64, 'base64'), mimeType: res.mimeType }
  })

  // Dictation. Same installation-wide model state as read aloud, for speech-to-text.
  registerMeetingIpc(
    registerHandler,
    guiMms,
    (sender, token) => isPillSender(sender.id) && microphones.owns(sender, 'meeting', token),
    services.systemAudio
  )
  const localSttModels = new LocalModelManager({
    rootDir: defaultLocalModelsRoot('stt'),
    models: LOCAL_STT_MODELS,
    onStatus: (status) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send('dictation:localModelStatus', status)
      }
    }
  })
  registerHandler('dictation:localModels', () => localSttModels.list())
  registerHandler('dictation:downloadLocalModel', (_e, modelId: string) => localSttModels.download(modelId))
  registerHandler('dictation:cancelLocalModelDownload', (_e, modelId: string) => localSttModels.cancel(modelId))
  registerHandler('dictation:deleteLocalModel', (_e, modelId: string) => localSttModels.delete(modelId))
  registerHandler('dictation:readLocalModelFile', (_e, modelId: string, path: string) =>
    localSttModels.readFile(modelId, path)
  )
  registerHandler(
    'dictation:transcribeWithProvider',
    async (_e, request: ProviderTranscriptionRequest): Promise<ProviderTranscriptionResult> => {
      const audio = request?.audio
      if (!(audio instanceof Uint8Array)) throw new Error('No recording to transcribe')
      if (audio.byteLength > PROVIDER_STT_MAX_BYTES) throw new Error('The recording is too long to transcribe with this provider. Record a shorter message.')
      const res = await guiMms.request<{ text: string }>('providers.transcribeAudio', {
        providerId: request.providerId,
        modelId: request.modelId,
        mimeType: request.mimeType,
        audioBase64: Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength).toString('base64')
      })
      return { text: res.text }
    }
  )

  registerHandler('webTools:getCredentialStatus', async () => {
    const res = await guiMms.request<{ credentials: { exa: boolean; parallel: boolean } }>(
      'webTools.getCredentialStatus'
    )
    return res.credentials
  })
  registerHandler('webTools:setApiKey', async (_e, service: 'exa' | 'parallel', apiKey: string) => {
    await guiMms.request('webTools.setApiKey', { service, apiKey })
  })
  registerHandler('webTools:clearApiKey', async (_e, service: 'exa' | 'parallel') => {
    await guiMms.request('webTools.clearApiKey', { service })
  })
  // Harness gateway. Changes reach every window as `providers:snapshots` and operation progress as
  // `providers:operation` through the protocol event bridge; long operations return an id at once.
  registerHandler('providers:snapshots', async (_e, scope: unknown) => {
    const res = await guiMms.request<{ snapshots: unknown[] }>('providers.snapshots', { scope })
    return res.snapshots
  })
  const instanceCommand = <K extends string>(method: string, key: K) =>
    async (params: Record<string, unknown>): Promise<unknown> =>
      (await guiMms.request<Record<K, unknown>>(method, params))[key]
  const addOptions = instanceCommand('providers.catalog.addOptions', 'options')
  const addInstance = instanceCommand('providers.instances.add', 'snapshot')
  const setInstanceSecret = instanceCommand('providers.instances.setSecret', 'snapshot')
  const configureInstance = instanceCommand('providers.instances.configure', 'snapshot')
  const setInstanceEnabled = instanceCommand('providers.instances.setEnabled', 'snapshot')
  const installInstance = instanceCommand('providers.instances.install', 'operation')
  const cancelInstanceInstall = instanceCommand('providers.instances.cancelInstall', 'cancelled')
  const updateInstance = instanceCommand('providers.instances.update', 'operation')
  const signInInstance = instanceCommand('providers.instances.signIn', 'operation')
  const respondInstanceSignIn = instanceCommand('providers.instances.respondSignIn', 'ok')
  const signOutInstance = instanceCommand('providers.instances.signOut', 'snapshot')
  const recheckInstance = instanceCommand('providers.instances.recheck', 'snapshot')
  const instanceVendorSettings = instanceCommand('providers.instances.vendorSettings', 'settings')
  const setInstanceVendorSetting = instanceCommand('providers.instances.setVendorSetting', 'settings')
  const instanceModelRoute = instanceCommand('providers.instances.modelRoute', 'route')
  const setInstanceModelRoute = instanceCommand('providers.instances.setModelRoute', 'route')
  const addPreview = (params: Record<string, unknown>) => guiMms.request('providers.instances.addPreview', params as never)
  const moveInstance = instanceCommand('providers.instances.move', 'result')
  const removeInstanceInstall = instanceCommand('providers.instances.removeInstall', 'result')
  const searchRegistry = instanceCommand('providers.registry.search', 'agents')
  const refreshInstanceModels = instanceCommand('providers.instances.refreshModels', 'snapshot')
  const refreshAllInstanceModels = instanceCommand('providers.instances.refreshAllModels', 'results')
  const setInstanceModelPrefs = instanceCommand('providers.instances.setModelPrefs', 'snapshot')
  // The daemon validates every payload.
  registerHandler('providers:catalog:addOptions', async () => addOptions({}))
  registerHandler('providers:instances:add', async (_e, input: Record<string, unknown>) => addInstance(input))
  // The key goes to the daemon only; it is never logged or broadcast.
  registerHandler('providers:instances:setSecret', async (_e, instanceId: string, value: string) =>
    setInstanceSecret({ instanceId, value }))
  registerHandler('providers:instances:remove', async (_e, instanceId: string) => {
    await guiMms.request('providers.instances.remove', { instanceId })
  })
  registerHandler('providers:instances:configure', async (_e, instanceId: string, patch: unknown) =>
    configureInstance({ instanceId, patch }))
  registerHandler('providers:instances:setEnabled', async (_e, instanceId: string, enabled: unknown) =>
    setInstanceEnabled({ instanceId, enabled }))
  registerHandler('providers:instances:install', async (_e, instanceId: string) => installInstance({ instanceId }))
  registerHandler('providers:instances:cancelInstall', async (_e, operationId: string) =>
    cancelInstanceInstall({ operationId }))
  registerHandler('providers:instances:update', async (_e, instanceId: string, version?: string) =>
    updateInstance({ instanceId, ...(typeof version === 'string' ? { version } : {}) }))
  registerHandler('providers:instances:signIn', async (_e, instanceId: string, method?: string) =>
    signInInstance({ instanceId, method }))
  registerHandler('providers:instances:respondSignIn', async (_e, operationId: string, response: unknown) =>
    respondInstanceSignIn({ operationId, response }))
  registerHandler('providers:instances:signOut', async (_e, instanceId: string) => signOutInstance({ instanceId }))
  registerHandler('providers:instances:recheck', async (_e, instanceId: string) => recheckInstance({ instanceId }))
  // The provider's own settings file, on this computer's service only; secrets come back masked.
  registerHandler('providers:instances:vendorSettings', async (_e, instanceId: string) => instanceVendorSettings({ instanceId }))
  registerHandler('providers:instances:setVendorSetting', async (_e, input: SetVendorSettingInput) =>
    setInstanceVendorSetting({
      instanceId: input?.instanceId,
      key: input?.key,
      value: input?.value,
      expectedRevision: input?.expectedRevision
    }))
  // A Codex entry's model provider, on this computer's service only; the key comes back masked.
  registerHandler('providers:instances:modelRoute', async (_e, instanceId: string) => instanceModelRoute({ instanceId }))
  registerHandler('providers:instances:setModelRoute', async (_e, input: SetModelRouteInput) =>
    setInstanceModelRoute({
      instanceId: input?.instanceId,
      route: input?.route ? { table: input.route.table, baseUrl: input.route.baseUrl } : null
    }))
  registerHandler('providers:instances:addPreview', async (_e, input: unknown) => addPreview(objectParams(input)))
  registerHandler('providers:instances:move', async (_e, instanceId: string, toInstanceId: string, options?: { copyKey?: boolean }) =>
    moveInstance({ instanceId, toInstanceId, copyKey: options?.copyKey === true }))
  registerHandler('providers:instances:removeInstall', async (_e, instanceId: string, force: unknown) =>
    removeInstanceInstall({ instanceId, force: force === true }))
  registerHandler('providers:registry:search', async (_e, query: unknown) => searchRegistry({ query: typeof query === 'string' ? query : '' }))
  registerHandler('providers:instances:refreshModels', async (_e, instanceId: string) =>
    refreshInstanceModels({ instanceId }))
  registerHandler('providers:instances:refreshAllModels', async () => refreshAllInstanceModels({}))
  registerHandler('providers:instances:setModelPrefs', async (_e, instanceId: string, patch: unknown) =>
    setInstanceModelPrefs({ instanceId, patch }))
  // Local model servers (Add provider → Local models). A server's key goes to the daemon only; it is never logged.
  registerHandler('providers:local:detect', async () => (await guiMms.request<{ rows: unknown[] }>('providers.local.detect', {})).rows)
  registerHandler('providers:local:connect', async (_e, input: unknown) => guiMms.request('providers.local.connect', objectParams(input)))
  registerHandler('providers:local:setModel', async (_e, input: unknown) =>
    (await guiMms.request<{ ok: boolean }>('providers.local.setModel', objectParams(input))).ok)
  registerHandler('providers:local:checkTools', async (_e, input: unknown) => guiMms.request('providers.local.checkTools', objectParams(input)))
  // Settings → Providers of another computer: the call goes to that computer through this computer's service, which
  // routes only the rows the routed table offers. A key in `params` is passed on and never kept or logged here.
  registerHandler('providers:remote', async (_e, node: unknown, method: unknown, params: unknown) => {
    const key = typeof method === 'string' ? REMOTE_PROVIDER_RESULTS[method] : undefined
    if (!key) throw new Error('Not a provider call another computer takes.')
    if (typeof node !== 'string' || !node) throw new Error('Choose a computer.')
    const body = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {}
    const res = await guiMms.request<Record<string, unknown>>(method as never, { ...body, node } as never)
    return key === '.' ? res : res[key]
  })
  // A bot's "export your memory" ask and its chat's Attach pick here, with the system's pickers.
  registerHandler('dialog:pickFolder', async (event, request: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const input = (request ?? {}) as { title?: unknown; buttonLabel?: unknown }
    const options: Electron.OpenDialogOptions = {
      ...(typeof input.title === 'string' ? { title: input.title } : {}),
      ...(typeof input.buttonLabel === 'string' ? { buttonLabel: input.buttonLabel } : {}),
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  // A file pasted into a composer has no path: it is written to the temporary folder. A bot's waits there until the
  // service copies it; a thread's is read there by the thread's agent.
  registerHandler('attachments:stage', async (_event, target: unknown, name: unknown, bytes: unknown) => {
    const scope = target as { kind?: unknown; threadId?: unknown } | null
    if (scope?.kind === 'bot') return stageBotAttachment(app.getPath('temp'), name, bytes)
    if (scope?.kind === 'thread') return stageThreadAttachment(app.getPath('temp'), scope.threadId, name, bytes)
    throw new Error('A pasted file needs a bot or a thread.')
  })
  // A file picked or dropped into a thread's composer from outside the thread's folder: a copy is kept with the
  // thread, so its other devices can open it (`keepAttachedFile`); otherwise, or when the copy fails, its own path.
  registerHandler('attachments:keep', async (_event, threadId: unknown, path: unknown) => keepAttachedFile({
    temp: app.getPath('temp'),
    workspace: async (id) => {
      const { thread } = await guiMms.request<{ thread?: { projectId?: string } }>('threads.get', { threadId: id })
      if (!thread) throw new Error('Thread not found')
      // A chat without a project has no folder of its own (its Files panel shows the home folder).
      return thread.projectId ? (await guiMms.request<{ root?: string }>('files.root', { threadId: id })).root : undefined
    }
  }, threadId, path))
  // That copy, for a message that was certainly not sent (refused, or stopped before it went): removed again.
  registerHandler('attachments:discard', async (_event, path: unknown) => discardKeptFile(path))
  // A page in a browser without a window (a bot's, or a thread's) asks for files: this computer's own dialog
  // picks them, and the window's renderer gets a one-time token for them, never the paths.
  const browserFilesDeps = (event: Electron.IpcMainInvokeEvent): BrowserViewFilesDeps => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return {
      showOpenDialog: (options) => (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)),
      stat: (path) => stat(path),
      readFile: readFileUpTo,
      request: ((method: string, params: unknown) => guiMms.request(method as never, params as never)) as BrowserViewFilesDeps['request']
    }
  }
  registerHandler('bots:chooseBrowserFiles', async (event, request: unknown) => chooseBrowserViewFiles(request, 'botId', browserFilesDeps(event)))
  registerHandler('browser:chooseViewFiles', async (event, request: unknown) => chooseBrowserViewFiles(request, 'threadId', browserFilesDeps(event)))
  registerHandler('dialog:pickExecutable', async (event, request: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return pickExecutable((options) => (win ? dialog.showOpenDialog(win, options) : dialog.showOpenDialog(options)), request)
  })
  registerHandler('providers:openLoginUrl', async (_e, url: string) => {
    const ok = await openExternalSafely(
      (target) => shell.openExternal(target),
      url,
      'providers:openLoginUrl'
    )
    return { ok }
  })

  registerHandler('app:restart', async () => {
    if (services.requestAppRestart) {
      await services.requestAppRestart()
      return { ok: true }
    }
    app.relaunch()
    app.quit()
    return { ok: true }
  })

  registerHandler('window:syncBackground', (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    if (!win || win.isDestroyed()) return false
    return applyWindowMaterial(win, settings)
  })
  registerHandler('app:navigateMainView', (_e, view: MainView) => {
    broadcast('app:navigateMainView', view)
  })
  // Each window says how many of its threads need the person; the app icon shows the total.
  // Settings' "Try it": the system notification and sound an event would use, chosen by the renderer,
  // which shows the toast itself.
  registerHandler('notifications:preview', (event, request: unknown) => {
    const { kind, system, sound } = (request ?? {}) as { kind?: unknown; system?: unknown; sound?: unknown }
    if (kind !== 'completed' && kind !== 'question' && kind !== 'idle') return
    const showBanner = system === true && Notification.isSupported()
    const audible = sound === true
    if (showBanner) {
      const content = getThreadNotificationPresentation(kind, { notifications: { threadCompletionSound: audible, allRemoteThreads: false } })
      const useWindowsCompletionSound = process.platform === 'win32' && audible
      const notification = new Notification({
        title: 'Example thread',
        ...content,
        silent: useWindowsCompletionSound ? true : content.silent
      })
      const win = BrowserWindow.fromWebContents(event.sender)
      notification.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus() } })
      notification.show()
      if (useWindowsCompletionSound) playThreadCompletionSound()
      return
    }
    if (audible) playThreadCompletionSound()
  })

  registerHandler('app:attentionCount', (event, count: unknown) => {
    const sender = event.sender
    const value = typeof count === 'number' && Number.isFinite(count) ? count : 0
    const profile = guiMms.getWindowBindingForSender(sender.id)?.profileId ?? currentProfileKey()
    if (!attentionCounts.has(sender.id)) {
      sender.once('destroyed', () => showAttentionCount(attentionCounts.drop(sender.id)))
    }
    showAttentionCount(attentionCounts.set(sender.id, profile, value))
  })
  registerHandler('window:focusMain', () => {
    const win = getMainWindow()
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  registerHandler('window:minimize', () => {
    getMainWindow()?.minimize()
  })
  registerHandler('window:maximize', () => {
    const win = getMainWindow()
    if (!win) return
    toggleWindowZoom(win, settings)
  })
  registerHandler('window:dragStart', (_e, point: WindowDragPoint) => {
    const win = getMainWindow()
    if (!win) return
    beginWindowDrag(win, settings, point)
  })
  registerHandler('window:dragMove', (_e, point: WindowDragPoint) => {
    const win = getMainWindow()
    if (!win) return
    updateWindowDrag(win, settings, point)
  })
  registerHandler('window:dragEnd', () => {
    const win = getMainWindow()
    if (!win) return
    endWindowDrag(win, settings)
  })
  registerHandler('window:close', () => {
    console.info('[window] Close requested by caption control')
    getMainWindow()?.close()
  })
  registerHandler('window:isMaximized', () => {
    const win = getMainWindow()
    return win ? isWindowZoomed(win) : false
  })
  registerHandler('clipboard:showCopyMenu', (event, x: number, y: number, text: string) => {
    showCopyMenu(() => windowBySender(event.sender.id) ?? null, x, y, text)
  })
  registerHandler('clipboard:writeImage', (_e, png: unknown) => writePngToClipboard(png))
  // A pasted picture's own file or JPEG bytes, when the clipboard carries them beside the bitmap.
  registerHandler('clipboard:originalImage', () => systemClipboard().readOriginalImage())
  registerHandler('zoom:pageKeyboard', (event, on: unknown) => { setPageKeyboard(event.sender.id, on === true) })
  registerHandler('window:fileFullScreen', (event, on: unknown) => fileFullScreenFor(event.sender.id)?.set(on === true))

  return { syncDaemonTurnSnapshot }
}

export function attachWindowListeners(
  getWindow: () => BrowserWindow | null,
  settings: SettingsStore
): void {
  attachWindowStateListeners(getWindow, settings)
  attachWindowFocusListeners(getWindow, settings)
}
