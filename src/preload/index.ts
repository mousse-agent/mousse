import type { AppletApi, AppletUiEvent } from '../shared/appletRuntime'
import type { MeetingAudioChunk, MeetingDetail, MeetingRecord, MeetingSegment, MeetingSource } from '../mms/meetings/types'
import type { GitSetup } from '../shared/gitSetup'
import type { LocalFilePreview } from '../shared/filePreview'
import type { FileStart } from '../shared/fileStart'
import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'
import { GROUP_CONSENT_METHODS } from '../shared/groupPermissions'
import type { BreachKind, MemoryNotice, MemoryStatus } from '../shared/diagnostics/memory'
import type { WindowCacheSize } from '../shared/diagnostics/profiler'
import { RENDERER_ERROR_CHANNEL, type RendererErrorReport } from '../shared/diagnostics/rendererError'
import { readStartupAppearanceArgument } from '../shared/startupAppearance'
import { readHomeFolderArgument } from '../shared/homeFolderArgument'
import { KEPT_ZOOM_ARGUMENT, KEPT_ZOOM_CHANNEL } from '../shared/keptZoom'
import { MAX_STAGED_FILE_BYTES, stagedFileTooLargeText } from '../shared/attachedFilesMarker'
import { MAX_DRAG_BYTES, type FileDragAnswer, type FileDragRequest } from '../shared/fileDrag'
import type { FontRole, LoadedGoogleFont } from '../shared/fontSettings'
import type { NetStatus } from '../shared/net/local'
import type { ComputerStatusChange } from '../shared/netEngine/computerStatus'
import type { ComputerProjectList } from '../shared/bridge/computerProjects'
import type { ThreadToastPayload } from '../shared/threadToast'
import type { HandedFileNow } from '../shared/handedFiles'
import type { RemoteOpenResult, RemoteRoute } from '../shared/remoteEditor'
import type { CommandId, CommandRun } from '../shared/commands'
import type { ProjectIconChoice, ProjectIconImage } from '../shared/projectIcon'
import type { StoredWallpaperInfo, WallpaperPieceResult } from '../shared/themes/wallpaperImage'
import type { SpeechConnections } from '../shared/speechProviders'
import type { LocalTtsModelId, LocalTtsModelStatus, NativeSpeechResult, ProviderSpeechRequest, ProviderSpeechResult } from '../shared/readAloud'
import type { LocalSttModelId, LocalSttModelStatus, ProviderTranscriptionRequest, ProviderTranscriptionResult } from '../shared/dictation'
import type { WindowResizeEdge } from '../shared/windowResize'
import { UPDATE_IPC, type UpdateChannel, type UpdateState } from '../shared/updates'
import { WHATS_NEW_IPC, type WhatsNewState } from '../shared/changelog'
import { REMOTE_UPDATE_IPC, type RemoteUpdateToast } from '../shared/remoteUpdates'
import { ipcResult } from '../shared/ipcFailure'
import type {
  ExtensionAccountsView,
  ExtensionAppPasswordRequest,
  ExtensionCatalogListRequest,
  ExtensionCatalogListResponse,
  ExtensionConnectionsView,
  ExtensionGoogleSignInStartRequest,
  ExtensionInstallRequest,
  ExtensionKeyPoolView,
  ExtensionListResponse,
  ExtensionMediaRequest,
  ExtensionMediaResponse,
  ExtensionMutationResponse,
  ExtensionPanelCloseRequest,
  ExtensionPanelCloseResponse,
  ExtensionPanelCommand,
  ExtensionPanelEvent,
  ExtensionPanelListRequest,
  ExtensionPanelListResponse,
  ExtensionPanelOpenRequest,
  ExtensionPanelOpenResponse,
  ExtensionPanelOwnerKind,
  ExtensionRegistryAddRequest,
  ExtensionRegistryRemoveRequest,
  ExtensionRollbackRequest,
  ExtensionSetConnectionRequest,
  ExtensionSetEnabledRequest,
  ExtensionSettingsUpdateRequest,
  ExtensionSettingsView,
  ExtensionsChangedEventData,
  ExtensionUninstallRequest,
  ExtensionUpdateRequest,
  SearchProviderSelection,
  SearchSettingsView
} from '../shared/extensions/types'
import type { MousseExtensionSessionInfo } from '../shared/extensions/sdk'
import type { ComputerFailureKind, LocalOnlyRefusal } from '../shared/bridge/computerErrors'
import type { SubagentForkRequest, SubagentForkResult, SubagentSummary, SubagentsUpdatedEvent, SubagentTakeawayCancelRequest, SubagentTakeawayCancelResult, SubagentTakeawayRequest, SubagentTakeawayResult } from '../shared/subagents'
import type { AgentWorkflowAgentLog } from '../shared/agentWorkflow'
import type { ThreadBackgroundWork } from '../shared/backgroundWork'
import type { ThreadArchiveRefusal } from '../shared/archiveBlockers'
import type {
  Agent,
  ThreadFreshness,
  ChatMessage,
  ThreadMessagesSnapshot,
  OrchestratorContextUsageInput,
  OrchestratorSendInput,
  OrchestratorSteerResult,
  ContextUsageSnapshot,
  FileAsset,
  EditorInfo,
  FileEntry,
  FileMediaSource,
  FileText,
  FileGrepResponse,
  FilesChangedEvent,
  FollowedFolder,
  FileSearchResponse,
  GitBranchInfo,
  GitBranchOptions,
  GitCheckoutOptions,
  GitCheckoutResult,
  GitCommit,
  GitCommitOptions,
  GitCommitSelection,
  GitChangesResult,
  GitIncludeRequest,
  GitIncludeResult,
  GitSelectionState,
  GitRestoreRevertedResult,
  GitRevertedItem,
  GitRevertRequest,
  GitRevertResult,
  GitCommitSuggestion,
  GitDeleteBranchOptions,
  GitDiffStats,
  GitFetchOptions,
  GitFetchResult,
  GitContinueResult,
  GitInProgress,
  GitUpstreamCheck,
  GitOperationEvent,
  GitMutationResult,
  GitKeptCopy,
  GitPullOptions,
  GitPullRequestLookup,
  GitPullResult,
  GitPushOptions,
  GitScope,
  GitStatusSnapshot,
  GitHeadsRequest,
  GitHeadsResult,
  MainView,
  OrchestratorResponse,
  PermissionMode,
  ThreadForkOptions,
  Project,
  PtyCreateRequest,
  PtyCreateResult,
  PtyOutput,
  QueuedMessage,
  QueueEditResult,
  CreateScheduledJobInput,
  ScheduledJob,
  ScheduledJobPatch,
  ScheduledWebhookDeliveryLog,
  ScheduledWebhookGrant,
  ScheduledSettings,
  ScheduledSettingsUpdate,
  SchedulerStatus,
  ThreadSearchResponse,
  PendingUserQuestions,
  Task,
  TaskStatus,
  Thread,
  ThreadAnsweredAsInput,
  ThreadListVersion,
  ThreadRowPayload,
  ThreadActivitySnapshot,
  ThreadActivityState,
  TurnState,
  TurnStateSnapshot,
  QuestionAnswerOutcome,
  ThreadApprovalRequest,
  UserQuestionAnswers, UserQuestionAttachments
} from '../shared/types'
import type { BotTerminalCreated, BotTerminalRef } from '../shared/bots/personal/terminal'
import type {
  CreatePullRequestResult,
  PullRequestActionResult,
  PullRequestBaseBranches,
  PullRequestCheckLog,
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
} from '../shared/pullRequests'
import type { IssueRead } from '../shared/issues'
import type { PullRequestCommits, PullRequestFileContent, PullRequestFiles } from '../shared/pullRequestFiles'
import type { PullRequestGuide } from '../shared/pullRequestGuide'
import type { RepositoryListRead, RepositoryListRequest } from '../shared/repositoryLists'
import type { PullRequestChange, PullRequestChanged, PullRequestChoiceKind, PullRequestChoices, PullRequestTarget } from '../shared/pullRequestChanges'
import type { ProfileCreateInput, ProfilePublicDto, ProfileUpdateInput } from '../shared/profiles/types'
import type { WarmStartView } from '../shared/warmStart'
import type { MousseSettings, MousseSettingsUpdate, SettingsOptions, ThreadNotificationEvent, TitleOptions } from '../shared/settings'
import type { PillAction, PillContentBounds, PillShapeRect, PillShortcutStatus, PillSizeRequest, SystemAudioAvailability } from '../shared/pill'
import type { PasteResult, UndoResult } from '../shared/pillTextDelivery'
import type { LineEditStatsSnapshot, UsageStatsSnapshot } from '../shared/lineEditStats'
import type {
  McpConfigSourceDescriptor,
  McpServerConfig,
  McpToolDescriptor,
  SkillReadResult,
  SkillsRegistrySnapshot
} from '../shared/integrations'
import type { UsageHistoryRequest, UsageHistoryResponse } from '../shared/usageHistory'
import type { LimitTrendRange, LimitTrendsResponse } from '../shared/limitTrends'
import type { CliInstallEvent, ProviderUsage, UsageForResponse, UsageProxyKeyResult, UsageSlotsResponse, UseLimitResetResponse } from '../shared/providerAuth'
import type { InstanceSnapshot, ModelRefreshResult, ProviderSnapshotsEvent } from '../shared/harness/status'
import type { SetVendorSettingInput, VendorSettingsView } from '../shared/harness/vendorSettings'
import type { ModelRouteView, SetModelRouteInput } from '../shared/harness/modelRoute'
import type { MoveResult } from '../shared/harness/move'
import type { LocalCheckToolsInput, LocalCheckToolsResult, LocalConnectInput, LocalConnectResult, LocalServerRow, LocalSetModelInput } from '../shared/localServers'
import type {
  AddInstanceInput,
  AddPreview,
  ComputerSignInState,
  HarnessDriverKind,
  InstanceConfigPatch,
  ModelPrefsPatch,
  ProviderAddOption,
  ProviderOperationEvent,
  ProviderOperationStarted,
  ProviderScope,
  RegistryAgentView,
  RemoveInstallResult,
  SignInResponse
} from '../shared/harness/types'
import type { BotReplyEvent, BotsPersonalV2EventData } from '../shared/bots/personal/methods'
import type { BotTalkUsageEvent } from '../shared/bots/personal/talkUsage'
import type { PlatformRequestApi, PlatformRequestErrorShape, PlatformRequestMethod, PlatformResponse } from '../shared/platform'
import type { ChatReference } from '../shared/chatReferences'
import type { ReviewFileParams, ReviewFileResult, ReviewFilesParams, ReviewFilesResult } from '../shared/review'
import type { NativeBrowserApi, NativeBrowserEvent, NativeBrowserState } from '../shared/nativeBrowser'
import type { TurnFileParams, TurnFileRead, TurnFileReply } from '../shared/turnFiles'
import type {
  GitHubApi,
  GitHubAvailability,
  GitHubCreateRepositoryInput,
  GitHubCreateRepositoryResult
} from '../shared/github'

interface ChatReferencesApi {
  resolve(reference: ChatReference): Promise<ChatReference | null>
}

export interface AppInfo {
  deviceName?: string
  platform: string
  repoRoot: string
  llmProvider: string
}

// Before the page's first script, which would else run at another zoom on a busy computer (`src/main/zoomShortcuts.ts`).
// Asked for each time, as a page that loads again may have been zoomed since the window opened.
if (process.argv.includes(KEPT_ZOOM_ARGUMENT)) webFrame.setZoomLevel(ipcRenderer.sendSync(KEPT_ZOOM_CHANNEL) as number)

/**
 * A call to main. A known error it failed with arrives as a value (`shared/ipcFailure.ts`) and is thrown here with its
 * code, message and details, which an error thrown across the IPC boundary would lose.
 */
const invoke = (channel: string, ...args: unknown[]): ReturnType<typeof ipcRenderer.invoke> =>
  ipcRenderer.invoke(channel, ...args).then(ipcResult)

const platformRequest: PlatformRequestApi['request'] = async <T>(method: PlatformRequestMethod, params?: unknown): Promise<T> => {
  if (GROUP_CONSENT_METHODS.has(method) && !navigator.userActivation?.isActive)
    throw { name: 'PlatformRequestError', code: 'not_confirmed', message: 'Confirm the change in Mousse.' }
  try {
    const response = await invoke('platform:request', { method, params }) as PlatformResponse<unknown>
    if (response?.ok) return response.value as T
    const error = response?.error
    if (error && typeof error.code === 'string') {
      // Plain data crosses contextBridge with code/details intact; Error
      // subclasses lose custom fields during Electron's structured clone.
      throw { name: 'PlatformRequestError', code: error.code, message: error.message, details: error.details, errorInfo: error.errorInfo }
    }
    throw { name: 'PlatformRequestError', code: 'platform_invalid_response', message: 'Platform bridge returned an invalid response' }
  } catch (error) {
    const shape = error as PlatformRequestErrorShape | null
    if (shape && typeof shape.code === 'string') {
      throw shape
    }
    throw error
  }
}

async function storageInvoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const response = await invoke(channel, ...args) as PlatformResponse<T>
  if (response?.ok) return response.value
  if (response?.error) throw { ...response.error, name: 'StorageRequestError' }
  throw { code: 'storage_invalid_response', message: 'Storage bridge returned an invalid response', errorInfo: { category: 'internal', retryable: false } }
}

/** The window's own counters for the profiler (`diagnostics.provideCounters`), read only when main asks. */
let windowCountersProvider: (() => { mountedTurns?: number; mountedRows?: number; caches?: Record<string, WindowCacheSize> }) | null = null

/**
 * A composer file's path on this computer: where it is, or, for a pasted file (it has none), a temporary copy the
 * app writes for the bot or thread it is attached in.
 */
async function attachmentPath(file: File, composer: 'bot' | 'thread'): Promise<string> {
  return webUtils.getPathForFile(file) || invoke('attachments:stage', composer, file.name, new Uint8Array(await file.arrayBuffer()))
}

/** What main reports about a mounted extension panel guest (`extensions:panel-runtime`). */
export interface ExtensionPanelRuntimeUiEvent {
  mountId: string
  extensionId: string
  panelId: string
  sessionKey: string
  /**
   * `released`: the guest is gone (evicted, closed, torn down, crashed, or `reconnected`: the daemon connection that
   * leased it ended); `conversation-input`: text offered to the composer.
   */
  type: 'released' | 'error' | 'conversation-input'
  reason?: 'evicted' | 'closed' | 'teardown' | 'crashed' | 'destroyed' | 'reconnected'
  message?: string
  text?: string
  ownerKind?: ExtensionPanelOwnerKind
  ownerId?: string
}

/** A mounted panel: the one address its `<webview>` may load, once. `busy` when every slot holds a panel on screen. */
export type ExtensionPanelAttachResult =
  | { mountId: string; src: string; leaseId: string; sessionKey: string; session: MousseExtensionSessionInfo; busy?: undefined }
  | { busy: true }

/** `window.mousse.extensions`: marketplace, installed extensions and side panels. */
export interface ExtensionsApi {
  list(): Promise<ExtensionListResponse>
  catalog(request?: ExtensionCatalogListRequest): Promise<ExtensionCatalogListResponse>
  media(request: ExtensionMediaRequest): Promise<ExtensionMediaResponse>
  syncCatalog(request?: { registryId?: string; due?: boolean }): Promise<unknown>
  inspectLocal(request: { path: string }): Promise<unknown>
  install(request: ExtensionInstallRequest): Promise<ExtensionMutationResponse>
  update(request: ExtensionUpdateRequest): Promise<ExtensionMutationResponse>
  setEnabled(request: ExtensionSetEnabledRequest): Promise<ExtensionMutationResponse>
  rollback(request: ExtensionRollbackRequest): Promise<ExtensionMutationResponse>
  uninstall(request: ExtensionUninstallRequest): Promise<ExtensionMutationResponse>
  addRegistry(request: ExtensionRegistryAddRequest): Promise<unknown>
  removeRegistry(request: ExtensionRegistryRemoveRequest): Promise<unknown>
  connections(request: { extensionId: string }): Promise<ExtensionConnectionsView>
  setConnection(request: ExtensionSetConnectionRequest): Promise<ExtensionConnectionsView>
  settings(request: { extensionId: string }): Promise<ExtensionSettingsView>
  updateSettings(request: ExtensionSettingsUpdateRequest): Promise<ExtensionSettingsView>
  setSecret(request: { extensionId: string; slot: string; value: string }): Promise<void>
  deleteSecret(request: { extensionId: string; slot: string }): Promise<void>
  /** An `accounts` setting: answers never carry a token, client secret or app password. */
  accounts: {
    list(request: { extensionId: string; key: string }): Promise<ExtensionAccountsView>
    checkStatus(request: { extensionId: string; key: string }): Promise<ExtensionAccountsView>
    /** Checks the key and returns Google's consent page address, for the window to open. */
    startGoogleSignIn(request: ExtensionGoogleSignInStartRequest): Promise<{ authUrl: string }>
    /** Waits for the browser sign-in to come back (up to five minutes). */
    finishGoogleSignIn(request: { extensionId: string; key: string; attemptId: string }): Promise<{ email: string; view: ExtensionAccountsView }>
    /** Has the extension try the account, and saves it only when it works. */
    connectAppPassword(request: ExtensionAppPasswordRequest): Promise<ExtensionAccountsView>
    /** Ends a sign-in or check that is running; nothing of it is saved. */
    cancelConnect(request: { extensionId: string; attemptId: string }): Promise<{ cancelled: boolean }>
    setDefault(request: { extensionId: string; key: string; email: string }): Promise<ExtensionAccountsView>
    remove(request: { extensionId: string; key: string; email: string }): Promise<ExtensionAccountsView>
  }
  /** A `secretPool` setting: ordered named API keys (answers never carry raw secrets). */
  keyPool: {
    list(request: { extensionId: string; key: string }): Promise<ExtensionKeyPoolView>
    add(request: { extensionId: string; key: string; label: string; secret: string }): Promise<ExtensionKeyPoolView>
    replace(request: { extensionId: string; key: string; keyId: string; secret: string; label?: string }): Promise<ExtensionKeyPoolView>
    update(request: { extensionId: string; key: string; keyId: string; label?: string; disabled?: boolean }): Promise<ExtensionKeyPoolView>
    reorder(request: { extensionId: string; key: string; orderedIds: string[] }): Promise<ExtensionKeyPoolView>
    remove(request: { extensionId: string; key: string; keyId: string }): Promise<ExtensionKeyPoolView>
    checkAgain(request: { extensionId: string; key: string; keyId: string }): Promise<ExtensionKeyPoolView>
  }
  /** Search provider selection, route status, and consented legacy key migration. */
  search: {
    status(): Promise<SearchSettingsView>
    select(request: SearchProviderSelection): Promise<SearchSettingsView>
    migrateLegacyKey(request: { service: 'exa' | 'parallel'; extensionId: string; label?: string }): Promise<SearchSettingsView>
  }
  /** One of the calls above for another computer (`node`) that this one has Full control of, and `extensions.changes`. */
  remote<T>(node: string, method: string, params: object): Promise<T>
  /** Native picker for sideloading: a `.mousse-ext` file, or an unpacked folder (developer mode). Null when cancelled. */
  pickLocalPackage(request?: { folder?: boolean }): Promise<string | null>
  panel: {
    listSessions(request?: ExtensionPanelListRequest): Promise<ExtensionPanelListResponse>
    open(request: ExtensionPanelOpenRequest): Promise<ExtensionPanelOpenResponse>
    close(request: ExtensionPanelCloseRequest): Promise<ExtensionPanelCloseResponse>
    /** Leases and mounts a guest; `appearance` is the applet appearance the page already builds. */
    attach(request: { extensionId: string; panelId: string; ownerKind: ExtensionPanelOwnerKind; ownerId: string; visible?: boolean; appearance: unknown }): Promise<ExtensionPanelAttachResult>
    detach(request: { mountId: string }): Promise<void>
    visible(request: { mountId: string; visible: boolean }): Promise<void>
    /** New look for one guest, or all of this window's guests without `mountId`. */
    appearance(request: { mountId?: string; appearance: unknown }): Promise<void>
  }
  onChanged(callback: (event: ExtensionsChangedEventData) => void): () => void
  onPanelCommand(callback: (command: ExtensionPanelCommand) => void): () => void
  onPanelEvent(callback: (event: ExtensionPanelEvent) => void): () => void
  onPanelRuntime(callback: (event: ExtensionPanelRuntimeUiEvent) => void): () => void
}

/** A listener on one main → renderer channel; returns its unsubscribe. */
function listen<T>(channel: string, callback: (value: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, value: T) => callback(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

/** The warm start is read once per page load (`app.warmStartView`). */
let warmStartTaken = false

// Open in Mousse can create this page. Hold the latest request until the
// main renderer has bound its profile and installed its listener.
let pendingOpenThread: string | undefined
const openThreadListeners = new Set<(threadId: string) => void>()
ipcRenderer.on('app:openThread', (_event, threadId: string) => {
  if (openThreadListeners.size === 0) pendingOpenThread = threadId
  else for (const listener of openThreadListeners) listener(threadId)
})

const api = {
  platform: process.platform,
  lanFirewall: {
    status: (): Promise<import('../shared/netEngine/lanFirewall').LanFirewallStatus> => invoke('lanFirewall:status'),
    openSettings: (): Promise<boolean> => invoke('lanFirewall:openSettings')
  },
  lanAccess: {
    openLocalNetworkSettings: (): Promise<boolean> => invoke('lanAccess:openLocalNetworkSettings'),
    restartService: (): Promise<{ ok: boolean }> => invoke('lanAccess:restartService')
  },
  startupAppearance: readStartupAppearanceArgument(process.argv),
  /** This computer's home folder, for showing paths as `~/…`. */
  homeFolder: readHomeFolderArgument(process.argv),
  fonts: {
    /** A Google Fonts family's cached files; downloads them first only when `download` is true. */
    loadGoogle: (family: string, role: FontRole, download: boolean): Promise<LoadedGoogleFont | null> =>
      invoke('fonts:loadGoogle', family, role, download)
  },
  /** Bounded profile-aware bridge for new platform feature clients. */
  platformRequest: {
    request: platformRequest
  },
  /** Groups: requests go through `platformRequest`; this is told what changed. */
  chats: {
    onGroupsChanged: (cb: (change: { profileId: string; reason: 'send' | 'list' | 'disconnect' }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: Parameters<typeof cb>[0]) => cb(change)
      ipcRenderer.on('groups:changed', handler)
      return () => ipcRenderer.removeListener('groups:changed', handler)
    },
    /** An edit or a removal of a message goes on, or got its answer: they are read again (`groups.changes.list`). */
    onGroupChanges: (cb: (what: { profileId: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, what: Parameters<typeof cb>[0]) => cb(what)
      ipcRenderer.on('groups:changes', handler)
      return () => ipcRenderer.removeListener('groups:changes', handler)
    },
    /** Kept Group messages were deleted: this window drops them too. */
    onGroupsForgotten: (cb: (what: import('../shared/groups').GroupForgotten & { profileId: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, what: Parameters<typeof cb>[0]) => cb(what)
      ipcRenderer.on('groups:forgotten', handler)
      return () => ipcRenderer.removeListener('groups:forgotten', handler)
    },
    /**
     * The bots this computer runs in Group `groupId` changed: read them again (`groups.responders.list`). With `node`,
     * something of the Groups or their bots changed on that other computer (`groups.responders.find`).
     */
    onGroupBotsChanged: (cb: (change: { groupId?: string; node?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: Parameters<typeof cb>[0]) => cb(change)
      ipcRenderer.on('groups:bots', handler)
      return () => ipcRenderer.removeListener('groups:bots', handler)
    },
    /** A Group setup that this bot proposed, or how far it came, changed: read it again (`groups.setup.list`). */
    onGroupSetupChanged: (cb: (change: { mousseBotId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: Parameters<typeof cb>[0]) => cb(change)
      ipcRenderer.on('groups:setup', handler)
      return () => ipcRenderer.removeListener('groups:setup', handler)
    },
    /** A change to a Group this window watches (`groups.watch`), sent on this window's own connection. */
    onGroupWatch: (cb: (event: import('../shared/groups').GroupWatchEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: Parameters<typeof cb>[0]) => cb(event)
      ipcRenderer.on('groups:watch', handler)
      return () => ipcRenderer.removeListener('groups:watch', handler)
    },
    /** Same-account computers, cached remote bot lists, or pending remote adds changed. */
    onGroupComputersChanged: (cb: (change: { profileId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: Parameters<typeof cb>[0]) => cb(change)
      ipcRenderer.on('groups:computersChanged', handler)
      return () => ipcRenderer.removeListener('groups:computersChanged', handler)
    }
  },
  chatReferences: {
    resolve: (reference: ChatReference): Promise<ChatReference | null> =>
      platformRequest<ChatReference | null>('chatReferences.resolve', { reference })
  } satisfies ChatReferencesApi,
  applets: {
    get: input => invoke('applets:get', input),
    mount: input => invoke('applets:mount', input),
    sight: input => invoke('applets:sight', input),
    appearance: input => invoke('applets:appearance', input),
    unmount: input => invoke('applets:unmount', input),
    export: input => invoke('applets:export', input),
    onEvent: callback => {
      const handler = (_event: Electron.IpcRendererEvent, value: AppletUiEvent) => callback(value)
      ipcRenderer.on('applets:event', handler)
      return () => ipcRenderer.removeListener('applets:event', handler)
    }
  } satisfies AppletApi,
  extensions: {
    list: () => invoke('extensions:list'),
    catalog: request => invoke('extensions:catalog', request),
    media: request => invoke('extensions:media', request),
    syncCatalog: request => invoke('extensions:sync-catalog', request),
    inspectLocal: request => invoke('extensions:inspect-local', request),
    install: request => invoke('extensions:install', request),
    update: request => invoke('extensions:update', request),
    setEnabled: request => invoke('extensions:set-enabled', request),
    rollback: request => invoke('extensions:rollback', request),
    uninstall: request => invoke('extensions:uninstall', request),
    addRegistry: request => invoke('extensions:add-registry', request),
    removeRegistry: request => invoke('extensions:remove-registry', request),
    connections: request => invoke('extensions:connections', request),
    setConnection: request => invoke('extensions:set-connection', request),
    settings: request => invoke('extensions:settings', request),
    updateSettings: request => invoke('extensions:update-settings', request),
    setSecret: request => invoke('extensions:set-secret', request),
    deleteSecret: request => invoke('extensions:delete-secret', request),
    accounts: {
      list: request => invoke('extensions:accounts-list', request),
      checkStatus: request => invoke('extensions:accounts-check-status', request),
      startGoogleSignIn: request => invoke('extensions:accounts-start-google-sign-in', request),
      finishGoogleSignIn: request => invoke('extensions:accounts-finish-google-sign-in', request),
      connectAppPassword: request => invoke('extensions:accounts-connect-app-password', request),
      cancelConnect: request => invoke('extensions:accounts-cancel-connect', request),
      setDefault: request => invoke('extensions:accounts-set-default', request),
      remove: request => invoke('extensions:accounts-remove', request)
    },
    keyPool: {
      list: request => invoke('extensions:key-pool-list', request),
      add: request => invoke('extensions:key-pool-add', request),
      replace: request => invoke('extensions:key-pool-replace', request),
      update: request => invoke('extensions:key-pool-update', request),
      reorder: request => invoke('extensions:key-pool-reorder', request),
      remove: request => invoke('extensions:key-pool-remove', request),
      checkAgain: request => invoke('extensions:key-pool-check-again', request)
    },
    search: {
      status: () => invoke('extensions:search-status'),
      select: request => invoke('extensions:search-select', request),
      migrateLegacyKey: request => invoke('extensions:search-migrate-legacy-key', request)
    },
    remote: (node, method, params) => invoke('extensions:remote', { node, method, params }),
    pickLocalPackage: request => invoke('extensions:pick-local-package', request),
    panel: {
      listSessions: request => invoke('extensions:panel-list-sessions', request),
      open: request => invoke('extensions:panel-open', request),
      close: request => invoke('extensions:panel-close', request),
      attach: request => invoke('extensions:panel-attach', request),
      detach: request => invoke('extensions:panel-detach', request),
      visible: request => invoke('extensions:panel-visible', request),
      appearance: request => invoke('extensions:panel-appearance', request)
    },
    onChanged: callback => listen('extensions:changed', callback),
    onPanelCommand: callback => listen('extensions:panel-command', callback),
    onPanelEvent: callback => listen('extensions:panel-event', callback),
    onPanelRuntime: callback => listen('extensions:panel-runtime', callback)
    // `satisfies` alone would hand the page every answer as `any`.
  } satisfies ExtensionsApi as ExtensionsApi,
  orchestrator: {
    /** Compatibility: send to the active thread (stacks on the queue when busy). */
    send: (request: OrchestratorSendInput): Promise<OrchestratorResponse> =>
      invoke('orchestrator:send', request),
    /** Thread-id-aware send for concurrent multi-thread clients. */
    sendToThread: (
      threadId: string,
      request: OrchestratorSendInput
    ): Promise<OrchestratorResponse> =>
      invoke('orchestrator:sendToThread', threadId, request),
    getMessages: (threadId?: string): Promise<ChatMessage[]> =>
      invoke('orchestrator:getMessages', threadId),
    getContextUsage: (request?: OrchestratorContextUsageInput): Promise<ContextUsageSnapshot> =>
      invoke('orchestrator:getContextUsage', request),
    onResponse: (cb: (resp: OrchestratorResponse) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, resp: OrchestratorResponse) => cb(resp)
      ipcRenderer.on('orchestrator:response', handler)
      return () => ipcRenderer.removeListener('orchestrator:response', handler)
    },
    onThreadMessages: (
      cb: (payload: ThreadMessagesSnapshot) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        payload: ThreadMessagesSnapshot
      ) => cb(payload)
      ipcRenderer.on('orchestrator:thread-messages', handler)
      return () => ipcRenderer.removeListener('orchestrator:thread-messages', handler)
    },
    onThreadMessage: (
      cb: (payload: { threadId: string; message: ChatMessage }) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        payload: { threadId: string; message: ChatMessage }
      ) => cb(payload)
      ipcRenderer.on('orchestrator:thread-message', handler)
      return () => ipcRenderer.removeListener('orchestrator:thread-message', handler)
    },
    onThreadMessageUpdated: (
      cb: (payload: { threadId: string; message: ChatMessage }) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        payload: { threadId: string; message: ChatMessage }
      ) => cb(payload)
      ipcRenderer.on('orchestrator:thread-message-updated', handler)
      return () => ipcRenderer.removeListener('orchestrator:thread-message-updated', handler)
    },
    onQuestionsPending: (cb: (payload: PendingUserQuestions) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: PendingUserQuestions) => cb(payload)
      ipcRenderer.on('orchestrator:questionsPending', handler)
      return () => ipcRenderer.removeListener('orchestrator:questionsPending', handler)
    },
    /**
     * A question was asked or settled on any thread of the profile, shown or not (only its id travels), or the window
     * caught up after missed updates (no id): read `pendingQuestions` again. `onQuestionsPending` carries the question,
     * for the thread a window shows only.
     */
    onOpenQuestionsChanged: (cb: (payload: { threadId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { threadId?: string }) => cb(payload)
      ipcRenderer.on('orchestrator:openQuestionsChanged', handler)
      return () => ipcRenderer.removeListener('orchestrator:openQuestionsChanged', handler)
    },
    /** The open secret cards of a thread, or of a bot of another computer (`botId`), changed (#595): read them again. Carries no value. */
    onSecretRequestsChanged: (cb: (payload: { threadId?: string; botId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { threadId?: string; botId?: string }) => cb(payload)
      ipcRenderer.on('secrets:requestsChanged', handler)
      return () => ipcRenderer.removeListener('secrets:requestsChanged', handler)
    },
    /** A thread's secrets shared with `/secform` changed; read them with `secrets.shares.list`. Carries no value. */
    onSecretSharesChanged: (cb: (payload: { threadId: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { threadId: string }) => cb(payload)
      ipcRenderer.on('secrets:sharesChanged', handler)
      return () => ipcRenderer.removeListener('secrets:sharesChanged', handler)
    },
    /** A thread's computer use setup card changed; read it with `computerUse.setupRequest.get`. */
    onComputerUseSetupRequestChanged: (cb: (payload: { threadId: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { threadId: string }) => cb(payload)
      ipcRenderer.on('computerUse:setupRequestChanged', handler)
      return () => ipcRenderer.removeListener('computerUse:setupRequestChanged', handler)
    },
    /** A secret was added, used, removed or expired (Settings → Secrets). */
    onSecretsChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('secrets:changed', handler)
      return () => ipcRenderer.removeListener('secrets:changed', handler)
    },
    onQuestionsCleared: (
      cb: (payload: { requestId: string; threadId?: string }) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        payload: { requestId: string; threadId?: string }
      ) => cb(payload)
      ipcRenderer.on('orchestrator:questionsCleared', handler)
      return () => ipcRenderer.removeListener('orchestrator:questionsCleared', handler)
    },
    /** `threadId` names the thread that asked; a thread on another computer needs it. */
    answerQuestions: (requestId: string, answers: UserQuestionAnswers, threadId?: string): Promise<boolean> =>
      invoke('orchestrator:answerQuestions', requestId, answers, threadId),
    /**
     * `answerQuestions` with its outcome: who answered a saved approval request first, or why it was closed.
     * `attachments`: images sent with the answers, by the id of the question each answers.
     */
    answerQuestionsDetailed: (requestId: string, answers: UserQuestionAnswers, threadId?: string, attachments?: UserQuestionAttachments): Promise<QuestionAnswerOutcome> =>
      invoke('orchestrator:answerQuestionsDetailed', requestId, answers, threadId, attachments),
    dismissQuestions: (requestId: string, threadId?: string): Promise<boolean> =>
      invoke('orchestrator:dismissQuestions', requestId, threadId),
    /** The thread's saved approval requests, oldest first, with the answers they got. */
    approvalRequests: (threadId: string): Promise<ThreadApprovalRequest[]> =>
      invoke('orchestrator:approvalRequests', threadId),
    /**
     * Every thread's waiting questions and approval requests on this computer, or, given a thread, that thread's own:
     * a thread of another computer is read there.
     */
    pendingQuestions: (threadId?: string): Promise<PendingUserQuestions[]> =>
      invoke('orchestrator:pendingQuestions', threadId),
    abort: (threadId?: string): Promise<boolean> =>
      invoke('orchestrator:abort', threadId),
    /** `true`: the running turn takes it. `'queued'`: queued at the end. `'uncertain'`: reply lost. `{ refused: true }`: refused before running. */
    steer: (text: string, threadId?: string): Promise<OrchestratorSteerResult> =>
      invoke('orchestrator:steer', text, threadId),
    isTurnActive: (threadId?: string): Promise<boolean> =>
      invoke('orchestrator:isTurnActive', threadId),
    onTurnState: (cb: (state: TurnState) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, data: TurnState) => cb(data)
      ipcRenderer.on('orchestrator:turn-state', handler)
      return () => ipcRenderer.removeListener('orchestrator:turn-state', handler)
    },
    onTurnSnapshot: (cb: (snapshot: TurnStateSnapshot) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, data: TurnStateSnapshot) => cb(data)
      ipcRenderer.on('turns:state', handler)
      return () => ipcRenderer.removeListener('turns:state', handler)
    },
    getTurnSnapshot: (): Promise<TurnStateSnapshot> => invoke('turn:getSnapshot'),
    retryConnection: (threadId?: string): Promise<boolean> =>
      invoke('orchestrator:retryConnection', threadId),
    /** Retry on a thread whose worktree could not be set up: sends the message it kept again, once. */
    retrySetup: (threadId: string): Promise<{ ok: boolean; queued: boolean }> =>
      invoke('orchestrator:retrySetup', threadId),
    /** Trust this folder: adds the folder Git refused (another account owns it) to the person's global `safe.directory`. */
    trustSetupFolder: (threadId: string, at?: string): Promise<{ path: string; added: boolean }> =>
      invoke('orchestrator:trustSetupFolder', threadId, at),
    onConnectionFailed: (cb: (data?: { threadId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, data?: { threadId?: string }) => cb(data)
      ipcRenderer.on('orchestrator:connection-failed', handler)
      return () => ipcRenderer.removeListener('orchestrator:connection-failed', handler)
    }
  },
  turn: {
    onTurnState: (cb: (state: TurnState) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, data: TurnState) => cb(data)
      ipcRenderer.on('orchestrator:turn-state', handler)
      return () => ipcRenderer.removeListener('orchestrator:turn-state', handler)
    },
    onTurnSnapshot: (cb: (snapshot: TurnStateSnapshot) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, data: TurnStateSnapshot) => cb(data)
      ipcRenderer.on('turns:state', handler)
      return () => ipcRenderer.removeListener('turns:state', handler)
    },
    getSnapshot: (): Promise<TurnStateSnapshot> => invoke('turn:getSnapshot')
  },
  queue: {
    list: (threadId: string): Promise<QueuedMessage[]> =>
      invoke('queue:list', threadId),
    enqueue: (threadId: string, request: OrchestratorSendInput): Promise<QueuedMessage> =>
      invoke('queue:enqueue', threadId, request),
    remove: (threadId: string, itemId: string): Promise<QueuedMessage | null> =>
      invoke('queue:remove', threadId, itemId),
    /**
     * Replaces a queued message's text in place. With `expectedContent` (the content the edit started from) it saves
     * only if the message still has it, and otherwise answers the message as it is now, `changed`.
     */
    edit: (threadId: string, itemId: string, content: string, expectedContent?: string): Promise<QueueEditResult> =>
      invoke('queue:edit', threadId, itemId, content, expectedContent),
    reorder: (threadId: string, orderedIds: string[]): Promise<QueuedMessage[]> =>
      invoke('queue:reorder', threadId, orderedIds),
    /** `notice: 'compaction_finished'`: the compaction it would skip had finished; the message goes first with the compacted context. */
    promoteToSteer: (threadId: string, itemId: string): Promise<{ ok: boolean; notice?: 'compaction_finished' }> =>
      invoke('queue:promoteToSteer', threadId, itemId),
    /**
     * Send now on the live turn's waiting steers (`TurnState.steerWait`), for the wait `waitRev` it was shown
     * for. `ok` false: the wait changed (`stale`), cannot be interrupted, or the run is no longer live.
     */
    interrupt: (request: { threadId: string; runId: string; waitRev: number }): Promise<{ ok: boolean; reason?: string }> =>
      invoke('queue:interrupt', request),
    /** A person's answer to a queued message that may have been delivered: send it again, or dismiss it. */
    resolveUncertain: (threadId: string, itemId: string, action: 'resend' | 'dismiss', clientRequestId: string): Promise<{ outcome: 'resent' | 'dismissed' }> =>
      invoke('queue:resolveUncertain', threadId, itemId, action, clientRequestId),
    onUpdated: (
      cb: (payload: { threadId: string; items: QueuedMessage[] }) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        payload: { threadId: string; items: QueuedMessage[] }
      ) => cb(payload)
      ipcRenderer.on('queue:updated', handler)
      return () => ipcRenderer.removeListener('queue:updated', handler)
    }
  },
  quickActions: {
    onUpdated: (cb: (update: unknown) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, update: unknown) => cb(update)
      ipcRenderer.on('quickActions:updated', handler)
      return () => ipcRenderer.removeListener('quickActions:updated', handler)
    }
  },
  agentWorkflows: {
    /** One agent's log of a runtime workflow run on this computer (`dir`, the run's folder); null for a folder or id that is not one. */
    agentLog: (dir: string, agentId: string): Promise<AgentWorkflowAgentLog | null> => invoke('agentWorkflows:agentLog', dir, agentId)
  },
  nativeSubagents: {
    /**
     * A background native subagent's transcript on this computer, read through the task output file its launch named;
     * its rows nest under `rootId`, the call that started it. Null for a path or id that is not one.
     */
    log: (outputFile: string, agentId: string, rootId: string): Promise<AgentWorkflowAgentLog | null> => invoke('nativeSubagents:log', outputFile, agentId, rootId)
  },
  subagents: {
    list: (threadId: string): Promise<SubagentSummary[]> => invoke('subagents:list', threadId),
    stopAll: (threadId: string): Promise<boolean> => invoke('subagents:stopAll', threadId),
    /** Start a forked subagent of a thread, such as a review by another model (issue #3456); a refusal is `started: false`. */
    fork: (request: SubagentForkRequest): Promise<SubagentForkResult> => invoke('subagents:fork', request),
    /** Hand a subagent's takeaway to its parent's next message (replaces one not delivered yet). */
    attachTakeaway: (request: SubagentTakeawayRequest): Promise<SubagentTakeawayResult> => invoke('subagents:attachTakeaway', request),
    cancelTakeaway: (request: SubagentTakeawayCancelRequest): Promise<SubagentTakeawayCancelResult> => invoke('subagents:cancelTakeaway', request),
    onUpdated: (cb: (payload: SubagentsUpdatedEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: SubagentsUpdatedEvent) => cb(payload)
      ipcRenderer.on('subagents:updated', handler)
      return () => ipcRenderer.removeListener('subagents:updated', handler)
    }
  },
  agents: {
    /** Omit threadId to list agents for the active thread. */
    list: (threadId?: string): Promise<Agent[]> => invoke('agents:list', threadId),
    stop: (agentId: string, threadId?: string): Promise<string[]> => invoke('agents:stop', agentId, threadId),
    onUpdated: (cb: (agents: Agent[]) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, agents: Agent[]) => cb(agents)
      ipcRenderer.on('agents:updated', handler)
      return () => ipcRenderer.removeListener('agents:updated', handler)
    },
    onSpawned: (cb: (agent: Agent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, agent: Agent) => cb(agent)
      ipcRenderer.on('agent:spawned', handler)
      return () => ipcRenderer.removeListener('agent:spawned', handler)
    }
  },
  tasks: {
    list: (): Promise<Task[]> => invoke('tasks:list'),
    create: (input: {
      description: string
      agentId?: string
      status?: TaskStatus
    }): Promise<Task> => invoke('tasks:create', input),
    update: (input: {
      id: string
      description?: string
      status?: TaskStatus
      progress?: number
      message?: string
      summary?: string
      agentId?: string | null
    }): Promise<Task> => invoke('tasks:update', input),
    onUpdated: (cb: (tasks: Task[]) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, tasks: Task[]) => cb(tasks)
      ipcRenderer.on('tasks:updated', handler)
      return () => ipcRenderer.removeListener('tasks:updated', handler)
    }
  },
  pty: {
    /** `threadId` names the terminal's thread; a terminal on another computer needs it. */
    write: (ptyId: string, data: string, threadId?: string): Promise<void> =>
      invoke('pty:write', ptyId, data, threadId),
    /** `use`: the person uses the terminal here, so it has this size and not that of another device's screen. */
    resize: (ptyId: string, cols: number, rows: number, use: boolean, threadId?: string): Promise<void> =>
      invoke('pty:resize', ptyId, cols, rows, use, threadId),
    /**
     * The terminals of `threadId` (absent: the thread the window shows). `heldBy` is set on a terminal another of the
     * user's computers opened on this thread.
     */
    list: (threadId?: string): Promise<
      Array<{ ptyId: string; agentId: string; heldBy?: { node: string; name: string; openedAt: number } }>
    > => invoke('pty:list', threadId),
    /** `threadId` names the terminal's thread; a thread on another computer needs it. */
    isAlive: (ptyId: string, threadId?: string): Promise<boolean> => invoke('pty:isAlive', ptyId, threadId),
    /** Stops reading a terminal of another computer whose tab closed here; it keeps running there. */
    detach: (ptyId: string, threadId?: string): Promise<void> => invoke('pty:detach', ptyId, threadId),
    /** What it printed after chunk `afterSequence` (0: all that is held), for a view that shows it again. */
    outputSince: (ptyId: string, afterSequence: number, threadId?: string): Promise<PtyOutput> =>
      invoke('pty:outputSince', ptyId, afterSequence, threadId),
    create: (request: PtyCreateRequest): Promise<PtyCreateResult> =>
      invoke('pty:create', request),
    kill: (ptyId: string, threadId?: string): Promise<void> =>
      invoke('pty:kill', ptyId, threadId),
    /**
     * `sequence` numbers a terminal's chunks from 1. With `replay`, `data` is the recent output up to there, to show in
     * place of what is on screen: another computer no longer holds all that was missed. With `pieces`, `data` is several
     * chunks, the last of them number `sequence`, and `pieces` the length of each.
     */
    onData: (cb: (payload: { ptyId: string; data: string; sequence: number; pieces?: number[]; replay?: boolean }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: Parameters<typeof cb>[0]) => cb(payload)
      ipcRenderer.on('pty:data', handler)
      return () => ipcRenderer.removeListener('pty:data', handler)
    },
    onExit: (cb: (payload: { ptyId: string; agentId: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { ptyId: string; agentId: string }) =>
        cb(payload)
      ipcRenderer.on('pty:exit', handler)
      return () => ipcRenderer.removeListener('pty:exit', handler)
    },
    /**
     * Another screen of a terminal is used from now on, or it has another size. `here`: this computer's windows; absent
     * when none is. Without `size` nothing is said of it.
     */
    onUsed: (cb: (payload: { ptyId: string } & Pick<PtyOutput, 'here' | 'size'>) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: Parameters<typeof cb>[0]) => cb(payload)
      ipcRenderer.on('pty:used', handler)
      return () => ipcRenderer.removeListener('pty:used', handler)
    },
    /**
     * A bot's terminals: a shell in the bot's files folder, on this computer or on another of the owner's computers
     * (`ref.node`). The computer it runs on picks the folder and answers with it. Output and the end come as any
     * terminal's (`onData`, `onExit`).
     */
    bot: {
      create: (ref: BotTerminalRef, agentId: string, size: { cols: number; rows: number }): Promise<BotTerminalCreated> =>
        invoke('pty:bot:create', ref, agentId, size),
      outputSince: (ref: BotTerminalRef, ptyId: string, afterSequence: number): Promise<PtyOutput> =>
        invoke('pty:bot:outputSince', ref, ptyId, afterSequence),
      write: (ref: BotTerminalRef, ptyId: string, data: string): Promise<void> => invoke('pty:bot:write', ref, ptyId, data),
      resize: (ref: BotTerminalRef, ptyId: string, cols: number, rows: number, use: boolean): Promise<void> =>
        invoke('pty:bot:resize', ref, ptyId, cols, rows, use),
      kill: (ref: BotTerminalRef, ptyId: string): Promise<void> => invoke('pty:bot:kill', ref, ptyId)
    }
  },
  fs: {
    /** `root`: an absolute folder the Files panel browses instead of the thread's (this computer's window only). */
    listDir: (dirPath?: string, projectId?: string, threadId?: string | null, root?: string): Promise<FileEntry[]> =>
      invoke('fs:listDir', dirPath, projectId, threadId, root),
    /**
     * `folder`: the one an open file was read in; the read is refused once the thread works in another. `revision`:
     * what was read of it before; the text is left out (`unchanged`) while the file still holds that.
     */
    readFile: (filePath: string, projectId?: string, threadId?: string | null, root?: string, folder?: string, revision?: string): Promise<FileText> =>
      invoke('fs:readFile', filePath, projectId, threadId, root, folder, revision),
    readAsset: (filePath: string, projectId?: string, threadId?: string | null, root?: string, details?: boolean): Promise<FileAsset> =>
      invoke('fs:readAsset', filePath, projectId, threadId, root, details),
    /** A preview's size and write time (`mtimeMs` absent from an older daemon), without reading it. */
    assetStamp: (filePath: string, projectId?: string, threadId?: string | null, root?: string): Promise<{ size: number; mtimeMs?: number }> =>
      invoke('fs:assetStamp', filePath, projectId, threadId, root),
    /** Opens a byte-range streaming URL (`mousse-media://`) for a video file without buffering it in memory. */
    openMediaUrl: (filePath: string, projectId?: string, threadId?: string | null, root?: string, details?: boolean, thumbnail?: boolean): Promise<FileMediaSource> =>
      invoke('fs:openMediaUrl', filePath, projectId, threadId, root, details, thumbnail),
    /** Releases a streaming URL returned by `openMediaUrl` when the preview closes or reloads. */
    releaseMediaUrl: (url: string): Promise<void> =>
      invoke('fs:releaseMediaUrl', url),
    /** Saves an opened file; `opened` is what the read (or the save before) answered. */
    saveFile: (filePath: string, content: string, opened: { folder: string; revision: string }, threadId?: string | null, root?: string): Promise<{ revision: string }> =>
      invoke('fs:saveFile', filePath, content, opened, threadId, root),
    /**
     * `readFile` and `saveFile` for a path that came with something else (a pull request): refused when it leads out of
     * the thread's folder, through a link too, or to a file Git or Mousse takes its settings from.
     */
    readContained: (filePath: string, threadId: string): Promise<FileText> =>
      invoke('fs:readFile', filePath, undefined, threadId, undefined, undefined, undefined, true),
    saveContained: (filePath: string, content: string, opened: { folder: string; revision: string }, threadId: string): Promise<{ revision: string }> =>
      invoke('fs:saveFile', filePath, content, opened, threadId, undefined, true),
    /** This computer's drives (or root and volumes) and home folder, for the Files panel's path menu. */
    listDrives: (): Promise<{ home: string; drives: Array<{ path: string; label: string; volume?: string }> }> => invoke('fs:listDrives'),
    search: (
      query: string,
      options?: { limit?: number; kinds?: Array<'file' | 'directory'> },
      projectId?: string,
      threadId?: string | null
    ): Promise<FileSearchResponse> => invoke('fs:search', query, options, projectId, threadId),
    /**
     * The folders this window shows, all of them each time: their changes arrive in `onChanged`. Settles once they are
     * watched. `again`: something may have been missed, so the ones already watched are looked at anew too.
     */
    follow: (folders: FollowedFolder[], again?: boolean): Promise<void> => invoke('fs:follow', folders, again),
    onChanged: (cb: (event: FilesChangedEvent) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: FilesChangedEvent): void => cb(payload)
      ipcRenderer.on('fs:changed', handler)
      return () => ipcRenderer.removeListener('fs:changed', handler)
    },
    grep: (
      query: string,
      options?: { regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; limit?: number; timeoutMs?: number },
      projectId?: string,
      threadId?: string | null
    ): Promise<FileGrepResponse> => invoke('fs:grep', query, options, projectId, threadId)
  },
  github: {
    status: (): Promise<GitHubAvailability> => invoke('github:status'),
    createRepository: (input: GitHubCreateRepositoryInput): Promise<GitHubCreateRepositoryResult> =>
      invoke('github:createRepository', input),
    chooseCloneDestination: (): Promise<string | null> =>
      invoke('github:chooseCloneDestination')
  } satisfies GitHubApi,
  git: {
    // Reads name their folder by scope, like the mutations: the thread when it is the thread's own worktree, else the project.
    status: (scope: GitScope): Promise<GitStatusSnapshot> =>
      invoke('git:status', scope),
    /** The branches thread cards name, from Git's files: no Git process. */
    heads: (request: GitHeadsRequest): Promise<GitHeadsResult> =>
      invoke('git:heads', request),
    log: (limit: number | undefined, scope: GitScope): Promise<GitCommit[]> =>
      invoke('git:log', limit, scope),
    branches: (scope: GitScope): Promise<GitBranchInfo> =>
      invoke('git:branches', scope),
    diffStats: (scope: GitScope): Promise<GitDiffStats> =>
      invoke('git:diffStats', scope),
    // Mutations run in the daemon and reject with `{ code, message, details }` (storage handlers).
    checkout: (scope: GitScope, branch: string, options?: GitCheckoutOptions): Promise<GitMutationResult<GitCheckoutResult>> =>
      storageInvoke('git:checkout', scope, branch, options),
    commit: (scope: GitScope, message: string, options?: GitCommitOptions): Promise<GitMutationResult> =>
      storageInvoke('git:commit', scope, message, options),
    suggestCommitMessage: (scope: GitScope, options?: { expectedBranch?: string; selection?: GitCommitSelection }): Promise<GitCommitSuggestion> =>
      storageInvoke('git:suggestCommitMessage', scope, options),
    /** HEAD → working tree as hunks, and what of it the next commit takes. */
    changes: (scope: GitScope, options?: { paths?: string[] }): Promise<GitChangesResult> =>
      storageInvoke('git:changes', scope, options),
    /** Includes or leaves out a file, some of its hunks or lines, or everything. */
    include: (scope: GitScope, input: GitIncludeRequest | { all: true; include: boolean }): Promise<GitIncludeResult | { selection: GitSelectionState }> =>
      storageInvoke('git:include', scope, input),
    /** Undoes the last local commit of a project folder; its changes stay in the files and the index. */
    undoLastCommit: (scope: GitScope, expectedHead: string): Promise<GitMutationResult> =>
      storageInvoke('git:undoLastCommit', scope, expectedHead),
    /** Makes hunks, lines or a whole file match HEAD again, keeping a copy first; `revertId` puts it back. */
    revert: (scope: GitScope, input: GitRevertRequest): Promise<GitRevertResult> =>
      storageInvoke('git:revert', scope, input),
    /** Puts a revert back while its files are still as it left them. */
    restoreReverted: (scope: GitScope, revertId: string): Promise<GitRestoreRevertedResult> =>
      storageInvoke('git:restoreReverted', scope, revertId),
    /** The reverts of the folder whose copies are still kept, newest first. */
    revertedList: (scope: GitScope): Promise<GitRevertedItem[]> =>
      storageInvoke('git:revertedList', scope),
    push: (scope: GitScope, options?: GitPushOptions): Promise<GitMutationResult> =>
      storageInvoke('git:push', scope, options),
    init: (scope: GitScope): Promise<GitMutationResult> =>
      storageInvoke('git:init', scope),
    stage: (scope: GitScope, input: { paths: string[] } | { all: true }): Promise<GitMutationResult> =>
      storageInvoke('git:stage', scope, input),
    unstage: (scope: GitScope, input: { paths: string[] } | { all: true }): Promise<GitMutationResult> =>
      storageInvoke('git:unstage', scope, input),
    discard: (scope: GitScope, paths: string[]): Promise<GitMutationResult<{ kept?: GitKeptCopy }>> =>
      storageInvoke('git:discard', scope, paths),
    fetch: (scope: GitScope, options?: GitFetchOptions): Promise<GitMutationResult<GitFetchResult>> =>
      storageInvoke('git:fetch', scope, options),
    pull: (scope: GitScope, options?: GitPullOptions): Promise<GitMutationResult<GitPullResult>> =>
      storageInvoke('git:pull', scope, options),
    /** Live output of the Git actions this window started. */
    onOperation: (cb: (event: GitOperationEvent) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: GitOperationEvent): void => cb(payload)
      ipcRenderer.on('git:operation', handler)
      return () => ipcRenderer.removeListener('git:operation', handler)
    },
    /**
     * Stops a push, pull, fetch or commit this window started, with everything Git started for it.
     * A thread's or project's folder on another computer needs its `threadId` or `projectId`; at most one is set.
     */
    cancelOperation: (operationId: string, threadId?: string, projectId?: string): Promise<{ cancelled: boolean }> =>
      storageInvoke('git:cancelOperation', operationId, threadId, projectId),
    abortInProgress: (scope: GitScope, kind: 'merge' | 'rebase'): Promise<GitMutationResult<{ kept?: GitKeptCopy }>> =>
      storageInvoke('git:abortInProgress', scope, kind),
    continueInProgress: (scope: GitScope, kind: GitInProgress, options?: { operationId?: string }): Promise<GitMutationResult<GitContinueResult>> =>
      storageInvoke('git:continueInProgress', scope, kind, options),
    createBranch: (scope: GitScope, name: string, options?: GitBranchOptions): Promise<GitMutationResult> =>
      storageInvoke('git:createBranch', scope, name, options),
    renameBranch: (scope: GitScope, name: string, newName: string): Promise<GitMutationResult> =>
      storageInvoke('git:renameBranch', scope, name, newName),
    deleteBranch: (scope: GitScope, name: string, options?: GitDeleteBranchOptions): Promise<GitMutationResult> =>
      storageInvoke('git:deleteBranch', scope, name, options),
    lastCommitMessage: (scope: GitScope): Promise<string | null> =>
      invoke('git:lastCommitMessage', scope),
    checkUpstream: (scope: GitScope): Promise<GitUpstreamCheck> =>
      invoke('git:checkUpstream', scope)
  },
  issues: {
    /** One issue read by its repository and number, as `pullRequests.view` reads a pull request; the pull request when the number is one. */
    view: (identity: PullRequestIdentity, force?: boolean, threadId?: string): Promise<IssueRead> =>
      invoke('issues:view', identity, force, threadId)
  },
  pullRequests: {
    get: (ref: PullRequestRef, branch: string, force?: boolean): Promise<GitPullRequestLookup> =>
      invoke('pullRequests:get', ref, branch, force),
    detail: (ref: PullRequestRef, number: number, force?: boolean): Promise<PullRequestDetail> =>
      invoke('pullRequests:detail', ref, number, force),
    /**
     * One pull request read by explicit repository identity (`host`, `owner/repo`, `number`), e.g. from a chat link. With
     * `threadId`, a thread of another computer whose message links it: read there, with that computer's GitHub login.
     */
    view: (identity: PullRequestIdentity, force?: boolean, threadId?: string): Promise<PullRequestDetail> =>
      invoke('pullRequests:view', identity, force, threadId),
    /** The files a pull request changes, or with `commit` one of its commits. */
    files: (target: PullRequestTarget, options?: { commit?: string; force?: boolean }): Promise<PullRequestFiles> =>
      invoke('pullRequests:files', target, options),
    /** Both sides of one file of that list, as they are at the list's `headSha`. */
    file: (target: PullRequestTarget, file: { path: string; headSha: string; commit?: string }): Promise<PullRequestFileContent> =>
      invoke('pullRequests:file', target, file),
    /** A page of the pull request's commits, newest first; `before` is the page's before it. */
    commits: (target: PullRequestTarget, options?: { before?: string; force?: boolean }): Promise<PullRequestCommits> =>
      invoke('pullRequests:commits', target, options),
    /** Has the title model, else the model of `threadId`, write a guide to the pull request as it is at `headSha`. `id` names the work, for Cancel. */
    guide: (identity: PullRequestIdentity, work: { id: string; headSha: string; projectId?: string; threadId?: string }): Promise<PullRequestGuide> =>
      storageInvoke('pullRequests:guide', identity, work),
    cancelGuide: (id: string): Promise<void> =>
      invoke('pullRequests:cancelGuide', id),
    /** The labels or people the pickers of a pull request's or issue's page offer. */
    choices: (target: PullRequestTarget, what: PullRequestChoiceKind): Promise<PullRequestChoices> =>
      invoke('pullRequests:choices', target, what),
    /** The end of a failed check's log; `job` is its `PullRequestCheck.job`. */
    checkLog: (target: PullRequestTarget, job: string): Promise<PullRequestCheckLog> =>
      invoke('pullRequests:checkLog', target, job),
    /** Changes the labels, people, text, draft or state of a pull request or issue; resolves with what is different now. */
    change: (target: PullRequestTarget, change: PullRequestChange): Promise<PullRequestChanged> =>
      invoke('pullRequests:change', target, change),
    draft: (scope: PullRequestScope, base?: string): Promise<PullRequestDraft> =>
      invoke('pullRequests:draft', scope, base),
    create: (scope: PullRequestScope, input: PullRequestFormInput): Promise<CreatePullRequestResult> =>
      invoke('pullRequests:create', scope, input),
    /** The method the host's merge button offers in this folder's repository; null when it cannot be read. */
    mergeMethod: (ref: PullRequestRef): Promise<PullRequestMergeMethod | null> =>
      invoke('pullRequests:mergeMethod', ref),
    /**
     * Merges the pull request with `method`, the one the person confirmed, exactly; without it, the repository's usual
     * method, else squash. `headSha` refuses when its head moved since.
     */
    merge: (ref: PullRequestRef, number: number, headSha?: string, method?: PullRequestMergeMethod): Promise<PullRequestActionResult> =>
      invoke('pullRequests:merge', ref, number, headSha, method),
    /** Closes the pull request without merging it; its branch stays. */
    close: (ref: PullRequestRef, number: number): Promise<PullRequestActionResult> =>
      invoke('pullRequests:close', ref, number),
    baseBranches: (ref: PullRequestRef): Promise<PullRequestBaseBranches> =>
      invoke('pullRequests:baseBranches', ref),
    /** The project's open pull requests, most recently updated first. */
    list: (projectId: string, force?: boolean): Promise<PullRequestListItem[]> =>
      storageInvoke('pullRequests:list', projectId, force),
    /** The pull request a number, URL or `gh pr checkout` command names; rejects with a code when it is not this project's. */
    resolve: (projectId: string, reference: string): Promise<ResolvedPullRequestSummary> =>
      storageInvoke('pullRequests:resolve', projectId, reference),
    /** Creates a thread whose worktree starts at the pull request's head; the seed message is returned for the composer. */
    startThread: (input: StartPullRequestThreadInput): Promise<StartPullRequestThreadResult & { thread: Thread }> =>
      storageInvoke('pullRequests:startThread', input),
    /** Where Push goes for a thread linked to a pull request. */
    pushTarget: (threadId: string): Promise<PullRequestPushTarget> =>
      invoke('pullRequests:pushTarget', threadId),
    /** Links a pull request of the folder's own repository to its thread, in place of the one it had. */
    link: (threadId: string, number: number): Promise<void> =>
      invoke('pullRequests:link', threadId, number),
    /** Takes the thread's link away, and with it the watch. */
    unlink: (threadId: string): Promise<void> =>
      invoke('pullRequests:unlink', threadId),
    /** Turns a thread's watch of its pull request off, to notify, or to wake the agent. `number` links that pull request first. */
    watch: (threadId: string, watch: PullRequestWatchMode, number?: number): Promise<PullRequestWatchStatus> =>
      invoke('pullRequests:watch', threadId, watch, number),
    watchStatus: (threadId: string): Promise<PullRequestWatchStatus> =>
      invoke('pullRequests:watchStatus', threadId),
    /** A watched pull request changed (checks finished, a review or comment arrived, the watch ended). */
    onUpdated: (cb: (event: { threadId: string; number: number; changes: string[] }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: { threadId: string; number: number; changes: string[] }) => cb(event)
      ipcRenderer.on('pullRequests:updated', handler)
      return () => ipcRenderer.removeListener('pullRequests:updated', handler)
    }
  },
  repository: {
    /** The pull requests or issues of the folder's repository, in the parts the GitHub tab shows. */
    list: (ref: PullRequestRef, request: RepositoryListRequest & { force?: boolean }): Promise<RepositoryListRead> =>
      invoke('repository:list', ref, request)
  },
  editors: {
    list: (options?: { refresh?: boolean }): Promise<EditorInfo[]> =>
      invoke('editors:list', options),
    open: (editorId: string, path: string): Promise<void> =>
      invoke('editors:open', editorId, path),
    /** Opens the folder of a thread of another computer in an editor of this one, over SSH. */
    openRemote: (editorId: string, threadId: string): Promise<RemoteOpenResult> =>
      invoke('editors:openRemote', editorId, threadId),
    /** How this computer reaches the computer that runs a thread, for an editor. */
    remoteRoute: (threadId: string): Promise<RemoteRoute> => invoke('editors:remoteRoute', threadId)
  },
  /** A file or folder of this computer by its absolute path (a bot's file chip or picture); each refuses one that is not there. */
  localFiles: {
    /** What the path names. A folder is opened in the computer's file manager; a file is for the window to show. */
    open: (path: string): Promise<'file' | 'folder'> => invoke('localFiles:open', path),
    /** Shows the file or folder selected in the computer's file manager. */
    showInFolder: (path: string): Promise<void> => invoke('localFiles:showInFolder', path),
    /** Saves a copy where the person picks; the path it was saved to, or null when they closed the dialog. */
    saveCopy: (path: string): Promise<string | null> => invoke('localFiles:saveCopy', path),
    /** The file's size and write time, and with `start` how it starts, for its card. */
    stamp: (path: string, start?: boolean): Promise<{ size: number; mtimeMs: number; start?: FileStart }> => invoke('localFiles:stamp', path, start),
    /** Whether a file a person sent, kept with its thread at this path, was removed to free space. */
    removed: (path: string): Promise<boolean> => invoke('localFiles:removed', path),
    /**
     * The drawn preview a bot's files folder keeps for the file as it is now (a PDF's first page), or null; also null
     * when the file is no longer as `expected` (its size and write time) says.
     */
    readPreview: (folder: string, path: string, expected?: { size: number; mtimeMs: number }): Promise<LocalFilePreview | null> => invoke('localFiles:readPreview', folder, path, expected),
    /** Keeps a drawn preview of the file in the bot's files folder, unless it changed since `expected` (the stamp it was drawn from). */
    writePreview: (folder: string, path: string, preview: LocalFilePreview, expected?: { size: number; mtimeMs: number }): Promise<void> => invoke('localFiles:writePreview', folder, path, preview, expected),
    /** Saves picture bytes (a video's frame) where the person picks; the path, or null when they closed the dialog. */
    savePicture: (bytes: Uint8Array, name: string): Promise<string | null> => invoke('localFiles:savePicture', bytes, name)
  },
  /** Origin favicons for chat web links (raster only, fetched and cached in main); null when unavailable. */
  siteFavicons: {
    get: (host: string): Promise<string | null> => invoke('siteFavicons:get', host)
  },
  /**
   * Dragging a file out of the window into Finder, File Explorer or another app. Call from a `dragstart` handler that
   * cancelled the window's own drag; the app starts the system's drag while the mouse button is still down.
   */
  fileDrag: {
    /** A file of the thread's folder, an attached file by its path, or bytes with a name. */
    start: (request: FileDragRequest): Promise<FileDragAnswer> => invoke('files:startDrag', request),
    /**
     * A file the composer holds: its bytes under its name, or, for a file too large to hand over, its own path on
     * this computer (which the app drags only when it belongs to the thread).
     */
    startComposerFile: async (file: File, scope: { threadId?: string; projectId?: string }): Promise<FileDragAnswer> => {
      const path = webUtils.getPathForFile(file)
      if (file.size > MAX_DRAG_BYTES) {
        if (!path) return { refused: `${file.name} is too large to drag.` }
        return invoke('files:startDrag', { ...scope, item: { kind: 'attachment', path, name: file.name } })
      }
      return invoke('files:startDrag', { ...scope, item: { kind: 'bytes', name: file.name, data: new Uint8Array(await file.arrayBuffer()) } })
    },
    /** Where a dropped file is on this computer; empty when it has no path (a pasted one). */
    pathOf: (file: File): string => webUtils.getPathForFile(file)
  },
  /** The thread's native browser tabs. Main owns them; this window only shows one and asks main to act on it. */
  nativeBrowser: {
    state: (threadId) => invoke('browser:state', threadId),
    open: (threadId, url) => invoke('browser:open', threadId, url),
    select: (threadId, tabId) => invoke('browser:select', threadId, tabId),
    close: (threadId, tabId) => invoke('browser:close', threadId, tabId),
    navigate: (threadId, tabId, url) => invoke('browser:navigate', threadId, tabId, url),
    history: (threadId, tabId, action) => invoke('browser:history', threadId, tabId, action),
    control: (threadId, tabId, op, epoch) => invoke('browser:control', threadId, tabId, op, epoch),
    pick: (threadId, tabId, on) => invoke('browser:pick', threadId, tabId, on),
    preview: (threadId, tabId, width) => invoke('browser:preview', threadId, tabId, width),
    place: (placement) => invoke('browser:place', placement),
    onState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: NativeBrowserState) => listener(state)
      ipcRenderer.on('browser:changed', handler)
      return () => { ipcRenderer.removeListener('browser:changed', handler) }
    },
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, event: NativeBrowserEvent) => listener(event)
      ipcRenderer.on('browser:event', handler)
      return () => { ipcRenderer.removeListener('browser:event', handler) }
    }
  } satisfies NativeBrowserApi,
  settings: {
    get: (): Promise<MousseSettings> => invoke('settings:get'),
    set: (partial: MousseSettingsUpdate): Promise<MousseSettings> =>
      invoke('settings:set', partial),
    getOptions: (view?: 'cached' | 'speech'): Promise<SettingsOptions> => invoke('settings:getOptions', view),
    /** Thread titles' choices from the daemon's cached state: it never waits for a provider check. */
    getTitleOptions: (): Promise<TitleOptions> => invoke('settings:getTitleOptions'),
    onChanged: (cb: (settings: MousseSettings) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, settings: MousseSettings) => cb(settings)
      ipcRenderer.on('settings:changed', handler)
      return () => ipcRenderer.removeListener('settings:changed', handler)
    }
  },
  /** Theme wallpapers, kept by the daemon (`WallpaperStore`). Every call names the profile it is for. */
  wallpapers: {
    /** Opens the file dialog and stores the chosen image; null when cancelled. Rejects when the file cannot be used. */
    choose: (profileId: string): Promise<StoredWallpaperInfo | null> => invoke('appearance:chooseWallpaper', profileId),
    /** Stores an image carried as base64 (a theme file's wallpaper). */
    importBytes: (profileId: string, dataBase64: string): Promise<StoredWallpaperInfo> =>
      invoke('appearance:importWallpaperBytes', profileId, dataBase64),
    /** A piece of the original (no bucket) or of a display copy; `missing` when it is not stored. */
    read: (profileId: string, id: string, bucket: number | null, offset: number): Promise<WallpaperPieceResult> =>
      invoke('appearance:readWallpaper', profileId, id, bucket, offset),
    saveCopy: (profileId: string, id: string, bucket: number, dataBase64: string, replace: boolean): Promise<boolean> =>
      invoke('appearance:saveWallpaperCopy', profileId, id, bucket, dataBase64, replace),
    displayLongEdge: (): Promise<number> => invoke('appearance:displayLongEdge'),
    onDisplaysChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('appearance:displaysChanged', handler)
      return () => ipcRenderer.removeListener('appearance:displaysChanged', handler)
    }
  },
  lineEdits: {
    getStats: (): Promise<LineEditStatsSnapshot> => invoke('lineEdits:getStats'),
    onUpdated: (cb: (stats: LineEditStatsSnapshot) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, stats: LineEditStatsSnapshot) => cb(stats)
      ipcRenderer.on('lineEdits:updated', handler)
      return () => ipcRenderer.removeListener('lineEdits:updated', handler)
    }
  },
  usageStats: {
    getStats: (): Promise<UsageStatsSnapshot> => invoke('usageStats:getStats')
  },
  mcp: {
    listServers: (projectId?: string): Promise<McpServerConfig[]> =>
      invoke('mcp:listServers', projectId),
    listTools: (serverId: string, projectId?: string): Promise<McpToolDescriptor[]> =>
      invoke('mcp:listTools', serverId, projectId),
    testServer: (serverId: string, projectId?: string): Promise<{ success: boolean; error?: string }> =>
      invoke('mcp:testServer', serverId, projectId),
    authenticate: (serverId: string, projectId?: string): Promise<{ success: boolean; error?: string }> =>
      invoke('mcp:authenticate', serverId, projectId),
    restartServer: (serverId: string): Promise<void> =>
      invoke('mcp:restartServer', serverId),
    getConfigSources: (projectId?: string): Promise<McpConfigSourceDescriptor[]> =>
      invoke('mcp:getConfigSources', projectId),
    writeCursorConfig: (
      scope: 'global' | 'project',
      patch: Record<string, unknown>,
      projectId?: string
    ): Promise<void> => invoke('mcp:writeCursorConfig', scope, patch, projectId),
    openConfig: (scope: 'global' | 'project', projectId?: string): Promise<string> =>
      invoke('mcp:openConfig', scope, projectId),
    onChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('mcp:changed', handler)
      return () => ipcRenderer.removeListener('mcp:changed', handler)
    }
  },
  /** Personal bots (the Bots section): change, chat-row and live-chip events; requests go through `platformRequest`. */
  personalBots: {
    onChanged: (cb: (event: { botId?: string; activationId?: string; reread?: boolean }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: { botId?: string; activationId?: string; reread?: boolean }) => cb(event ?? {})
      ipcRenderer.on('bots:changed', handler)
      return () => ipcRenderer.removeListener('bots:changed', handler)
    },
    /** A new or changed chat row (`bots.message`). */
    onMessage: (cb: (event: BotsPersonalV2EventData['bots.message']) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: BotsPersonalV2EventData['bots.message']) => cb(event)
      ipcRenderer.on('bots:message', handler)
      return () => ipcRenderer.removeListener('bots:message', handler)
    },
    /** A working bot's live chip (`bots.activity`); a null chip clears it. */
    onActivity: (cb: (event: BotsPersonalV2EventData['bots.activity']) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: BotsPersonalV2EventData['bots.activity']) => cb(event)
      ipcRenderer.on('bots:activity', handler)
      return () => ipcRenderer.removeListener('bots:activity', handler)
    },
    /** A bot of another computer writing its reply, while this window shows its chat (`bots.reply`). */
    onReply: (cb: (event: BotReplyEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: BotReplyEvent) => cb(event)
      ipcRenderer.on('bots:reply', handler)
      return () => ipcRenderer.removeListener('bots:reply', handler)
    },
    /** The usage of the provider a bot of another computer talks on, while this window shows its chat (`bots.usage`). */
    onUsage: (cb: (event: BotTalkUsageEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: BotTalkUsageEvent) => cb(event)
      ipcRenderer.on('bots:usage', handler)
      return () => ipcRenderer.removeListener('bots:usage', handler)
    },
    /** A composer file's path on this computer: where it is, or, for a pasted one, a temporary copy. */
    attachmentPath: (file: File): Promise<string> => attachmentPath(file, 'bot')
  },
  skills: {
    list: (projectId?: string): Promise<SkillsRegistrySnapshot> =>
      invoke('skills:list', projectId),
    read: (skillId: string, projectId?: string): Promise<SkillReadResult> =>
      invoke('skills:read', skillId, projectId),
    refresh: (projectId?: string): Promise<SkillsRegistrySnapshot> =>
      invoke('skills:refresh', projectId),
    openFolder: (scope: 'global' | 'project', projectId?: string): Promise<string> =>
      invoke('skills:openFolder', scope, projectId),
    onChanged: (cb: (snapshot: SkillsRegistrySnapshot) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, snapshot: SkillsRegistrySnapshot) => cb(snapshot)
      ipcRenderer.on('skills:changed', handler)
      return () => ipcRenderer.removeListener('skills:changed', handler)
    }
  },
  storage: {
    policy: (): Promise<{ policy: import('../shared/storage').StoragePolicy }> => storageInvoke('storage:policy'),
    configure: (policy: import('../shared/storage').StoragePolicy): Promise<{ policy: import('../shared/storage').StoragePolicy }> => storageInvoke('storage:configure', policy),
    /** "Clean up now": runs the cleanup rules, then answers the list of worktrees. */
    cleanupRun: (): Promise<{ list: import('../shared/storage').StorageWorktreeList }> => storageInvoke('storage:cleanupRun'),
    /** The list of worktrees by state, and folders Mousse did not make. Each action answers the list as it is after. */
    worktrees: (): Promise<{ list: import('../shared/storage').StorageWorktreeList }> => storageInvoke('storage:worktrees'),
    /** A row's action. `keepReady` for Keep ready; `confirm`, the row's own, for Forget and Remove. */
    worktreeAction: (action: import('../shared/storage').StorageWorktreeAction, id: string, options?: { keepReady?: boolean; confirm?: string }): Promise<{ list: import('../shared/storage').StorageWorktreeList; notice?: string }> => storageInvoke('storage:worktreeAction', action, id, options),
    usage: (options?: { refresh?: boolean }): Promise<import('../shared/storage').StorageUsageSnapshot> => storageInvoke('storage:usage', options),
    /** Empties this computer's browser cache; sign-ins, cookies and site data stay. */
    clearBrowserCache: (): Promise<{ cleared: number; failed: number }> => storageInvoke('storage:clearBrowserCache'),
    /** The files kept with archived threads that can be removed; and removing them for good, which answers what went. */
    archivedFiles: (): Promise<import('../shared/storage').ArchivedThreadFiles> => storageInvoke('storage:archivedFiles'),
    removeArchivedFiles: (): Promise<import('../shared/storage').ArchivedThreadFiles> => storageInvoke('storage:removeArchivedFiles'),
    worktreeFolder: (): Promise<{ status: import('../shared/storage').WorktreeFolderStatus }> => storageInvoke('storage:worktreeFolder'),
    /** Opens the folder picker; null when the person cancelled it. */
    chooseWorktreeFolder: (): Promise<{ status: import('../shared/storage').WorktreeFolderStatus } | null> => storageInvoke('storage:chooseWorktreeFolder'),
    resetWorktreeFolder: (): Promise<{ status: import('../shared/storage').WorktreeFolderStatus }> => storageInvoke('storage:resetWorktreeFolder'),
    spareWorktrees: (): Promise<import('../shared/storage').SpareWorktrees> => storageInvoke('storage:spareWorktrees'),
    /** Off deletes every spare worktree; both answer the list as it is after. */
    setSpareWorktrees: (on: boolean): Promise<import('../shared/storage').SpareWorktrees> => storageInvoke('storage:setSpareWorktrees', on),
    removeSpareWorktree: (id: string): Promise<import('../shared/storage').SpareWorktrees> => storageInvoke('storage:removeSpareWorktree', id)
  },
  workspace: {
    getStatus: (threadId: string, fresh?: boolean): Promise<unknown> => invoke('workspace:getStatus', threadId, fresh),
    restore: (threadId: string, expectedJournalGeneration?: number): Promise<unknown> =>
      invoke('workspace:restore', threadId, expectedJournalGeneration),
    /**
     * Discard on a conflict in the thread worktree, after the person confirmed. Keeps a copy under `backupRef`, and
     * `notice` says how to bring the files back; `left` names files that changed after Discard was pressed, so stayed.
     */
    discardPendingChanges: (threadId: string): Promise<{ backupRef: string; notice: string; left?: string }> =>
      invoke('workspace:discardPendingChanges', threadId)
  },
  actions: {
    pin: (params: Record<string, unknown>): Promise<unknown> => invoke('actions:pin', params),
    configureRetention: (params: Record<string, unknown>): Promise<unknown> => invoke('actions:configureRetention', params),
    sweepRetention: (threadId: string): Promise<unknown> => invoke('actions:sweepRetention', threadId),
    /** `{ view: 'prompts' }` asks for only what the thread's prompts show; an older service answers the whole history. */
    list: (threadId: string, options?: { view?: 'prompts' }): Promise<unknown> =>
      options ? invoke('actions:list', threadId, options) : invoke('actions:list', threadId),
    /** A thread's action history changed (a save, Undo, Redo, a Git action or its Undo retention), here or on another computer. */
    onUpdated: (cb: (event: { threadId: string }) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { threadId: string }): void => cb(payload)
      ipcRenderer.on('actions:updated', handler)
      return () => ipcRenderer.removeListener('actions:updated', handler)
    },
    undoLatest: (threadId: string, expectedJournalGeneration: number, expectedTurnId?: string, reviewedDiffSha?: string): Promise<unknown> =>
      invoke('actions:undoLatest', threadId, expectedJournalGeneration, expectedTurnId, reviewedDiffSha),
    revertCode: (params: Record<string, unknown>): Promise<unknown> => invoke('actions:revertCode', params),
    redo: (threadId: string, expectedJournalGeneration: number): Promise<unknown> =>
      invoke('actions:redo', threadId, expectedJournalGeneration),
    fork: (params: Record<string, unknown>): Promise<unknown> => invoke('actions:fork', params),
    activateBranch: (params: Record<string, unknown>): Promise<unknown> => invoke('actions:activateBranch', params)
  },
  review: {
    files: (params: ReviewFilesParams): Promise<ReviewFilesResult> => invoke('review:files', params),
    file: (params: ReviewFileParams): Promise<ReviewFileResult> => invoke('review:file', params),
    /** A file the thread's agent wrote, anywhere on its computer: a diff against its own repository, or the file itself. */
    turnFile: <R extends TurnFileRead | undefined = undefined>(params: TurnFileParams<R>): Promise<TurnFileReply<R>> =>
      invoke('review:turnFile', params)
  },
  publish: {
    start: (params: Record<string, unknown>): Promise<unknown> => invoke('publish:start', params)
  },
  operations: {
    abort: (params: Record<string, unknown>): Promise<unknown> => invoke('operations:abort', params),
    /** Finishes or settles what a thread's worktree or its Publish is waiting on. Never moves the branch or HEAD. */
    recover: (threadId: string): Promise<import('../shared/workspace').WorkspaceRecoverResult> =>
      invoke('operations:recover', threadId)
  },
  projects: {
    list: (): Promise<Project[]> => invoke('projects:list'),
    /** Asks for a folder; or opens `path` as it is, or with `create` makes it first as a new empty Git project. */
    open: (target?: { path: string; create?: boolean }): Promise<Project | null> => invoke('projects:open', target),
    /** Asks where new and cloned projects go; null when cancelled. */
    chooseFolder: (): Promise<string | null> => invoke('projects:chooseFolder'),
    remove: (projectId: string): Promise<void> =>
      invoke('projects:remove', projectId),
    rename: (projectId: string, name: string): Promise<Project> =>
      invoke('projects:rename', projectId, name),
    pin: (projectId: string, pinned: boolean): Promise<Project> =>
      invoke('projects:pin', projectId, pinned),
    /** Asks for a new folder for the project, starting at `defaultPath`, and points the project there; null when cancelled. */
    changeFolder: (projectId: string, defaultPath?: string): Promise<Project | null> =>
      invoke('projects:changeFolder', projectId, defaultPath),
    /** Points a project of another computer at `path`, a folder there picked by browsing its folders. */
    setFolder: (projectId: string, path: string): Promise<Project> =>
      invoke('projects:setFolder', projectId, path),
    reorder: (projectIds: string[]): Promise<Project[]> =>
      invoke('projects:reorder', projectIds),
    trustGitSettings: (projectId: string): Promise<{ filters: string[] }> =>
      invoke('projects:trustGitSettings', projectId),
    /** The project's icon as a checked data URL, or null for the folder glyph. */
    icon: (projectId: string): Promise<ProjectIconImage | null> => invoke('projects:icon', projectId),
    setIcon: (projectId: string, choice: ProjectIconChoice): Promise<Project> =>
      invoke('projects:setIcon', projectId, choice),
    /** Opens the icon file picker in `defaultPath`; null when cancelled. */
    pickIcon: (defaultPath?: string): Promise<string | null> => invoke('projects:pickIcon', defaultPath),
    listThreads: (projectId: string): Promise<Thread[]> =>
      invoke('projects:threads', projectId),
    onUpdated: (cb: (projects: Project[]) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, projects: Project[]) => cb(projects)
      ipcRenderer.on('projects:updated', handler)
      return () => ipcRenderer.removeListener('projects:updated', handler)
    },
    /** Where this computer is with each other computer's project list, pushed with the project rows. */
    onComputers: (cb: (computers: ComputerProjectList[]) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, computers: ComputerProjectList[]) => cb(computers)
      ipcRenderer.on('projects:computers', handler)
      return () => ipcRenderer.removeListener('projects:computers', handler)
    }
  },
  threads: {
    /** What the thread runs in the background besides its subagents (the composer's status row). */
    backgroundWork: (threadId: string): Promise<ThreadBackgroundWork> => invoke('threads:backgroundWork', threadId),
    /** Stops one item of it by id (`PROVIDER_BACKGROUND_ID` for the provider's own work); false when it was not running. */
    stopBackground: (threadId: string, id: string): Promise<boolean> => invoke('threads:stopBackground', threadId, id),
    /** The daemon's whole picture of a thread's background work, each time it changes. */
    onBackgroundWork: (cb: (work: ThreadBackgroundWork) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, work: ThreadBackgroundWork) => cb(work)
      ipcRenderer.on('threads:backgroundWork', handler)
      return () => ipcRenderer.removeListener('threads:backgroundWork', handler)
    },
    /**
     * A thread of another computer shows a copy that may be out of date (`cached`): since when it was last known
     * current (`since`, ms) and whether it is being read again (`refreshing`); `cached: false` once it is current.
     */
    onFreshness: (cb: (freshness: ThreadFreshness) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, freshness: ThreadFreshness) => cb(freshness)
      ipcRenderer.on('threads:freshness', handler)
      return () => ipcRenderer.removeListener('threads:freshness', handler)
    },
    /** A file attached in a thread's composer as a path on this computer: its own, or a temporary copy of a pasted one. */
    attachmentPath: async (file: File): Promise<string> => {
      if (file.size > MAX_STAGED_FILE_BYTES && !webUtils.getPathForFile(file)) throw new Error(stagedFileTooLargeText(file.name))
      return attachmentPath(file, 'thread')
    },
    /**
     * The path a message to a thread of this computer names for the file at `path`: a copy kept with the thread, so it
     * lasts and the thread's other devices can open it; a file in the thread's folder, and one that isn't copied, keeps
     * its own path (`thread.keepFile`). Refused (`file_not_found`) when the file is gone.
     */
    keepAttachment: (threadId: string, path: string): Promise<string> => invoke('attachments:keep', threadId, path),
    initialize: (): Promise<void> => invoke('threads:initialize'),
    list: (): Promise<Thread[]> => invoke('threads:list'),
    listAll: (): Promise<Thread[]> => invoke('threads:listAll'),
    /** `listAll` with the snapshot's version (`ThreadListVersion`) when the service gave one. */
    listAllVersioned: async (): Promise<{ threads: Thread[]; version?: ThreadListVersion }> => {
      const data = await invoke('threads:listAllVersioned') as Thread[] | { threads: Thread[]; version: ThreadListVersion }
      return Array.isArray(data) ? { threads: data } : data
    },
    active: (): Promise<string | null> => invoke('threads:active'),
    getActivity: (): Promise<ThreadActivitySnapshot> => invoke('threads:activity'),
    /**
     * `opts.node` creates the chat on another of the user's computers (`projectId` is then that computer's, as this computer lists it).
     * `opts.rememberedChoices`: a new chat of this window, which starts with its project's remembered model, mode and checkout.
     * `opts.model` and `opts.permissionMode`: what the composer shows, so the thread is made with them.
     * `opts.requestId`: a new UUID the thread's id follows from (`threadIdOfRequest`); the same request again is answered
     * with the same thread.
     * `opts.started` lists it in the sidebar at once, for a chat created to send a message (ignored with `node`).
     */
    create: (name?: string, projectId?: string, opts?: { requestId?: string; worktreeEnabled?: boolean; node?: string; localOnly?: boolean; incognito?: boolean; answeredAs?: ThreadAnsweredAsInput; expiryMs?: number; expiryStopsRun?: boolean; baseBranch?: string; started?: boolean; prepare?: boolean; rememberedChoices?: boolean; model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }; permissionMode?: PermissionMode; picked?: Array<'model' | 'permissionMode' | 'worktreeEnabled'> }): Promise<Thread> =>
      invoke('threads:create', name, projectId, opts),
    select: (threadId: string): Promise<void> => invoke('threads:select', threadId),
    /** The window shows the blank new-chat composer: it lets go of the thread it showed. */
    showNone: (): Promise<void> => invoke('threads:showNone'),
    /** A page of the messages before `before` of a long thread of another computer. */
    loadEarlier: (threadId: string, before: string): Promise<{ messages: ChatMessage[]; earlier?: { before: string; count: number } }> =>
      invoke('threads:loadEarlier', threadId, before),
    /** One image of a message that arrived without its bytes. */
    messageImage: (threadId: string, messageId: string, index: number): Promise<{ name: string; mimeType: string; data: string }> =>
      invoke('threads:messageImage', threadId, messageId, index),
    /** One image of a queued message that arrived without its bytes (a queue list sends large ones by name). */
    queueImage: (threadId: string, queueItemId: string, index: number): Promise<{ name: string; mimeType: string; data: string }> =>
      invoke('threads:queueImage', threadId, queueItemId, index),
    /**
     * A picture a reply of another computer's thread shows by its file's path (`src`, as the reply writes it). Given what
     * a copy read before was (`ifDifferentFrom`), null while the file still matches it.
     */
    replyImage: ((threadId: string, messageId: string, src: string, ifDifferentFrom?: Pick<FileAsset, 'size' | 'mtimeMs'>) =>
      invoke('threads:replyImage', threadId, messageId, src, ...(ifDifferentFrom ? [ifDifferentFrom] : []))) as {
      (threadId: string, messageId: string, src: string): Promise<FileAsset>
      (threadId: string, messageId: string, src: string, ifDifferentFrom: Pick<FileAsset, 'size' | 'mtimeMs'>): Promise<FileAsset | null>
    },
    /**
     * A file a reply hands the person (`files_attach`), read on the thread's computer by the reply and the file's id.
     * Another computer's is copied whole to this one (at most 25 MiB) and read from the copy.
     */
    handedFile: (threadId: string, messageId: string, fileId: string): Promise<FileAsset> =>
      invoke('threads:handedFile', threadId, messageId, fileId),
    /**
     * A video a reply of another computer's thread hands the person, copied whole to this computer and streamed from the
     * copy. `path`, the file's path there, says what kind of video it is.
     */
    handedFileMedia: (threadId: string, messageId: string, fileId: string, path: string): Promise<FileMediaSource | null> =>
      invoke('threads:handedFileMedia', threadId, messageId, fileId, path),
    /**
     * A video in the attachment folder of another computer's thread, copied whole to this computer and streamed from the
     * copy. `cachedOnly` (a thumbnail): only a copy already here, else null, so nothing is copied.
     */
    attachedFileMedia: (threadId: string, path: string, cachedOnly?: boolean): Promise<FileMediaSource | null> =>
      invoke('threads:attachedFileMedia', threadId, path, cachedOnly),
    /** A file in the attachment folder of another computer's thread, copied whole to this computer and read from the copy. */
    attachedFile: (threadId: string, path: string): Promise<FileAsset & { name: string; hash: string }> =>
      invoke('threads:attachedFile', threadId, path),
    /**
     * Saves the copy of such a file where the person picks; the path saved to, or null when the dialog was closed.
     * `shown`, the version a preview showed (with the hash of its bytes): refused when the file is no longer that version.
     */
    saveAttachedFile: (threadId: string, path: string, name: string, shown?: { size: number; mtimeMs?: number; hash?: string }): Promise<string | null> =>
      invoke('threads:saveAttachedFile', threadId, path, name, shown),
    /** Whether each file a reply hands can be opened, and on this computer where: the file itself, or its kept copy once it changed or went. */
    handedFileStates: (threadId: string, messageId: string): Promise<{ files: HandedFileNow[] }> =>
      invoke('threads:handedFileStates', threadId, messageId),
    /**
     * Saves a copy of a handed file where the person picks, read a piece at a time, whatever its size; the path saved to,
     * or null when the dialog was closed. `shown`, the version a preview showed (with the hash of its bytes when it read them): refused when the file is no longer that version.
     * `onProgress` hears the bytes written so far, once the person picked where.
     */
    saveHandedFile: async (threadId: string, messageId: string, fileId: string, name: string, shown?: { size: number; mtimeMs?: number; hash?: string }, onProgress?: (saved: number, size: number) => void): Promise<string | null> => {
      if (!onProgress) return invoke('threads:saveHandedFile', threadId, messageId, fileId, name, shown)
      const saveId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
      const handler = (_event: unknown, progress: { saveId: string; saved: number; size: number }) => {
        if (progress?.saveId === saveId) onProgress(progress.saved, progress.size)
      }
      ipcRenderer.on('threads:saveProgress', handler)
      try {
        return await invoke('threads:saveHandedFile', threadId, messageId, fileId, name, shown, saveId)
      } finally {
        ipcRenderer.removeListener('threads:saveProgress', handler)
      }
    },
    /** Deletes an archived thread and its subagent threads for good; a thread that is not archived is refused. */
    delete: (threadId: string): Promise<void> => storageInvoke('threads:delete', threadId),
    rename: (threadId: string, name: string): Promise<Thread> =>
      invoke('threads:rename', threadId, name),
    regenerateTitle: (threadId: string): Promise<Thread> =>
      invoke('threads:regenerateTitle', threadId),
    /** `/clear`: the thread's next turn starts a fresh provider session with no earlier context. */
    clearContext: (threadId: string): Promise<void> => invoke('threads:clearContext', threadId),
    /** `/compact`: summarizes the thread's context now; `focus` says what the summary keeps. */
    compact: (threadId: string, focus?: string): Promise<void> => invoke('threads:compact', threadId, focus),
    /** Stops the thread's running `/compact`; the full history stays. */
    stopCompaction: (threadId: string): Promise<void> => invoke('threads:stopCompaction', threadId),
    /**
     * Forks after the thread's latest finished turn, or after the turn `atRunId` names (a message's `turnId`), and
     * selects the fork. `permissionMode` and `model` are the fork's own, else it has the thread's.
     */
    fork: (threadId: string, options?: ThreadForkOptions): Promise<{ threadId: string }> => invoke('threads:fork', threadId, options),
    /** Makes a side chat of the thread under the id the window shows it by: a fork of it as it is now, not selected (`Thread.lineage.relationship: 'side'`). */
    newSideChat: (threadId: string, sideChatId: string, options?: Pick<ThreadForkOptions, 'permissionMode' | 'model'>): Promise<void> => invoke('threads:newSideChat', threadId, sideChatId, options),
    /** Holds a thread of another computer in view while this window shows it unselected (an open side chat), or lets go. */
    focus: (threadId: string, focused: boolean): Promise<void> => invoke('threads:focus', threadId, focused),
    setModel: (
      threadId: string,
      model?: { instanceId?: string; llmProvider: string; model: string; effort?: string }
    ): Promise<Thread> => invoke('threads:setModel', threadId, model),
    pin: (threadId: string, pinned: boolean): Promise<Thread> =>
      invoke('threads:pin', threadId, pinned),
    /** One thread as the computer that runs it has it now, its settings revision included; null when it is not there. */
    get: (threadId: string): Promise<Thread | null> => invoke('threads:get', threadId),
    /** The new chat a window goes to after its thread was deleted; windows asking at once share one. */
    newChatAfterDelete: (): Promise<Thread> => invoke('threads:newChatAfterDelete'),
    /**
     * `picked`: the person chose this checkout, so it is remembered for the project's next new threads. `worktree_locked`:
     * the thread already has a workspace of the other kind, so the checkout cannot change.
     */
    setWorktreeEnabled: (threadId: string, enabled: boolean, picked?: boolean): Promise<Thread | { ok: false; code: 'worktree_locked'; message: string }> =>
      invoke('threads:setWorktreeEnabled', threadId, enabled, picked),
    /**
     * Sets a new chat's thread's model, only while its settings revision is `ifRevision`. Never retried; a refusal
     * answers with its code and the thread as it now is.
     */
    applyModel: (threadId: string, model: NonNullable<ThreadForkOptions['model']>, ifRevision: number): Promise<{ ok: true; thread: Thread } | { ok: false; code: string; message: string; thread?: Thread }> =>
      invoke('threads:applyModel', threadId, model, ifRevision),
    /**
     * Archives (`archived`) or unarchives the thread. An archive that would stop what the thread still runs is refused
     * with what that is (`thread_busy`), unless `force` (Stop and archive).
     */
    archive: (threadId: string, archived: boolean, options?: { force?: boolean }): Promise<Thread | ThreadArchiveRefusal> =>
      invoke('threads:archive', threadId, archived, options),
    /** When the thread archives itself (`Thread.expiresAt`); null: never. */
    setExpiry: (threadId: string, expiresAt: string | null, stopsRun?: boolean): Promise<Thread> =>
      invoke('threads:setExpiry', threadId, expiresAt, stopsRun),
    /** Mutes or unmutes the thread's notifications (`Thread.muted`). */
    setMute: (threadId: string, muted: boolean): Promise<Thread> =>
      invoke('threads:setMute', threadId, muted),
    /** Hides the thread from the default sidebar (`Thread.hide`), or null to unhide (also clears bot `hidden`). */
    setHide: (threadId: string, hide: import('../shared/threadHide').ThreadHide | null): Promise<Thread> =>
      invoke('threads:setHide', threadId, hide),
    reorder: (projectId: string | undefined, threadIds: string[]): Promise<Thread[]> =>
      invoke('threads:reorder', projectId, threadIds),
    /**
     * `perThread`: which threads match, one message hit each, from this computer only (the sidebar's filter); with
     * `others`, from the user's other computers only. `titlesOnly`: thread titles only, archived ones too (the
     * composer's `#` list); with `others`, those of the user's other computers only, each within its short deadline.
     */
    search: (query: string, limit?: number, options?: { perThread?: boolean; titlesOnly?: boolean; others?: boolean }): Promise<ThreadSearchResponse> =>
      invoke('threads:search', query, limit, options),
    /** Saves that moved only these threads' `updatedAt` (`threads.touched`), throttled by the service. */
    onTouched: (cb: (touches: Array<{ id: string; updatedAt: string }>) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, touches: Array<{ id: string; updatedAt: string }>) => cb(touches)
      ipcRenderer.on('threads:touched', handler)
      return () => ipcRenderer.removeListener('threads:touched', handler)
    },
    /** `version` names the service's snapshot when it has one (`ThreadListVersion`): an older one is dropped. */
    onUpdated: (cb: (threads: Thread[], version?: ThreadListVersion) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, data: Thread[] | { threads: Thread[]; version: ThreadListVersion }) =>
        Array.isArray(data) ? cb(data) : cb(data.threads, data.version)
      ipcRenderer.on('threads:updated', handler)
      return () => ipcRenderer.removeListener('threads:updated', handler)
    },
    /** One thread's change (`threads.row`): its row, or the id of a thread that left the list, with the list version. */
    onRow: (cb: (row: ThreadRowPayload) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, row: ThreadRowPayload) => cb(row)
      ipcRenderer.on('threads:row', handler)
      return () => ipcRenderer.removeListener('threads:row', handler)
    },
    onTitleGenerationFailed: (
      cb: (payload: { threadId: string; error: string }) => void
    ): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { threadId: string; error: string }) => cb(payload)
      ipcRenderer.on('threads:title-generation-failed', handler)
      return () => ipcRenderer.removeListener('threads:title-generation-failed', handler)
    },
    onSelected: (cb: (payload: { id: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { id: string }) => cb(payload)
      ipcRenderer.on('thread:selected', handler)
      return () => ipcRenderer.removeListener('thread:selected', handler)
    },
    /**
     * Combined messages + agents + tasks for the selected thread (select / resnapshot).
     * Prefer this over separate orchestrator:thread-messages + agents:updated + tasks:updated.
     */
    onView: (
      cb: (payload: {
        threadId: string
        messages: ChatMessage[]
        agents?: Agent[]
        tasks?: Task[]
        earlier?: { before: string; count: number }
      }) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        payload: {
          threadId: string
          messages: ChatMessage[]
          agents?: Agent[]
          tasks?: Task[]
          earlier?: { before: string; count: number }
        }
      ) => cb(payload)
      ipcRenderer.on('thread:view', handler)
      return () => ipcRenderer.removeListener('thread:view', handler)
    },
    /** The thread a window opened on at load could not be read (its computer cannot be reached); no view follows. */
    onViewFailed: (cb: (payload: { threadId: string; reason?: string; kind?: ComputerFailureKind }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, payload: { threadId: string; reason?: string; kind?: ComputerFailureKind }) => cb(payload)
      ipcRenderer.on('thread:view-failed', handler)
      return () => ipcRenderer.removeListener('thread:view-failed', handler)
    },
    onActivity: (cb: (activity: ThreadActivitySnapshot) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, activity: ThreadActivitySnapshot) =>
        cb(activity)
      ipcRenderer.on('threads:activity', handler)
      return () => ipcRenderer.removeListener('threads:activity', handler)
    },
    /** One thread's activity changed (`idle`: none to show); `onActivity` brings every thread's. */
    onActivityDelta: (cb: (delta: { threadId: string; state: ThreadActivityState }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, delta: { threadId: string; state: ThreadActivityState }) => cb(delta)
      ipcRenderer.on('threads:activity-delta', handler)
      return () => ipcRenderer.removeListener('threads:activity-delta', handler)
    }
  },
  scheduled: {
    list: (): Promise<ScheduledJob[]> => invoke('scheduled:list'),
    get: (id: string): Promise<ScheduledJob | undefined> => invoke('scheduled:get', id),
    /** `node`: the other computer that owns and runs it; absent, this one. */
    create: (input: CreateScheduledJobInput, node?: string): Promise<ScheduledJob> =>
      invoke('scheduled:create', input, node),
    update: (id: string, patch: ScheduledJobPatch): Promise<ScheduledJob | null> =>
      invoke('scheduled:update', id, patch),
    webhook: {
      enable: (id: string): Promise<ScheduledWebhookGrant> => invoke('scheduled:webhook:enable', id),
      rotate: (id: string): Promise<ScheduledWebhookGrant> => invoke('scheduled:webhook:rotate', id),
      disable: (id: string): Promise<ScheduledJob> => invoke('scheduled:webhook:disable', id),
      deliveries: (id: string): Promise<ScheduledWebhookDeliveryLog> =>
        invoke('scheduled:webhook:deliveries', id)
    },
    delete: (id: string): Promise<boolean> => invoke('scheduled:delete', id),
    /** `until` (ISO): the pause ends by itself then; without it the job stays paused until resumed. */
    pause: (id: string, reason?: string, until?: string): Promise<ScheduledJob | null> =>
      invoke('scheduled:pause', id, reason, until),
    resume: (id: string): Promise<ScheduledJob | null> =>
      invoke('scheduled:resume', id),
    run: (id: string): Promise<ScheduledJob | null> => invoke('scheduled:run', id),
    status: (): Promise<SchedulerStatus> => invoke('scheduled:status'),
    extend: (id: string): Promise<ScheduledJob | null> => invoke('scheduled:extend', id),
    settings: {
      get: (): Promise<ScheduledSettings> => invoke('scheduled:settings:get'),
      set: (update: ScheduledSettingsUpdate): Promise<ScheduledSettings> => invoke('scheduled:settings:set', update)
    },
    onUpdated: (cb: (jobs: ScheduledJob[]) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, jobs: ScheduledJob[]) => cb(jobs)
      ipcRenderer.on('scheduled:updated', handler)
      return () => ipcRenderer.removeListener('scheduled:updated', handler)
    },
    onStatus: (cb: (status: SchedulerStatus) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, status: SchedulerStatus) => cb(status)
      ipcRenderer.on('scheduled:status', handler)
      return () => ipcRenderer.removeListener('scheduled:status', handler)
    }
  },
  webTools: {
    getCredentialStatus: (): Promise<{ exa: boolean; parallel: boolean }> =>
      invoke('webTools:getCredentialStatus'),
    setApiKey: (service: 'exa' | 'parallel', apiKey: string): Promise<void> =>
      invoke('webTools:setApiKey', service, apiKey),
    clearApiKey: (service: 'exa' | 'parallel'): Promise<void> =>
      invoke('webTools:clearApiKey', service)
  },
  providers: {
    /** The providers this computer can use for speech, never their keys. */
    speechConnections: (): Promise<SpeechConnections> => invoke('providers:speechConnections'),
    setSpeechKey: (providerId: string, apiKey: string | null, replace: boolean): Promise<void> =>
      invoke('providers:setSpeechKey', providerId, apiKey, replace),
    /** Reads a provider's list of speech models again now. How it went comes with the voice models (`VoiceModel.list`). */
    refreshSpeechModels: (providerId: string): Promise<void> => invoke('providers:refreshSpeechModels', providerId),
    getUsage: () => invoke('providers:getUsage'),
    /** Every provider the usage page shows, with its last reading, before any is read. */
    usageSlots: (): Promise<UsageSlotsResponse> => invoke('providers:usageSlots'),
    /** Keeps a provider read every 5 minutes for a few minutes (a bot header's usage ring); answers with its last reading. */
    watchUsage: (providerId: string): Promise<{ watched: boolean; cached?: ProviderUsage }> => invoke('providers:watchUsage', providerId),
    /** Each usage reading the service keeps, whichever read made it. */
    onUsage: (cb: (event: { usage: ProviderUsage }) => void): (() => void) => {
      const handler = (_: unknown, event: { usage: ProviderUsage }) => cb(event)
      ipcRenderer.on('providers:usage', handler)
      return () => ipcRenderer.removeListener('providers:usage', handler)
    },
    /** How the 5-hour and weekly limits moved over the range, from the readings kept of them. */
    limitTrends: (range: LimitTrendRange, node?: string): Promise<LimitTrendsResponse> =>
      node ? invoke('providers:limitTrends', range, node) : invoke('providers:limitTrends', range),
    /** Tokens and cost over time, read from the coding agents' own logs on this computer. */
    usageHistory: (request: UsageHistoryRequest): Promise<UsageHistoryResponse> => invoke('usage:history', request),
    /** Uses one of a provider's limit-reset credits (the one named, or the next); it asks nothing itself. */
    useLimitReset: (request: { providerId: string; creditId?: string }): Promise<UseLimitResetResponse> =>
      invoke('providers:useLimitReset', request),
    /** One provider's usage (or one proxy sign-in's, or its sign-ins before their usage). */
    getUsageFor: (request: { providerId: string; accountId?: string; preview?: boolean }): Promise<UsageForResponse> =>
      invoke('providers:getUsageFor', request),
    getSubscriptionUsage: (providerId: string): Promise<string | undefined> =>
      invoke('providers:getSubscriptionUsage', providerId),
    /** Saves a proxy's management key for usage (checked first); the key never comes back. */
    setUsageProxyKey: (providerId: string, key: string): Promise<UsageProxyKeyResult> =>
      invoke('providers:setUsageProxyKey', providerId, key),
    clearUsageProxyKey: (providerId: string): Promise<void> =>
      invoke('providers:clearUsageProxyKey', providerId),
    onInstallEvent: (cb: (event: CliInstallEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: CliInstallEvent) => cb(event)
      ipcRenderer.on('providers:install:event', handler)
      return () => ipcRenderer.removeListener('providers:install:event', handler)
    },
    openLoginUrl: (url: string): Promise<{ ok: boolean }> =>
      invoke('providers:openLoginUrl', url),
    /** What Add provider offers: each option's sign-in methods and the exact `instances.add` input. */
    catalog: {
      addOptions: (): Promise<ProviderAddOption[]> => invoke('providers:catalog:addOptions')
    },
    /** Status of every provider instance in `scope` (device, or a project's overrides on top). */
    snapshots: (scope: ProviderScope): Promise<InstanceSnapshot[]> =>
      invoke('providers:snapshots', scope),
    /** Pushed on every change; a page showing another scope refetches with `snapshots`. */
    onSnapshots: (cb: (event: ProviderSnapshotsEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: ProviderSnapshotsEvent) => cb(event)
      ipcRenderer.on('providers:snapshots', handler)
      return () => ipcRenderer.removeListener('providers:snapshots', handler)
    },
    /** The window reconnected to the service: operations it was running are gone. */
    onServiceRestarted: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('providers:serviceRestarted', handler)
      return () => ipcRenderer.removeListener('providers:serviceRestarted', handler)
    },
    /** Progress, sign-in prompts and the outcome of install, update and sign-in operations. */
    onOperation: (cb: (event: ProviderOperationEvent) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: ProviderOperationEvent) => cb(event)
      ipcRenderer.on('providers:operation', handler)
      return () => ipcRenderer.removeListener('providers:operation', handler)
    },
    /**
     * Provider instance commands. Mutations resolve with the instance's snapshot; install, update
     * and sign-in resolve at once with an operation id and report through `onOperation`.
     */
    /**
     * Settings → Providers of another computer (`node`): one of the provider calls that computer takes, answered
     * with the same value the call of this computer's own API answers. A key goes to that computer only.
     */
    remote: <T = unknown>(node: string, method: string, params: Record<string, unknown>): Promise<T> =>
      invoke('providers:remote', node, method, params),
    /** The ACP agent registry ("More ACP agents"): agents that fit this computer, best match first. */
    registry: {
      search: (query: string): Promise<RegistryAgentView[]> => invoke('providers:registry:search', query)
    },
    instances: {
      add: (input: AddInstanceInput): Promise<InstanceSnapshot> =>
        invoke('providers:instances:add', input),
      /** Saves or replaces the instance's key (a model API's shared key); resolves with its snapshot. */
      setSecret: (instanceId: string, value: string): Promise<InstanceSnapshot> =>
        invoke('providers:instances:setSecret', instanceId, value),
      /** Deletes the instance; the user's own CLI and its sign-in are not touched. */
      remove: (instanceId: string): Promise<void> => invoke('providers:instances:remove', instanceId),
      configure: (instanceId: string, patch: InstanceConfigPatch): Promise<InstanceSnapshot> =>
        invoke('providers:instances:configure', instanceId, patch),
      /** Turns the instance on or off on this computer. */
      setEnabled: (instanceId: string, enabled: boolean): Promise<InstanceSnapshot> =>
        invoke('providers:instances:setEnabled', instanceId, enabled),
      install: (instanceId: string): Promise<ProviderOperationStarted> =>
        invoke('providers:instances:install', instanceId),
      /** Deletes the files Mousse downloaded for it; other entries using them block it unless `force`. */
      removeInstall: (instanceId: string, force = false): Promise<RemoveInstallResult> =>
        invoke('providers:instances:removeInstall', instanceId, force),
      /** Cancels a running install or update; false when it is not running. */
      cancelInstall: (operationId: string): Promise<boolean> =>
        invoke('providers:instances:cancelInstall', operationId),
      /** With `version`, goes back to that earlier version (the snapshot's `rollback`) instead. */
      update: (instanceId: string, version?: string): Promise<ProviderOperationStarted> =>
        invoke('providers:instances:update', instanceId, version),
      signIn: (instanceId: string, method?: string): Promise<ProviderOperationStarted> =>
        invoke('providers:instances:signIn', instanceId, method),
      /** Answers a sign-in prompt, or cancels the sign-in with `{ kind: 'cancel' }`. */
      respondSignIn: (operationId: string, response: SignInResponse): Promise<boolean> =>
        invoke('providers:instances:respondSignIn', operationId, response),
      signOut: (instanceId: string): Promise<InstanceSnapshot> =>
        invoke('providers:instances:signOut', instanceId),
      /** Checks again, bypassing the cached status. */
      recheck: (instanceId: string): Promise<InstanceSnapshot> =>
        invoke('providers:instances:recheck', instanceId),
      /** The provider's own settings file (Claude's settings.json), secrets masked; null when Mousse does not edit it. */
      vendorSettings: (instanceId: string): Promise<VendorSettingsView | null> =>
        invoke('providers:instances:vendorSettings', instanceId),
      /** Sets or removes (`value: null`) one setting there. */
      setVendorSetting: (input: SetVendorSettingInput): Promise<VendorSettingsView> =>
        invoke('providers:instances:setVendorSetting', input),
      /** A Codex entry's model provider, or the one its config.toml offers (key masked); null for other agents. */
      modelRoute: (instanceId: string): Promise<ModelRouteView | null> =>
        invoke('providers:instances:modelRoute', instanceId),
      /** Agrees to the offered provider (as shown), or `route: null` for ChatGPT again. */
      setModelRoute: (input: SetModelRouteInput): Promise<ModelRouteView> =>
        invoke('providers:instances:setModelRoute', input),
      /** The settings file an entry added with `input` would read, before it is added (Codex's setup choice). */
      addPreview: (input: Pick<AddInstanceInput, 'driver' | 'config'>): Promise<AddPreview> =>
        invoke('providers:instances:addPreview', input),
      /** Whether this computer's own copy of `driver` is installed and signed in. Starts it to ask: call it only for a page that shows it. */
      computerSignIns: (input: { driver: HarnessDriverKind }): Promise<ComputerSignInState> =>
        invoke('providers:instances:computerSignIns', input),
      /**
       * Moves a model API entry to the agent that now serves it; lists the defaults rewritten.
       * `copyKey` gives the agent the entry's saved API key.
       */
      move: (instanceId: string, toInstanceId: string, options?: { copyKey?: boolean }): Promise<MoveResult> =>
        invoke('providers:instances:move', instanceId, toInstanceId, options),
      refreshModels: (instanceId: string): Promise<InstanceSnapshot> =>
        invoke('providers:instances:refreshModels', instanceId),
      /** Refreshes every enabled provider's model list; each result carries the new snapshot or why it was skipped or failed. */
      refreshAllModels: (): Promise<ModelRefreshResult[]> =>
        invoke('providers:instances:refreshAllModels'),
      /** Each present field replaces the stored one. */
      setModelPrefs: (instanceId: string, patch: ModelPrefsPatch): Promise<InstanceSnapshot> =>
        invoke('providers:instances:setModelPrefs', instanceId, patch)
    },
    /** Local model servers of this computer (Add provider → Local models). Detection runs only when called. */
    local: {
      detect: (): Promise<LocalServerRow[]> => invoke('providers:local:detect'),
      connect: (input: LocalConnectInput): Promise<LocalConnectResult> => invoke('providers:local:connect', input),
      setModel: (input: LocalSetModelInput): Promise<boolean> => invoke('providers:local:setModel', input),
      checkTools: (input: LocalCheckToolsInput): Promise<LocalCheckToolsResult> => invoke('providers:local:checkTools', input)
    }
  },
  readAloud: {
    /** Download state of every local text-to-speech model. */
    localModels: (): Promise<LocalTtsModelStatus[]> => invoke('readAloud:localModels'),
    /** Downloads a local model from Hugging Face; resolves with its final state. */
    downloadLocalModel: (modelId: LocalTtsModelId): Promise<LocalTtsModelStatus> =>
      invoke('readAloud:downloadLocalModel', modelId),
    cancelLocalModelDownload: (modelId: LocalTtsModelId): Promise<void> =>
      invoke('readAloud:cancelLocalModelDownload', modelId),
    /** Removes a downloaded local model's files; resolves with its new (not-downloaded) state. */
    deleteLocalModel: (modelId: LocalTtsModelId): Promise<LocalTtsModelStatus> =>
      invoke('readAloud:deleteLocalModel', modelId),
    /** Bytes of one file of a downloaded local model. */
    readLocalModelFile: (modelId: LocalTtsModelId, path: string): Promise<Uint8Array> =>
      invoke('readAloud:readLocalModelFile', modelId, path),
    /** Opens a native engine slot for a downloaded Kokoro model; resolves with its id once the model has loaded. */
    nativeOpen: (modelId: LocalTtsModelId): Promise<number> => invoke('readAloud:nativeOpen', modelId),
    /** Voices one segment on a slot; rejects when the slot stopped. */
    nativeSpeak: (slotId: number, text: string, voice: string, speed: number): Promise<NativeSpeechResult> =>
      invoke('readAloud:nativeSpeak', slotId, text, voice, speed),
    /** Stops the slot's segments at once, also mid-segment; they resolve with an error. The slot stays open. */
    nativeCancel: (slotId: number): Promise<void> => invoke('readAloud:nativeCancel', slotId),
    /** Closes a slot; its segments stop at once. */
    nativeClose: (slotId: number): Promise<void> => invoke('readAloud:nativeClose', slotId),
    /** The engine of a slot ended without the slot being closed. */
    onNativeSlotExit: (cb: (slotId: number) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, event: { slotId: number }) => cb(event.slotId)
      ipcRenderer.on('readAloud:nativeSlotExit', handler)
      return () => ipcRenderer.removeListener('readAloud:nativeSlotExit', handler)
    },
    /** Speech audio for at most PROVIDER_TTS_MAX_CHARS characters, made with a provider's TTS model. */
    synthesizeWithProvider: (request: ProviderSpeechRequest): Promise<ProviderSpeechResult> =>
      invoke('readAloud:synthesizeWithProvider', request),
    onLocalModelStatus: (cb: (status: LocalTtsModelStatus) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, status: LocalTtsModelStatus) => cb(status)
      ipcRenderer.on('readAloud:localModelStatus', handler)
      return () => ipcRenderer.removeListener('readAloud:localModelStatus', handler)
    }
  },
  speech: {
    claimMicrophone: (kind: import('../shared/microphone').MicrophoneKind): Promise<import('../shared/microphone').MicrophoneClaim> =>
      invoke('speech:claimMicrophone', kind),
    releaseMicrophone: (token: number): Promise<void> =>
      invoke('speech:releaseMicrophone', token),
    /** The conversation the voice chat holding this claim talks in, or null for none yet. Its replies do not alert. */
    voiceConversation: (token: number, conversation: import('../shared/microphone').VoiceConversation | null): Promise<void> =>
      invoke('speech:voiceConversation', token, conversation),
    /** This window is (true) or no longer (false) doing speech work for another device; it keeps normal priority meanwhile. */
    setWorking: (working: boolean): Promise<void> => invoke('speech:working', working),
    /** Live progress of a remote speech RPC (`speech.remote.call`) sent by this window. */
    onRemoteProgress: (
      cb: (event: import('../shared/speechRelay').SpeechRemoteProgressEvent) => void
    ): (() => void) => {
      const handler = (
        _: Electron.IpcRendererEvent,
        event: import('../shared/speechRelay').SpeechRemoteProgressEvent
      ) => cb(event)
      ipcRenderer.on('speech:remoteProgress', handler)
      return () => ipcRenderer.removeListener('speech:remoteProgress', handler)
    },
    /** Fired when an agent's voice tool asks something of the voice chat in one conversation (`voiceAskOf` reads it). */
    onVoiceAsk: (cb: (ask: unknown) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, ask: unknown) => cb(ask)
      ipcRenderer.on('speech:voiceAsk', handler)
      return () => ipcRenderer.removeListener('speech:voiceAsk', handler)
    },
    /** Voice Learning's switch, model or words changed, here or from a phone (`voiceLearning.*`). */
    onLearningChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('speech:learningChanged', handler)
      return () => ipcRenderer.removeListener('speech:learningChanged', handler)
    }
  },

  dictation: {
    /** Download state of every local speech-to-text model. */
    localModels: (): Promise<LocalSttModelStatus[]> => invoke('dictation:localModels'),
    /** Downloads a local model from Hugging Face; resolves with its final state. */
    downloadLocalModel: (modelId: LocalSttModelId): Promise<LocalSttModelStatus> =>
      invoke('dictation:downloadLocalModel', modelId),
    cancelLocalModelDownload: (modelId: LocalSttModelId): Promise<void> =>
      invoke('dictation:cancelLocalModelDownload', modelId),
    /** Removes a downloaded local model's files; resolves with its new (not-downloaded) state. */
    deleteLocalModel: (modelId: LocalSttModelId): Promise<LocalSttModelStatus> =>
      invoke('dictation:deleteLocalModel', modelId),
    /** Bytes of one file of a downloaded local model. */
    readLocalModelFile: (modelId: LocalSttModelId, path: string): Promise<Uint8Array> =>
      invoke('dictation:readLocalModelFile', modelId, path),
    /** Transcript of at most PROVIDER_STT_MAX_BYTES of recorded audio, made with a provider's model. */
    transcribeWithProvider: (request: ProviderTranscriptionRequest): Promise<ProviderTranscriptionResult> =>
      invoke('dictation:transcribeWithProvider', request),
    onLocalModelStatus: (cb: (status: LocalSttModelStatus) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, status: LocalSttModelStatus) => cb(status)
      ipcRenderer.on('dictation:localModelStatus', handler)
      return () => ipcRenderer.removeListener('dictation:localModelStatus', handler)
    }
  },
  /** Settings → Computer use. */
  computerUse: {
    /** The system's file picker for a Cua Driver file; null when the person cancels. */
    chooseDriver: (): Promise<string | null> => invoke('computerUse:chooseDriver'),
    /** Cua Driver's install or update started, ended or failed; read it with `computerUse.status`. */
    onDriverChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('computerUse:driverChanged', handler)
      return () => ipcRenderer.removeListener('computerUse:driverChanged', handler)
    }
  },
  /** The profiler's memory monitor (Settings → Labs, and its notice). */
  diagnostics: {
    /** An error in this window's page, for main's `logs/renderer-errors.log`. Nothing is answered. */
    reportError: (report: RendererErrorReport): void => {
      try { ipcRenderer.send(RENDERER_ERROR_CHANNEL, report) } catch { /* the window is closing */ }
    },
    memoryStatus: (): Promise<MemoryStatus> => invoke('diagnostics:memoryStatus'),
    memoryNoticeShown: (kind: BreachKind): Promise<void> => invoke('diagnostics:memoryNoticeShown', kind),
    /** Opens the prefilled GitHub issue in the browser; nothing is sent until the person submits it there. */
    memoryReport: (): Promise<{ ok: boolean; url: string; copied: boolean; complete: boolean }> => invoke('diagnostics:memoryReport'),
    onMemoryNotice: (cb: (notice: MemoryNotice) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, notice: MemoryNotice) => cb(notice)
      ipcRenderer.on('diagnostics:memoryNotice', handler)
      return () => ipcRenderer.removeListener('diagnostics:memoryNotice', handler)
    },
    /** Writes a service heap snapshot to `diagnostics/heap-snapshots/`, on a click of Write in Settings. */
    heapSnapshot: (): Promise<{ file: string; mb: number }> => invoke('diagnostics:heapSnapshot'),
    /**
     * The window's own counters (mounted turns and rows, its caches), read only when the profiler asks for this
     * window's detail. Returns a function that removes the provider.
     */
    provideCounters: (provider: () => { mountedTurns?: number; mountedRows?: number; caches?: Record<string, WindowCacheSize> }): (() => void) => {
      windowCountersProvider = provider
      return () => { if (windowCountersProvider === provider) windowCountersProvider = null }
    }
  },
  app: {
    getInfo: (): Promise<AppInfo> => invoke('app:getInfo'),
    installGit: (): Promise<boolean> => invoke('app:installGit'),
    /**
     * The app's link to its background service: `ready` when connected; `connecting`, `reconnecting`, `failed` and the
     * rest while it is not.
     */
    serviceConnection: (): Promise<string> => invoke('app:serviceConnection'),
    onServiceConnectionChanged: (cb: (state: string) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, state: string) => cb(state)
      ipcRenderer.on('app:serviceConnectionChanged', handler)
      return () => ipcRenderer.removeListener('app:serviceConnectionChanged', handler)
    },
    /** This window's own connection to the service was opened again: events sent meanwhile may be missing. */
    onWindowReconnected: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('app:windowReconnected', handler)
      return () => ipcRenderer.removeListener('app:windowReconnected', handler)
    },
    gitSetup: (): Promise<GitSetup> => invoke('app:gitSetup'),
    onGitSetupChanged: (cb: (setup: GitSetup) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, setup: GitSetup) => cb(setup)
      ipcRenderer.on('app:gitSetupChanged', handler)
      return () => ipcRenderer.removeListener('app:gitSetupChanged', handler)
    },
    /**
     * What this window's profile showed last time, to show until the service answers (display only). Synchronous, so
     * the window's first frame shows it; answered once per page load, then null.
     */
    warmStartView: (): WarmStartView | null => {
      if (warmStartTaken) return null
      warmStartTaken = true
      return (ipcRenderer.sendSync('app:warmStartView') as WarmStartView | null) ?? null
    },
    getActiveProjectPath: (threadId?: string | null): Promise<string | null> =>
      invoke('app:getActiveProjectPath', threadId),
    getFilesRoot: (threadId?: string | null, fresh?: boolean): Promise<string> =>
      invoke('app:getFilesRoot', threadId, fresh),
    /**
     * Asks Chromium to write what the window keeps in `localStorage` to disk soon, instead of up to a minute later.
     * The answer says only that it was asked, not that anything is written.
     */
    flushStorage: (): Promise<void> => invoke('app:flushStorage'),
    restart: (): Promise<void> => invoke('app:restart'),
    navigateMainView: (view: MainView): Promise<void> =>
      invoke('app:navigateMainView', view),
    onNavigateMainView: (cb: (view: MainView) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, view: MainView) => cb(view)
      ipcRenderer.on('app:navigateMainView', handler)
      return () => ipcRenderer.removeListener('app:navigateMainView', handler)
    },
    /** How many threads need the person in this window, shown on the dock or taskbar icon. 0 clears it. */
    setAttentionCount: (count: number): Promise<void> =>
      invoke('app:attentionCount', count),
    /** A thread the person asked to open from outside the window, such as by clicking its notification. */
    onOpenThread: (cb: (threadId: string) => void): (() => void) => {
      openThreadListeners.add(cb)
      const threadId = pendingOpenThread
      pendingOpenThread = undefined
      if (threadId) cb(threadId)
      return () => { openThreadListeners.delete(cb) }
    },
    /** A bot whose notification was clicked: open its chat. */
    onOpenBot: (cb: (botId: string) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, botId: string) => cb(botId)
      ipcRenderer.on('notifications:openBot', handler)
      return () => ipcRenderer.removeListener('notifications:openBot', handler)
    },
    /** A Group message's notification was clicked: open its channel, and the private conversation it is in. */
    onOpenGroup: (cb: (at: { groupId: string; channelId: string; conversationId?: string; parentId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, at: Parameters<typeof cb>[0]) => cb(at)
      ipcRenderer.on('notifications:openGroup', handler)
      return () => ipcRenderer.removeListener('notifications:openGroup', handler)
    },
    /** The Group channel on screen in this window (null: none), so its messages don't notify while it is. */
    setViewedGroup: (at: { groupId: string; channelId: string } | null): Promise<void> =>
      invoke('notifications:viewGroup', at),
    /** The bot whose chat this window shows (null: none), so its replies don't notify while it is on screen. */
    setViewedBot: (botId: string | null): Promise<void> =>
      invoke('notifications:viewBot', botId),
    /** Settings' "Try it": shows the system notification and plays the sound an event would use. */
    previewNotification: (request: { kind: ThreadNotificationEvent; system: boolean; sound: boolean }): Promise<void> =>
      invoke('notifications:preview', request),
    /** A thread event to show as a toast: one the person is not looking at finished, needs them, or stopped. */
    onThreadToast: (cb: (toast: ThreadToastPayload) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, toast: ThreadToastPayload) => cb(toast)
      ipcRenderer.on('notifications:threadToast', handler)
      return () => ipcRenderer.removeListener('notifications:threadToast', handler)
    },
    /**
     * A call of this window named a thread of another computer and reached something that happens only on the computer
     * it is called on: the message says which computer (`LocalOnlyRefusal`).
     */
    onLocalOnlyRefusal: (cb: (refusal: LocalOnlyRefusal) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, refusal: LocalOnlyRefusal) => cb(refusal)
      ipcRenderer.on('app:localOnlyRefusal', handler)
      return () => ipcRenderer.removeListener('app:localOnlyRefusal', handler)
    }
  },
  /** Registry commands and keys captured outside the renderer. */
  commands: {
    onRun: (cb: (run: CommandRun) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, run: CommandRun) => cb(run)
      ipcRenderer.on('commands:run', handler)
      return () => ipcRenderer.removeListener('commands:run', handler)
    },
    /** The chords the browser surface forwards to the renderer: binding and the command it runs. */
    setGuestShortcuts: (shortcuts: { binding: string; id: CommandId }[]): Promise<void> =>
      invoke('commands:setGuestShortcuts', shortcuts)
  },
  net: {
    /** Network status pushed by the daemon whenever it changes, including its list of phone requests. */
    onUpdated: (cb: (status: NetStatus) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, status: NetStatus) => cb(status)
      ipcRenderer.on('net:updated', handler)
      return () => ipcRenderer.removeListener('net:updated', handler)
    }
  },
  netEngine: {
    /** A profile's new networking changed (its switch, helper, a device or its connection): read `netEngine.status` again. */
    onChanged: (cb: (change: { profileId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: { profileId?: string }) => cb(change)
      ipcRenderer.on('netEngine:changed', handler)
      return () => ipcRenderer.removeListener('netEngine:changed', handler)
    },
    /** One computer's status changed (`status` absent: its pairing went away). */
    onComputerStatus: (cb: (change: ComputerStatusChange) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: ComputerStatusChange) => cb(change)
      ipcRenderer.on('netEngine:computerStatus', handler)
      return () => ipcRenderer.removeListener('netEngine:computerStatus', handler)
    },
    /** A `mousse://pair` link reached Mousse: take it with `takePairLink`. */
    onPairLink: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('netEngine:pairLink', handler)
      return () => ipcRenderer.removeListener('netEngine:pairLink', handler)
    },
    /** The `mousse://pair` link waiting for a window, once (null when none). */
    takePairLink: (): Promise<string | null> => invoke('netEngine:takePairLink'),
    /** This window's Add a device shows (or stopped showing) an invitation: no notification for its asks. */
    inviteShown: (profileId: string, invitation: string, shown: boolean): void =>
      ipcRenderer.send('netEngine:inviteShown', { profileId, invitation, shown }),
    /** A notification about a device asking in was clicked: open that profile's Active invites at that request. */
    onOpenInviteAsk: (cb: (target: { profileId: string; invitation: string; request: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, target: { profileId: string; invitation: string; request: string }) =>
        cb(target)
      ipcRenderer.on('netEngine:openInviteAsk', handler)
      return () => ipcRenderer.removeListener('netEngine:openInviteAsk', handler)
    }
  },
  /** "What's new" after an update (src/main/changelog/whatsNew.ts): the versions to show once, then never again. */
  whatsNew: {
    get: (): Promise<WhatsNewState | null> => invoke(WHATS_NEW_IPC.get),
    dismiss: (): Promise<void> => invoke(WHATS_NEW_IPC.dismiss)
  },
  /** In-app updates from GitHub Releases (src/main/updates). */
  updates: {
    getState: (): Promise<UpdateState> => invoke(UPDATE_IPC.getState),
    check: (): Promise<UpdateState> => invoke(UPDATE_IPC.check),
    download: (): Promise<UpdateState> => invoke(UPDATE_IPC.download),
    install: (): Promise<UpdateState> => invoke(UPDATE_IPC.install),
    /** The turns a restart of this computer stops, in every profile; null when the service can't say. */
    runningTurns: (): Promise<number | null> => invoke(UPDATE_IPC.runningTurns),
    setChannel: (channel: UpdateChannel): Promise<UpdateState> => invoke(UPDATE_IPC.setChannel, channel),
    onState: (cb: (state: UpdateState) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, state: UpdateState) => cb(state)
      ipcRenderer.on(UPDATE_IPC.state, handler)
      return () => ipcRenderer.removeListener(UPDATE_IPC.state, handler)
    },
    /** Another computer is updating this one: its countdown (null when none). */
    remoteToast: (): Promise<RemoteUpdateToast | null> => invoke(REMOTE_UPDATE_IPC.get),
    onRemoteToast: (cb: (toast: RemoteUpdateToast | null) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, toast: RemoteUpdateToast | null) => cb(toast)
      ipcRenderer.on(REMOTE_UPDATE_IPC.toast, handler)
      return () => ipcRenderer.removeListener(REMOTE_UPDATE_IPC.toast, handler)
    },
    cancelRemote: (job: string): Promise<void> => invoke(REMOTE_UPDATE_IPC.cancel, job),
    /** Update everywhere of a profile changed: read `updates.rollout.get` again. */
    onRolloutChanged: (cb: (change: { profileId?: string }) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, change: { profileId?: string }) => cb(change)
      ipcRenderer.on('updates:rollout-changed', handler)
      return () => ipcRenderer.removeListener('updates:rollout-changed', handler)
    }
  },

  profiles: {
    list: (): Promise<{ defaultProfileId: string; profiles: ProfilePublicDto[] }> =>
      invoke('profiles:list'),
    status: (): Promise<{ defaultProfileId: string; activeCount: number; binding: { profileId: string; epoch: number } | null }> =>
      invoke('profiles:status'),
    bind: (profile: string): Promise<{ profile: ProfilePublicDto; epoch: number }> =>
      invoke('profiles:bind', profile),
    create: (input: ProfileCreateInput): Promise<{ profile: ProfilePublicDto }> =>
      invoke('profiles:create', input),
    update: (profileId: string, expectedRevision: number, patch: ProfileUpdateInput): Promise<{ profile: ProfilePublicDto }> =>
      invoke('profiles:update', { profileId, expectedRevision, ...patch }),
    archive: (profileId: string, expectedRevision: number): Promise<{ profile: ProfilePublicDto }> =>
      invoke('profiles:archive', { profileId, expectedRevision }),
    restore: (profileId: string, expectedRevision: number): Promise<{ profile: ProfilePublicDto }> =>
      invoke('profiles:restore', { profileId, expectedRevision }),
    removePreview: (profileId: string): Promise<unknown> =>
      invoke('profiles:removePreview', profileId),
    remove: (profileId: string, expectedRevision: number): Promise<unknown> =>
      invoke('profiles:remove', { profileId, expectedRevision })
  },
  clipboard: {
    showCopyMenu: (x: number, y: number, text: string): Promise<void> =>
      invoke('clipboard:showCopyMenu', x, y, text),
    /** Puts a picture, as PNG bytes, on the clipboard as an image that other apps paste. */
    writeImage: (png: Uint8Array): Promise<void> => invoke('clipboard:writeImage', png),
    /**
     * The original of a picture pasted as a bitmap: its own file (name and bytes) or its JPEG bytes (no name), when
     * the clipboard carries them; null when it holds only the bitmap.
     */
    originalImage: (): Promise<{ name: string; type: string; data: Uint8Array } | null> => invoke('clipboard:originalImage')
  },
  zoom: {
    /** A page the window draws (a browser without a window) has the keyboard, or no longer: its zoom keys are its own then. */
    pageKeyboard: (on: boolean): Promise<void> => invoke('zoom:pageKeyboard', on === true)
  },
  dialog: {
    /** Native open-file dialog; resolves to the chosen absolute path, or null when cancelled. */
    pickExecutable: (options?: { title?: string; defaultPath?: string }): Promise<string | null> =>
      invoke('dialog:pickExecutable', options ?? {}),
    /** Native folder picker; resolves to the chosen absolute path, or null when cancelled. */
    pickFolder: (options?: { title?: string; buttonLabel?: string }): Promise<string | null> =>
      invoke('dialog:pickFolder', options ?? {})
  },
  meetings: {
    active: (): Promise<boolean> => invoke('meetings:active'),
    onActiveChanged: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('meetings:activeChanged', handler)
      return () => ipcRenderer.removeListener('meetings:activeChanged', handler)
    },
    systemAudioAvailability: (hasOutput?: boolean): Promise<SystemAudioAvailability> =>
      invoke('meetings:systemAudioAvailability', hasOutput),
    disarmComputerAudio: (id: string): Promise<void> => invoke('meetings:disarmComputerAudio', id),
    start: (profileId: string, token: number, sources: MeetingSource[]): Promise<MeetingRecord> =>
      invoke('meetings:start', profileId, token, sources),
    append: (profileId: string, id: string, segment: MeetingSegment): Promise<{ ok: true }> =>
      invoke('meetings:append', profileId, id, segment),
    pause: (profileId: string, id: string): Promise<MeetingRecord> => invoke('meetings:pause', profileId, id),
    resume: (profileId: string, id: string, captureComputerAudio = true): Promise<MeetingRecord> =>
      invoke('meetings:resume', profileId, id, captureComputerAudio),
    transcribe: (profileId: string, id: string): Promise<MeetingRecord> => invoke('meetings:transcribe', profileId, id),
    interrupt: (profileId: string, id: string): Promise<MeetingRecord> => invoke('meetings:interrupt', profileId, id),
    finish: (profileId: string, id: string): Promise<MeetingRecord> => invoke('meetings:finish', profileId, id),
    get: (profileId: string, id: string): Promise<MeetingDetail> => invoke('meetings:get', profileId, id),
    list: (profileId: string): Promise<MeetingRecord[]> => invoke('meetings:list', profileId),
    appendAudio: (profileId: string, id: string, index: number, chunk: MeetingAudioChunk): Promise<{ ok: true }> =>
      invoke('meetings:appendAudio', profileId, id, index, chunk),
    readAudio: (profileId: string, id: string, index: number): Promise<MeetingAudioChunk> =>
      invoke('meetings:readAudio', profileId, id, index),
    deleteAudio: (profileId: string, id: string, index: number): Promise<{ ok: true }> =>
      invoke('meetings:deleteAudio', profileId, id, index)
  },
  pill: {
    shortcutStatus: (): Promise<PillShortcutStatus> => invoke('pill:shortcutStatus'),
    onShortcutStatusChanged: (cb: (status: PillShortcutStatus) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, status: PillShortcutStatus) => cb(status)
      ipcRenderer.on('pill:shortcutStatusChanged', handler)
      return () => ipcRenderer.removeListener('pill:shortcutStatusChanged', handler)
    },
    onAction: (cb: (action: PillAction) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, action: PillAction) => cb(action)
      ipcRenderer.on('pill:action', handler)
      return () => ipcRenderer.removeListener('pill:action', handler)
    },
    resize: (size: PillSizeRequest): Promise<PillContentBounds> => invoke('pill:resize', size),
    /**
     * Main moves the window with the pointer from `dragStart` until `dragEnd`, which returns the window as placed. The
     * pointer is the event's screen point (`screenX`, `screenY`).
     */
    dragStart: (pointer: { x: number; y: number }): Promise<void> => invoke('pill:dragStart', pointer),
    dragMove: (pointer: { x: number; y: number }): Promise<void> => invoke('pill:dragMove', pointer),
    dragEnd: (): Promise<PillContentBounds> => invoke('pill:dragEnd'),
    /** The window's frame changed under the page (a drag at a screen's edge, a display change): where the bead is now. */
    onFrame: (cb: (frame: PillContentBounds) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, frame: PillContentBounds) => cb(frame)
      ipcRenderer.on('pill:frame', handler)
      return () => ipcRenderer.removeListener('pill:frame', handler)
    },
    /** What the page draws, in its CSS pixels: on Windows and Linux the window takes clicks only there. */
    setShape: (rects: PillShapeRect[]): Promise<void> => invoke('pill:setShape', rects),
    /** macOS: clicks go through the window while the pointer is off what the page draws. */
    setPointerThrough: (through: boolean): Promise<void> => invoke('pill:setPointerThrough', through),
    focusForTyping: (typing: boolean): Promise<boolean> => invoke('pill:focusForTyping', typing),
    deliverText: (text: string): Promise<PasteResult> => invoke('pill:deliverText', text),
    undoDelivery: (): Promise<UndoResult> => invoke('pill:undoDelivery'),
    /** Available when delivery reports the Accessibility settings link. Returns false off macOS. */
    openInputPermissionSettings: (): Promise<boolean> => invoke('pill:openInputPermissionSettings'),
    openThread: (threadId: string): Promise<void> => invoke('pill:openThread', threadId),
    setCurrentThread: (threadId: string | null): Promise<void> => invoke('pill:setCurrentThread', threadId),
    /** Voice chat talks in this bot's chat: main forwards its chat rows and its home thread's reply (null: none). */
    followBot: (target: { botId: string; homeThreadId?: string } | null): Promise<void> => invoke('pill:followBot', target),
    /** Opens the bot's chat in the main window. */
    openBot: (botId: string): Promise<void> => invoke('pill:openBot', botId),
    hide: (): Promise<void> => invoke('pill:hide'),
    onHideRefused: (cb: (message: string) => void): (() => void) => {
      const handler = (_event: Electron.IpcRendererEvent, message: string) => cb(message)
      ipcRenderer.on('pill:hideRefused', handler)
      return () => ipcRenderer.removeListener('pill:hideRefused', handler)
    },
    openMousse: (): Promise<void> => invoke('pill:openMousse'),
    quit: (): Promise<void> => invoke('pill:quit')
  },
  window: {
    resizeStart: (edge: WindowResizeEdge, pointerId: number): Promise<boolean> => invoke('window:resizeStart', edge, pointerId),
    resizeMove: (pointerId: number): Promise<void> => invoke('window:resizeMove', pointerId),
    resizeEnd: (pointerId: number): Promise<void> => invoke('window:resizeEnd', pointerId),
    minimize: (): Promise<void> => invoke('window:minimize'),
    maximize: (): Promise<void> => invoke('window:maximize'),
    dragStart: (point: { screenX: number; screenY: number }): Promise<void> =>
      invoke('window:dragStart', point),
    dragMove: (point: { screenX: number; screenY: number }): Promise<void> =>
      invoke('window:dragMove', point),
    dragEnd: (): Promise<void> => invoke('window:dragEnd'),
    close: (): Promise<void> => invoke('window:close'),
    isMaximized: (): Promise<boolean> => invoke('window:isMaximized'),
    syncBackground: (): Promise<boolean> => invoke('window:syncBackground'),
    focusMain: (): Promise<void> => invoke('window:focusMain'),
    /** A file shows full screen (`on`) or no longer: the window fills the display meanwhile, then is as it was. */
    fileFullScreen: (on: boolean): Promise<void> => invoke('window:fileFullScreen', on === true),
    /** Full screen ended outside the page (the system's control, Escape in a sandboxed frame): the file stops showing so. */
    onFileFullScreenExit: (cb: () => void): (() => void) => {
      const handler = () => cb()
      ipcRenderer.on('window:file-full-screen-exit', handler)
      return () => ipcRenderer.removeListener('window:file-full-screen-exit', handler)
    },
    onMaximizedChange: (cb: (maximized: boolean) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, maximized: boolean) => cb(maximized)
      ipcRenderer.on('window:maximized-changed', handler)
      return () => ipcRenderer.removeListener('window:maximized-changed', handler)
    },
    onFocusChanged: (cb: (focused: boolean) => void): (() => void) => {
      const handler = (_: Electron.IpcRendererEvent, focused: boolean) => cb(focused)
      ipcRenderer.on('window:focus-changed', handler)
      return () => ipcRenderer.removeListener('window:focus-changed', handler)
    }
  }
}

contextBridge.exposeInMainWorld('mousse', api)

// This window's renderer memory, for the profiler, read only when main asks (the profiler is on, or a profiler tool
// asked): JS heap, Blink memory, private memory, the resource cache, decoded images and canvases, and with `detail`
// the window's DOM and counters. No
// timer runs here, nothing is read per frame, and no GPU work is done.
{
  const mb = (bytes: number): number => Math.round((bytes / 1048576) * 10) / 10
  const detailCounters = (heap: { usedHeapSize: number; totalHeapSize: number }, imagesKb: number | undefined, webgl: number) => {
    let decoded = 0
    const images = document.images
    for (const image of Array.from(images)) if (image.complete) decoded += image.naturalWidth * image.naturalHeight * 4
    const canvases = Array.from(document.querySelectorAll('canvas'))
    let canvasBytes = 0
    for (const canvas of canvases) canvasBytes += canvas.width * canvas.height * 4
    let own: ReturnType<NonNullable<typeof windowCountersProvider>> = {}
    try { own = windowCountersProvider?.() ?? {} } catch { /* the window's code failed: its counters are left out */ }
    return {
      domNodes: document.getElementsByTagName('*').length,
      mountedTurns: own.mountedTurns ?? 0,
      mountedRows: own.mountedRows ?? 0,
      images: images.length,
      imagesDecodedMbEstimated: mb(decoded),
      ...(imagesKb !== undefined ? { imageCacheMb: Math.round((imagesKb / 1024) * 10) / 10 } : {}),
      canvases: canvases.length,
      canvasMbEstimated: mb(canvasBytes),
      webglContexts: webgl,
      jsHeapUsedMb: Math.round((heap.usedHeapSize / 1024) * 10) / 10,
      jsHeapTotalMb: Math.round((heap.totalHeapSize / 1024) * 10) / 10,
      caches: own.caches ?? {}
    }
  }
  ipcRenderer.on('diagnostics:collectMemory', (_event, request: { requestId?: unknown; detail?: unknown } | null) => {
    void (async () => {
      try {
        const heap = process.getHeapStatistics()
        let privateKb: number | undefined
        try { privateKb = (await process.getProcessMemoryInfo()).private } catch { /* not offered */ }
        let imagesKb: number | undefined
        let resourcesKb: number | undefined
        try {
          const usage = webFrame.getResourceUsage()
          imagesKb = Math.round(usage.images.size / 1024)
          resourcesKb = Math.round((usage.images.size + usage.scripts.size + usage.cssStyleSheets.size + usage.xslStyleSheets.size + usage.fonts.size + usage.other.size) / 1024)
        } catch { /* not offered */ }
        // Blink's own memory (DOM, layout, styles): what it allocated, and what it holds from the OS.
        let blink: { allocated: number; total: number } | undefined
        try { blink = process.getBlinkMemoryInfo() } catch { /* not offered */ }
        const webglRaw = Number(document.documentElement?.dataset.mousseWebglContexts ?? 0)
        const webgl = Number.isFinite(webglRaw) ? webglRaw : 0
        ipcRenderer.send('diagnostics:windowMemory', {
          requestId: typeof request?.requestId === 'string' ? request.requestId : undefined,
          usedHeapKb: heap.usedHeapSize,
          totalHeapKb: heap.totalHeapSize,
          privateKb,
          imagesKb,
          resourcesKb,
          ...(blink ? { blinkUsedKb: blink.allocated, blinkTotalKb: blink.total } : {}),
          canvases: document.querySelectorAll('canvas').length,
          webglContexts: webgl,
          ...(request?.detail === true ? { counters: detailCounters(heap, imagesKb, webgl) } : {})
        })
      } catch {
        // Not offered in this renderer.
      }
    })()
  })
}

export type MousseAPI = typeof api
