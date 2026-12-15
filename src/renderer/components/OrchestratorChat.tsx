import type { ComposerKeyHint } from './PastedKeyHint'
import { DEFAULT_SECRET_KEEP } from '../../shared/secretRequests'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { create, useStore } from 'zustand'
import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useVoiceChat } from '../voice/useVoiceChat'
import type { VoiceSendOptions } from '../voice/voiceTarget'
import { stopThreadNow } from '../lib/stopThread'
import type { UIMessage } from 'ai'
import { ChevronDown, ChevronUp } from '../lib/icons'
import { EmptyThreadAddProject, offersAddProject } from './EmptyThreadAddProject'
import { ChatWallpaper } from './ChatWallpaper'
import { AmbientGlow } from './AmbientGlow'
import { EmptyThreadHeading } from './EmptyThreadHeading'
import { endWarmEmptyView, warmEmptyViewOf } from '../lib/warmHandover'
import { emptyThreadHeadline } from '../utils/emptyThreadHeadline'
import { normalizeContextSettings, type ContextSettings, type LlmProviderOption } from '../../shared/settings'
import type {
  BrowserElementAttachment,
  ChatImageAttachment,
  ChatMessage,
  ChatMode,
  ContextUsageSnapshot,
  OrchestratorSteerResult,
  Project,
  QueuedMessage,
  SendExpectation,
  SkillChatMode,
  Thread
} from '../../shared/types'
import { DEFAULT_CHAT_MODE } from '../../shared/types'
import { fileWorkspaceScope } from '../stores/filesStore'
import { useThreadBrowserStore } from '../stores/threadBrowserStore'
import { ThreadBrowserPreview } from './browser/ThreadBrowserView'
import { DEFAULT_PERMISSION_MODE, normalizePermissionMode, permissionCeilingOf, type PermissionMode } from '../../shared/permissionMode'
import { removeInlineSkillToken, type ComposerSkill } from '../../shared/composerCommands'
import { runSlashCommand, type SlashCommandEnv } from '../lib/slashCommands'
import type { SkillDescriptor } from '../../shared/integrations'
import { isThreadActivityActive, isTurnActivePhase, isTurnStoppable, type TurnPhase } from '../../shared/types'
import { threadPaneStore } from '../stores/threadPaneStore'
import { deletedThreadIds, useAppStore, withoutLandedCopies, type AppState } from '../stores/appStore'
import { useCommand } from '../commands/commandRegistry'
import {
  ChatComposer,
  type AttachedFile,
  type VoiceMessage,
  attachedFileName,
  buildComposerMessageContent
} from './ChatComposer'
import { MMS_PROTOCOL_MAX_TEXT_LENGTH } from '../../mms/protocol/types'
import { attachedFilesIn, formatAttachedFilesMarker } from '../../shared/attachedFilesMarker'
import { QUEUE_DRAFT_MOVED_NOTICE, sameQueuedSend, useThreadQueue, type RecoveredQueueDraft } from '../hooks/useThreadQueue'
import { turnTakesSteer, withSteersOnTheWay } from '../lib/steersOnTheWay'
import { nextSteerableQueueItem } from '../lib/queuedContent'
import { lostImagesLine, restoreQueuedDraft } from '../lib/queuedDraftRecovery'
import { historyTokens as historyTokensOf } from '../lib/promptCache'
import { cachedContextUsage, contextUsageKey, rememberContextUsage } from '../lib/threadContextUsage'
import {
  APPROVAL_COMPOSER_PLACEHOLDER,
  ComposerQuestionModal,
  QUESTION_COMPOSER_PLACEHOLDER,
  answerNoticeTone,
  answerStillWaits,
  describeAnswerOutcome,
  questionComposerSendLabel,
  type QuestionCardHandle
} from './ComposerQuestionModal'
import { filesToImagePayloads, isImageMimeType } from '../utils/imageAttachments'
import { adoptStagedFiles, composerFilePaths, discardComposerCopies, prestageImages, withMovedFilePaths, MESSAGE_TOO_LONG, REMOTE_ANSWER_FILES, REMOTE_PASTE_TOO_LONG } from '../lib/composerFilePaths'
import { threadFilesHaveVideo } from '../../shared/bridge/threadFiles'
import { remoteThreadFiles } from '../lib/remoteThreadFiles'
import { admitAttachments, preparedSend, routedFileName, routedFilePayloads, routedFiles } from '../lib/attachmentPreparation'
import { sameSentMessage, withSentFileNames } from '../lib/routedSendContent'
import { useAttachmentPreparation } from '../hooks/useAttachmentPreparation'
import { parseUserMessageContent } from '../utils/messageAttachments'
import { MousseAgentChatShell } from '../chat/components/MousseAgentChatShell'
import { createTurnActions, type TurnActions } from '../chat/components/agent-elements/turn-actions'
import { countRender } from '../chat/components/agent-elements/render-counts'
import { SubagentParentBar } from './SubagentParentBar'
import { findSubagentEntry, isSubagentStartingOptimistically } from './subagentStatus'
import { useSubagents } from '../hooks/useSubagents'
import { useBackgroundWork } from '../hooks/useBackgroundWork'
import { BackgroundWorkRow } from './BackgroundWorkRow'
import { hasStoppableWork } from '../../shared/backgroundWork'
import { openAutomationRuns } from './automations/inbox/inboxStore'
import { NativeSubagentPage } from './NativeSubagentPage'
import { isRunningSubagent, isWorkingSubagent } from '../../shared/subagents'
import { stopAllSubagents } from './sideCard/lineageLogic'
import { RemoteSubagentNotice } from './RemoteSubagentNotice'
import { isWatchOnlyThread, NativeHelperNotice } from './NativeHelperNotice'
import { ThreadMoveBanner } from './providers/MoveProviderDialog'
import { mousseToUIMessages, chatStatusFromTurn, reuseUIMessages } from '../chat/adapters/mousseToUI'
import { useTurnSenders } from '../hooks/useTurnSenders'
import { usePermissionRequests } from '../hooks/usePermissionRequests'
import { usePendingQuestions } from '../hooks/usePendingQuestions'
import { isWaitingPermissionRequest } from '../chat/components/agent-elements/tools/permission-request'
import { showQuote, usePendingRequestFocus } from '../stores/chatNavigationStore'
import { clearSentReply, composerReplyFor, replyOpening, restoreUnsentReply, setComposerReply, useComposerReply, withReplyQuote, type ComposerReply } from '../lib/composerReply'
import { ApprovalNotice, DENY_AND_SEND_LABEL } from './ApprovalNotice'
import {
  findQuickActionCardForApproval,
  questionAnswerThreadId,
  type QuickActionApproval,
} from '../chat/components/agent-elements/tools/quick-action-approval'
import '../chat/components/agent-elements/agent-ui.css'
import type { NodeId } from '../../shared/net'
import { isQualifiedId, parseQualifiedId, qualifyId } from '../../shared/threadRef'
import { composerCreatesThread, prepareComposerThread } from '../lib/createComposerThread'
import { openingThreadForSend, saveThreadModel, storeSavedModel, turnIncognitoOffHere, turnIncognitoOn, waitForThreadModelSave } from '../lib/threadActions'
import { prepareRemoteChat, takeRemoteChat } from '../lib/remoteChatPreparation'
import { boundSendRefusal, errorCodeOf, needsSetup, sameModel, sendIsFirst, setupRefusalCause, setupRefusalLine, type ThreadSetup } from '../lib/threadSetup'
import { openRemoteProject, referenceRefusal, remoteErrorMessage, remotePermissionCeiling, remotePermissionView, workspaceOnDevice } from '../lib/remoteComputers'
import { UNKNOWN_COMPUTER_NAME, useComputer, useSelfNode } from '../lib/computers'
import { useBotsStore } from '../stores/botsStore'
import { threadTaggableBots } from '../lib/composerBotChips'
import { retryComputerProjects, useComputerProjects } from '../lib/computerProjects'
import { useRunOnDevices } from '../hooks/useRunOnDevices'
import { readComputerModels, useComputerComposerOptions } from '../lib/computerModels'
import { localProjectsOf } from '../hooks/useLocalProjects'
import { localDeviceName, runOnLabel } from './sideCard/deviceMenu'
import { ComputerNotice, composerFailure, type ComposerFailure } from './ComputerNotice'
import { ThreadComputerBar } from './ThreadComputerBar'
import { ThreadOpeningView, useOpenFailedShown, useThreadLoadingShown } from './ThreadOpening'
import { ThreadStartedByBar } from './ThreadStartedByBar'
import { ThreadModeBar } from './ThreadModeBar'
import { EarlierMessagesBar, loadEarlierPage } from './EarlierMessagesBar'
import { forgetMessageImageRequests, hydrateMessageImages, imagesNotSentLine, missingImages, withAllImageBytes } from '../lib/messageImages'
import { isOutcomeUncertain, nextChanceOn, settleUncertainSend } from '../lib/uncertainSend'
import { SendRetryIds, type SendRetry } from '../lib/sendRetryIds'
import { composerAutoModel, composerSelection, DEVICE_SCOPE, onProviderListingsChanged, operationOutcome, pickerListsModel, pickerIdFor, pickerProviders, projectScope, remoteComposerSelection, useProviderSnapshots, type PickerSelection } from '../lib/providerSnapshots'
import { providerRollbackAction } from '../lib/providerRollback'
import { lastTurnFailedFixably, remoteRollbackCalls, remoteRollbackSnapshot } from '../lib/remoteProviderRollback'
import { compactNowFailureLine, errorText, isRequestTimeout, readableError, sendErrorLine } from '../lib/errorText'
import { openProvidersOf, openSettingsSection } from '../lib/settingsNavigation'
import { showToast } from './ui/Toast'
import { editablePrompt, PromptUndoNotice } from './PromptUndoControls'
import { invalidateThreadActionHistory, readThreadActionHistory } from '../utils/threadActionHistory'
import { pendingChangesDetails, type PendingChangesDetails } from '../../shared/workspace'
import { PendingChangesNotice } from './PendingChangesNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource } from './ComposerNotice'
import { ComputerUseSetupCard } from './ComputerUseSetupCard'
import { ServiceLostNotice } from './ServiceLostNotice'
import { PausedRunNotice } from '../chat/components/PausedRunNotice'
import { ChainHoldNotice } from '../chat/components/ChainHoldNotice'
import { SetupFailureNotice } from '../chat/components/SetupFailureNotice'
import { ArchiveKeptNotice } from '../chat/components/ArchiveKeptNotice'
import { CommandInfoNotice, GoalNotice } from '../chat/components/GoalNotice'
import { composerThreadActions } from '../lib/composerThreadActions'
import { addPendingThreadRow, afterNextPaint, claimPendingThreadRow, dropPendingThreadRows, holdNewChat, isPendingRowId, pendingThreadRow, typedAfterSend, type PendingThreadRow } from '../lib/pendingThreadRows'
import { newThreadPickFor } from '../lib/newThreadPicks'
import { type ComposerWorkspace, composerWorkspaceFor, isComposerWorkspaceLocked, workspaceOnOtherComputer, isNewEmptyThread, isOtherComputersThread, isWorkspacePending, newThreadWorktree, rememberedChoiceOf, withoutPicks, workspaceWithExpiry, workspaceWithProject } from '../lib/newThread'
import { AddRemoteProjectDialog, ComposerProjectPicker, ComposerThreadSettings, IncognitoToggle, type ComposerDeviceProps } from './ComposerWorkspaceToolbar'
import { INCOGNITO_COMPOSER_PLACEHOLDER, useIncognitoSupport } from '../lib/incognitoList'
import { isIncognitoThread, onIncognitoGone } from '../lib/incognitoIds'
import { composerIdOf, composerKeyOf, tabsKeyOf } from '../lib/composerKey'
import { addTargets, draftProjectPlaces, HERE } from '../lib/addToMachine'
import { groupProjects, newThreadCheckout, withProjectReplyOrigin } from '../lib/projectGroups'
import { AddToMachineDialog } from './AddToMachineDialog'
import { extractChatReferences, type ChatReference } from '../../shared/chatReferences'
import { resolveChatReference, resolveChatReferences } from '../utils/chatLinks'
import { threadRefusal } from '../lib/threadReference'
import { isLocalOnlyThread, isSubagentThread } from '../../shared/threadLineage'
import { pickedSelection, pickerModelId } from '../../shared/modelSelection'
import '../styles/compact-composer.css'
import { CHAT_TOOL_RENDERERS } from './automations/inbox/ChatDraftCard'
import { SecretRequestActionsContext, useSecretRequestsElsewhere, withSecretRequests, type SecretRequestActions } from './secrets/secretRequestPart'
import { SecretCardsElsewhereContext, SecretRequestRow } from './secrets/SecretRequestRow'
import { usePendingSecretRequests } from '../hooks/usePendingSecretRequests'
import { createSecretsClient } from '../services/secretsClient'
import { SecformCard, type SecformAudienceOption } from './secrets/SecformCard'
import { SecretSharesContext, useSecretShares } from './secrets/SecretShareChip'
import type { SecformField } from '../../shared/secform'

/** The chat's custom tool rows: drafts and run reports, and a secret request's row (#595). */
const THREAD_TOOL_RENDERERS = { ...CHAT_TOOL_RENDERERS, secret_request: SecretRequestRow }

/** A steer whose request got no answer: it may have reached the reply, so it is not sent again. */
export const STEER_UNCONFIRMED = 'The steer was not confirmed. Checking whether it reached the reply…'
/** The running turn could not take the steer: it was queued at the end instead. */
export const STEER_QUEUED = 'The reply could not take that steer, so it was queued instead.'
/** Send now on a steer's queued message (another computer's older Mousse) got no answer. */
export const STEER_SEND_NOW_UNCONFIRMED = 'The steer was not confirmed. If it did not reach the reply, it waits in the queue.'
/** That steer did not arrive: its text is back in the composer. */
export const STEER_NOT_ARRIVED = 'The steer did not reach the reply, so it is back in the composer.'
/** Send's tooltip while a first message waits for the profile's permission mode to be read (`modeUnread`). */
export const MODE_UNREAD_SEND_TITLE = 'Waiting for your settings to load'
/** How long after a failed read of the profile's settings it is tried again. */
const DEFAULT_MODE_RETRY_MS = 2000

/** Before the first measurement arrives: no capacity, so the composer shows no ring. */
const EMPTY_CONTEXT_USAGE: ContextUsageSnapshot = {
  percent: 0,
  used: 0,
  limit: 0,
  modelName: null,
  source: 'estimated',
  categories: []
}

/** Stable empty list — `?? []` in a Zustand selector causes infinite re-renders. */
const EMPTY_BROWSER_ELEMENTS: BrowserElementAttachment[] = []
const EMPTY_REFERENCES: ChatReference[] = []
const NO_ATTACHED_FILES: AttachedFile[] = []
const NO_SKILLS: ComposerSkill[] = []
const NO_VOICE_MESSAGES: VoiceMessage[] = []

/** Composer media (files/voice) cannot go in the persisted workspace store — File/Blob + object URLs. */
type ComposerMediaDraft = { files: AttachedFile[]; voice: VoiceMessage[] }
const EMPTY_COMPOSER_MEDIA: ComposerMediaDraft = { files: [], voice: [] }

/** Counts visits to chats, to tell voice chat's conversations apart (`chatVisit`). */
let chatVisits = 0

function composerMediaKey(threadId: string | null): string {
  return threadId ?? '__blank__'
}

function releaseComposerMediaUrls(media: ComposerMediaDraft): void {
  media.files.forEach((file) => {
    if (file.previewUrl) URL.revokeObjectURL(file.previewUrl)
  })
  media.voice.forEach((voice) => URL.revokeObjectURL(voice.url))
}

/** One picker selection as a comparable string. */
function selectionKey(selection: { instanceId?: string; llmProvider: string; pickerId: string }): string {
  return `${selection.instanceId ?? ''}\u0000${selection.llmProvider}\u0000${selection.pickerId}`
}

/**
 * The model catalogue to keep after a read: the current one when the read returned the same providers
 * and models, so a repeated read does not hand the picker a new list.
 */
function keepCatalog(current: LlmProviderOption[], next: LlmProviderOption[]): LlmProviderOption[] {
  return JSON.stringify(current) === JSON.stringify(next) ? current : next
}

/**
 * A turn's phase as the chat reads it: thinking, a tool and finalizing are the same running reply as streaming (the
 * same chat status, active and stoppable alike). Only the line under Working tells them apart.
 */
function chatTurnPhase(phase: TurnPhase | undefined): TurnPhase | undefined {
  return phase === 'thinking' || phase === 'tool_running' || phase === 'finalizing' ? 'streaming' : phase
}

/**
 * A new chat's first message as shown in the transcript from the click on Send, before its thread is made: its id and
 * the click's time, which its turn's Working time counts from. `taken` once the send paints it as its own.
 */
type ShownFirstPrompt = { id: string; at: string; taken: boolean }
type SteerRetry = SendRetry<string> & { signature: string }

/** A retry belongs to the original message even when the visible turn changes. */
async function sendSignature(profileId: string, threadId: string | null, content: string, mode: ChatMode, images: ChatImageAttachment[] | undefined, steer?: boolean, files?: ReadonlyArray<{ name: string; data: string }>): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify({ profileId, threadId, content, mode, images, steer, ...(files?.length ? { files } : {}) }))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** A saved prompt appeared for this send, beyond any that just replaced an earlier send's preview. */
function startedAsPrompt(
  messages: readonly ChatMessage[],
  previous: readonly ChatMessage[],
  seenBefore: ReadonlySet<string>,
  content: string,
  ownPreviewId?: string | null
): boolean {
  const arrived: ChatMessage[] = []
  // New rows come last: read back to the first one that was already there.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (seenBefore.has(message.id)) break
    if (message.role === 'user' && !message.id.startsWith('optimistic:') &&
      !previous.some((row) => row.id === message.id)) arrived.push(message)
  }
  if (!arrived.length) return false
  arrived.reverse()
  let earlierCopies = previous.filter((row) =>
    row.id !== ownPreviewId && row.id.startsWith('optimistic:') && seenBefore.has(row.id) && !messages.some((message) => message.id === row.id)
  )
  for (const message of arrived) {
    if (earlierCopies.length) {
      const remaining = withoutLandedCopies(earlierCopies, [message])
      if (remaining.length < earlierCopies.length) {
        earlierCopies = remaining
        continue
      }
    }
    if (sameSentMessage(content, message.content)) return true
  }
  return false
}

/** Why Continue cannot go out now, said on the "Run interrupted" notice; undefined when it can. */
function withoutFirstSend(sends: ReadonlyMap<string, PermissionMode>, id: string): ReadonlyMap<string, PermissionMode> {
  const next = new Map(sends)
  next.delete(id)
  return next
}

function continueUnready(busy: boolean): string | undefined {
  if (busy) return 'Another run is starting. Try again when it has.'
  if (!useAppStore.getState().workspaceReady) return 'Mousse is still starting. Try again in a moment.'
  return undefined
}

// With no live turn, Stop can still end background work. Keep it pending across pane switches.
const useActivityStops = create<readonly string[]>(() => [])

export function OrchestratorChat({ sideThreadId, fork = false, beforeTurns }: {
  sideThreadId?: string
  fork?: boolean
  beforeTurns?: ReactNode
} = {}) {
  const sidePanel = sideThreadId !== undefined
  const pane = useMemo(() => sideThreadId ? threadPaneStore(sideThreadId, fork) : useAppStore, [sideThreadId, fork])
  const usePane = <T,>(select: (state: AppState) => T): T => useStore(pane, select)
  countRender('OrchestratorChat')
  const messages = usePane((s) => s.messages)
  const loading = usePane((s) => s.loading)
  const transcriptPending = usePane((s) => s.transcriptPending)
  // A thread whose transcript could not be read says so (ThreadOpeningView) rather than looking like a new thread.
  const mainOpenFailed = useOpenFailedShown()
  const openFailed = !sidePanel && mainOpenFailed
  // A thread still loading shows the composer's connecting dots, as while the app connects to its service.
  const mainThreadLoading = useThreadLoadingShown()
  const threadLoading = sidePanel ? transcriptPending : mainThreadLoading
  const setLoading = usePane((s) => s.setLoading)
  const chatMode = usePane((s) => s.chatMode)
  const activeThreadId = usePane((s) => s.activeThreadId)
  const profileId = usePane((s) => s.profileId)
  const profileReady = usePane((s) => s.profileReady)
  const workspaceReady = usePane((s) => s.workspaceReady)
  // The turn as the chat reads it: its phase, with the running ones as one (`chatTurnPhase`), and its run. Its step,
  // times and the running phase change all through a reply; only the line under Working shows them
  // (MousseAgentChatShell's progress provider), so they do not render the chat.
  const turnPhase = usePane((s) => (s.activeThreadId ? chatTurnPhase(s.turnStates[s.activeThreadId]?.phase) : undefined))
  const turnRunId = usePane((s) => (s.activeThreadId ? s.turnStates[s.activeThreadId]?.turnId : undefined))
  const turnState = useMemo(
    () => (turnPhase === undefined ? undefined : { phase: turnPhase, turnId: turnRunId ?? null }),
    [turnPhase, turnRunId]
  )
  // Subscribe only to the selected thread's activity — the full map used to
  // re-render the chat on every background thread's activity tick. With a turn state, the chat reads only whether
  // it is active, so Working and Waiting are one.
  const activeThreadActivity = usePane((s) => {
    if (!s.activeThreadId) return undefined
    const activity = s.threadActivity[s.activeThreadId]
    return s.turnStates[s.activeThreadId] && isThreadActivityActive(activity) ? 'processing' : activity
  })
  const activeThreadModelOverride = usePane((s) =>
    s.threads.find((thread) => thread.id === s.activeThreadId)?.modelOverride
  )
  const activeThread = usePane((s) =>
    s.threads.find((thread) => thread.id === s.activeThreadId)
  )
  // If the open thread is a subagent listed under any parent in Nest (local by id, or remote by ref), recognise it
  // immediately on click — even before threads:updated or its first turn-state lands.
  // Select only the entry for the open thread (never the whole `subagentsByParent` map) so updates to other
  // parents' subagents do not re-render an unrelated chat.
  const ownSubagent = usePane(
    useShallow((s) => findSubagentEntry(s.subagentsByParent, s.activeThreadId))
  )
  const ownSubagentParentId = activeThread?.lineage?.parentThreadId ?? ownSubagent?.parentThreadId ?? null
  useSubagents(ownSubagentParentId && messages.length === 0 ? ownSubagentParentId : null)
  const isSubagent = Boolean((activeThread && isSubagentThread(activeThread)) || ownSubagent)
  // The profile default, as this profile's settings last answered it. Until they have, the built-in default stands in
  // only where nothing is shown or sent on it (`modeUnread` below): the service runs the profile's own.
  const [readDefaultMode, setReadDefaultMode] = useState<{ profileId: string | null; mode: PermissionMode } | null>(null)
  const defaultModeKnown = readDefaultMode !== null && readDefaultMode.profileId === profileId
  const defaultPermissionMode = defaultModeKnown ? readDefaultMode.mode : DEFAULT_PERMISSION_MODE
  // Derive the ceiling inside the selector so unrelated threads' touches or updates do not re-render this chat.
  const permissionCeiling = usePane((s) => {
    const active = s.threads.find((thread) => thread.id === s.activeThreadId)
    return permissionCeilingOf(active, s.threads, defaultPermissionMode)
  })
  const projects = usePane((s) => s.projects)
  // The key the composer holds its text, workspace, media and browser chips under (`composerKeyOf`): a thread's id, a new
  // incognito chat's own draft key, or the ordinary blank composer's. `composerId` is that key as the store's setters
  // take it (null: the ordinary blank). A new chat with Incognito on never touches the ordinary blank composer's keys.
  const composerKey = usePane(composerKeyOf)
  const composerId = usePane(composerIdOf)
  const workspaceDraft = usePane((s) => s.composerWorkspaceDrafts[composerKeyOf(s)])
  const setComposerWorkspaceDraft = usePane((s) => s.setComposerWorkspaceDraft)
  const workspace = composerWorkspaceFor(workspaceDraft, activeThread, projects)
  // What was picked for this new chat, kept with its draft (so quick actions see it too) until a send applies it.
  const pickedMode = workspace.permissionMode
  const pickedModel = workspace.model
  const localName = usePane((s) => localDeviceName(s.appInfo?.deviceName))
  const { devices: runOnDevices, notSharing, refresh: refreshRunOnDevices } = useRunOnDevices()
  const pickedDeviceName = runOnLabel(localName, runOnDevices, workspace.node)
  // Shared with quick actions and the side card, which also prepare or edit the new chat's workspace.
  const workspacePending = usePane(isWorkspacePending)
  const workspaceLocked = usePane(isComposerWorkspaceLocked)
  // The first message of a new chat, shown in the transcript from the click while its thread is made and set up
  // (`handleSend`). Each first send keeps its own prompt while the composer moves between threads, and the permission
  // mode shown at its Send, which the chip keeps showing until the new thread takes over.
  const [firstSendIds, setFirstSendIds] = useState<ReadonlyMap<string, PermissionMode>>(() => new Map())
  const firstSendMessage = messages.find((message) => firstSendIds.has(message.id))
  const firstSendShown = firstSendMessage !== undefined
  const firstSendMode = firstSendMessage ? firstSendIds.get(firstSendMessage.id) : undefined
  const hasAdmittedTurn = isTurnStoppable(turnState)
  const newChat = !sidePanel && !hasAdmittedTurn && !firstSendShown && !ownSubagent && isNewEmptyThread(activeThreadId, activeThread, messages.length)
  // An incognito chat (`Thread.incognito`), or a new chat with Incognito on: deleted once no window shows it.
  const chatIncognito = !sidePanel && (activeThread?.incognito === true || workspace.incognito === true)
  // Offered only by a service that makes incognito chats; a draft that has it on can still turn it off.
  const incognitoSupported = useIncognitoSupport((s) => s.supported)
  const offersIncognito = incognitoSupported || workspace.incognito === true
  // A new chat whose thread a send still has to make (none yet, or the empty one shown is of another project or
  // computer): it shows what its project remembers from the last pick there, and a pick waits with the draft.
  const createsThread = newChat && composerCreatesThread(activeThread, workspace)
  // A new chat on its own empty thread of this computer: the checkout it shows is given to that thread at once, so the
  // service prepares its worktree while the message is typed, or removes the prepared one when the project folder is
  // picked. The send applies the pick as before.
  const shownCheckout = newChat && activeThreadId && activeThread && !createsThread && !activeThread.node && workspace.projectId && !workspaceLocked ? workspace.worktreeEnabled : undefined
  const threadCheckout = activeThread ? activeThread.worktreeEnabled ?? newThreadWorktree(projects, activeThread.projectId) : undefined
  useEffect(() => {
    if (shownCheckout === undefined || !activeThreadId || shownCheckout === threadCheckout) return
    void window.mousse.threads.setWorktreeEnabled(activeThreadId, shownCheckout).catch(() => undefined)
  }, [activeThreadId, shownCheckout, threadCheckout])
  const remembered = createsThread && !workspace.node ? rememberedChoiceOf(projects, workspace.projectId) : undefined
  const remoteProjectDefaults = createsThread && workspace.node && workspace.projectId
    ? projects.find((project) => project.id === workspace.projectId)?.threadDefaults
    : undefined
  const remoteProjectModel = remoteProjectDefaults?.model ?? undefined
  // The model and mode last picked for the computer the new chat runs on (else on any computer), used when neither the
  // chat nor its project chose one. A project set to follow the profile's setting keeps following it.
  // That also holds for the empty thread of this computer New thread opened for the chat: it was made with its project's
  // remembered choices, and what it still lacks comes from the last picks, set on it by the first send.
  const newThreadPicks = usePane((s) => s.newThreadPicks)
  const ownEmptyThread = Boolean(newChat && !createsThread && activeThread && !activeThread.node)
  const followsLastPicks = createsThread || ownEmptyThread
  const draftProjectDefaults = followsLastPicks && workspace.projectId ? projects.find((project) => project.id === workspace.projectId)?.threadDefaults : undefined
  const lastPick = followsLastPicks ? newThreadPickFor(newThreadPicks, workspace.node) : undefined
  const lastPickedMode = draftProjectDefaults?.permissionMode === null ? undefined : lastPick?.permissionMode
  const lastPickedModel = draftProjectDefaults?.model === null ? undefined : lastPick?.model
  const permissionMode = createsThread
    ? pickedMode ?? remembered?.permissionMode ?? lastPickedMode ?? defaultPermissionMode
    : activeThread?.permissionMode ?? (ownEmptyThread ? lastPickedMode : undefined) ?? defaultPermissionMode
  // The shown mode is the last pick, which the thread made (or reused) for the chat does not have yet.
  const lastPickedModeShown = Boolean(lastPickedMode) && !pickedMode && (createsThread ? !remembered?.permissionMode : ownEmptyThread && !activeThread?.permissionMode)
  // Picked once per chat, so it holds while typing; another chat may get another line.
  const emptyHeadline = useMemo(() => emptyThreadHeadline(new Date(), activeThreadId ?? '__blank__'), [activeThreadId])
  // The warm start showed this same empty chat: its logo and glow carry on rather than playing in again. Only for the
  // chat it showed, until another one opens.
  const [warmEmpty] = useState(() => sidePanel ? null : warmEmptyViewOf(activeThreadId ?? '__blank__'))
  const warmEmptyLeft = useRef(false)
  if (warmEmpty && warmEmpty.threadKey !== (activeThreadId ?? '__blank__')) warmEmptyLeft.current = true
  const continuesWarmEmpty = warmEmpty !== null && !warmEmptyLeft.current
  useEffect(() => { if (!sidePanel) endWarmEmptyView() }, [sidePanel])
  const browserElements = usePane(
    (s) =>
      s.browserElementAttachmentsByThread[tabsKeyOf(s)] ??
      EMPTY_BROWSER_ELEMENTS
  )
  const removeBrowserElement = usePane((s) => s.removeBrowserElementAttachment)
  const clearBrowserElements = usePane((s) => s.clearBrowserElementAttachments)

  const input = usePane(
    (s) => s.composerDrafts[composerKeyOf(s)] ?? ''
  )
  const setComposerDraft = usePane((s) => s.setComposerDraft)
  const clearComposerDraft = usePane((s) => s.clearComposerDraft)
  const references = usePane((s) => s.composerReferences[composerKeyOf(s)] ?? EMPTY_REFERENCES)
  const removeComposerReference = usePane((s) => s.removeComposerReference)
  const clearComposerReferences = usePane((s) => s.clearComposerReferences)
  // The message the next one replies to, kept per thread (`lib/composerReply.ts`). Reply on a message moves focus to
  // the composer: `replyFocusKey` counts the presses.
  const composerReply = useComposerReply(activeThreadId)
  const [replyFocusKey, setReplyFocusKey] = useState(0)
  // The composer keeps the draft as it is typed and gives it to the store once typing rests (`draftKey`). Anything here
  // that reads or replaces the stored draft takes what was typed so far first.
  const composerDraftFlushRef = useRef<(() => void) | null>(null)
  const flushComposerDraft = useCallback(() => composerDraftFlushRef.current?.(), [])
  const storedDraft = useCallback((threadId: string | null) => {
    flushComposerDraft()
    return pane.getState().composerDrafts[threadId ?? '__blank__'] ?? ''
  }, [flushComposerDraft, pane])
  const setInput = useCallback((value: string | ((current: string) => string)) => {
    flushComposerDraft()
    const state = pane.getState()
    const current = state.composerDrafts[composerKeyOf(state)] ?? ''
    setComposerDraft(composerIdOf(state), typeof value === 'function' ? value(current) : value)
  }, [setComposerDraft, pane, flushComposerDraft])
  // A draft the composer gives back goes to the thread it was typed in, even when another one is shown by then.
  const takeComposerDraft = useCallback((value: string, draftKey?: string) => {
    if (draftKey === undefined) setInput(value)
    else setComposerDraft(draftKey === '__blank__' ? null : draftKey, value)
  }, [setInput, setComposerDraft])
  const [catalog, setCatalog] = useState<LlmProviderOption[]>([])
  // The picker lists the instances the thread's project allows, from the daemon's snapshots.
  // A chat that runs on another computer (a new one for it, or one of its threads) offers that
  // computer's models, not this one's.
  const remoteDraft = newChat && Boolean(workspace.node)
  // A new chat there is made as soon as its first message has text, so that computer makes its worktree while it is typed.
  const typing = input.trim().length > 0
  useEffect(() => {
    if (!remoteDraft || !typing) return
    prepareRemoteChat(activeThreadId ?? '__blank__', workspace, (projectId, opts) => window.mousse.threads.create(undefined, projectId, opts))
  }, [remoteDraft, typing, activeThreadId, workspace.node, workspace.projectId, workspace.worktreeEnabled, workspace.baseBranch, workspace.localOnly])
  const remoteNode = (remoteDraft ? workspace.node : activeThread?.node) as NodeId | undefined
  // A thread there also offers its project's skills: one of its chats, or the empty one a new chat there was given while
  // the send will still use it. A new chat whose project changed since is read with the project it is drafted in now, so
  // it offers the skills the thread it makes will have.
  const remoteThreadId = remoteNode && activeThread && (activeThread.node ?? undefined) === remoteNode && !createsThread ? parseQualifiedId(activeThread.id)?.id : undefined
  const draftProjectRef = remoteNode && !remoteThreadId ? parseQualifiedId(workspace.projectId) : undefined
  const remoteDraftProjectId = draftProjectRef && draftProjectRef.node === remoteNode ? draftProjectRef.id : undefined
  const remoteOptions = useComputerComposerOptions(remoteNode, { threadId: remoteThreadId, projectId: remoteDraftProjectId })
  const computerName = useCallback((node: NodeId) => runOnDevices.find((device) => device.node === node)?.name ?? UNKNOWN_COMPUTER_NAME, [runOnDevices])
  const { snapshots: providerSnapshots } = useProviderSnapshots(projectScope(remoteNode ? undefined : workspace.projectId))
  const providers = useMemo(
    () => remoteNode ? pickerProviders(undefined, remoteOptions.providers) : pickerProviders(providerSnapshots, catalog),
    [remoteNode, remoteOptions.providers, providerSnapshots, catalog]
  )
  const remoteNodeRef = useRef(remoteNode)
  remoteNodeRef.current = remoteNode
  const providersRef = useRef(providers)
  providersRef.current = providers
  // `@` mentions search the thread's own checkout, or the project picked for a blank composer. The
  // project of a draft for another computer is named by its qualified id, which the daemon routes.
  const mentionProjectId = workspace.projectId
  const mentionThreadId = (remoteDraft ? undefined : activeThreadId) ?? undefined
  const searchMentions = useCallback(
    (query: string) => window.mousse.fs.search(query, { limit: 20 }, mentionProjectId ?? undefined, mentionThreadId),
    [mentionProjectId, mentionThreadId]
  )
  // `@` also tags the owner's bots (`threadTaggableBots`): the message carries each tag, which tells the agent exactly
  // which bot is meant. A tag alone sends the bot nothing.
  const ownBots = useBotsStore((s) => s.bots)
  const selfNode = useSelfNode(Boolean(remoteNode))
  const mentionBots = useMemo(() => threadTaggableBots(ownBots, remoteNode, selfNode), [ownBots, remoteNode, selfNode])
  const mentionScope = useMemo(
    () => ({
      scopeKey: fileWorkspaceScope(profileId, mentionThreadId ?? null, mentionProjectId),
      threadId: mentionThreadId,
      projectId: mentionProjectId ?? undefined
    }),
    [profileId, mentionThreadId, mentionProjectId]
  )
  /**
   * The selection a picker entry stores: its instance and the provider name that instance reports. Found by its
   * instance first: another computer lists two accounts of one provider under one picker id.
   */
  const selectionFor = (pickerId: string, instanceId?: string): { instanceId?: string; llmProvider: string } => {
    const provider = (instanceId ? providers.find((entry) => entry.instanceId === instanceId) : undefined) ??
      providers.find((entry) => entry.id === pickerId)
    return provider ? { ...(provider.instanceId ? { instanceId: provider.instanceId } : {}), llmProvider: provider.llmProvider } : { llmProvider: pickerId }
  }
  // A thread with a model shows it from the first paint, before settings are read.
  const [selectedLlmProvider, setSelectedLlmProvider] = useState(() => activeThreadModelOverride?.llmProvider ?? '')
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | undefined>(() => activeThreadModelOverride?.instanceId)
  const selectedProviderId = pickerIdFor({ instanceId: selectedInstanceId, llmProvider: selectedLlmProvider }, providers)
  const [selectedModelId, setSelectedModelId] = useState(() => activeThreadModelOverride ? pickerModelId(activeThreadModelOverride) : '')
  // The profile's default model, once settings are read; undefined until then.
  const [profileDefault, setProfileDefault] = useState<PickerSelection | undefined>(undefined)
  // The model the composer shows as the chat's own: the thread's, or for a chat whose thread is still to be made,
  // the one picked for it, else its project's remembered model while the picker lists that model (its instance is on
  // for the project and the model is not hidden; unknown until the provider snapshots arrive). Without one the
  // composer shows the profile's default, as the daemon falls back to it, and a send stamps what is shown.
  const rememberedModel = remembered?.model
  const rememberedOffered = useMemo(
    () => rememberedModel && providerSnapshots && pickerListsModel(rememberedModel, providers) ? rememberedModel : undefined,
    [rememberedModel, providerSnapshots, providers]
  )
  const lastPickOffered = useMemo(
    () => lastPickedModel && providers.length > 0 && (remoteNode || providerSnapshots) && pickerListsModel(lastPickedModel, providers) ? lastPickedModel : undefined,
    [lastPickedModel, remoteNode, providerSnapshots, providers]
  )
  const selectionThreadModel = createsThread && !remoteNode
    ? (pickedModel ?? rememberedOffered ?? lastPickOffered)
    : activeThreadModelOverride ?? (ownEmptyThread ? lastPickOffered : undefined)
  // With no thread model and no default the picker offers, the composer starts on the first ready
  // provider's model, and a send stamps it on the thread.
  const autoModel = useMemo(
    () => composerAutoModel({ remote: Boolean(remoteNode), threadModel: selectionThreadModel, profileDefault, providers }),
    [remoteNode, selectionThreadModel, profileDefault, providers]
  )
  // Also re-applied after a settings refresh puts the unusable default back.
  useEffect(() => {
    if (!autoModel) return
    setSelectedLlmProvider(autoModel.llmProvider)
    setSelectedInstanceId(autoModel.instanceId)
    setSelectedModelId(autoModel.model)
  }, [autoModel, selectedLlmProvider, selectedInstanceId, selectedModelId])
  const [localSkills, setLocalSkills] = useState<SkillDescriptor[]>([])
  // A chat that runs on another computer offers that computer's skills, which its turn loads, and never this one's: a
  // skill it does not have would be left out of the turn without a word.
  const enabledSkills: ComposerSkill[] = remoteNode ? remoteOptions.skills ?? NO_SKILLS : localSkills
  // That computer's skills not in hand (still reading, unreachable, or it could not list them) are not "No skills".
  const skillsUnavailable = remoteNode && !remoteOptions.skills
    ? remoteOptions.models === 'loading' || remoteOptions.models === 'unknown'
      ? `Reading the skills on ${computerName(remoteNode)}…`
      : `The skills on ${computerName(remoteNode)} can't be read right now.`
    : undefined
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  // Pasted/dropped files and voice notes are kept per-thread in memory (not the
  // shared React state that used to leak screenshots into every other chat).
  const mediaByThreadRef = useRef<Record<string, ComposerMediaDraft>>({})
  const activeMediaKeyRef = useRef(composerKey)
  const [attachedFiles, setAttachedFilesState] = useState<AttachedFile[]>(
    () => mediaByThreadRef.current[activeMediaKeyRef.current]?.files ?? []
  )
  const [voiceMessages, setVoiceMessagesState] = useState<VoiceMessage[]>(
    () => mediaByThreadRef.current[activeMediaKeyRef.current]?.voice ?? []
  )
  // Staged media swap with the thread in the render that shows it, matching composerDrafts / browser chips: no frame,
  // and no send, offers one thread's files or voice notes under another's heading. The thread left keeps its own in
  // the map (its setters mirror them there); React draws this render again with the restored ones before showing it.
  useEffect(() => pane.subscribe((state, previous) => {
    const id = state.promotedComposerDraft
    const media = mediaByThreadRef.current.__blank__
    if (!id || id === previous.promotedComposerDraft || !media) return
    mediaByThreadRef.current[id] = media
    delete mediaByThreadRef.current.__blank__
  }), [])
  const mediaKey = composerKey
  if (activeMediaKeyRef.current !== mediaKey) {
    activeMediaKeyRef.current = mediaKey
    const restored = mediaByThreadRef.current[mediaKey] ?? EMPTY_COMPOSER_MEDIA
    setAttachedFilesState(restored.files)
    setVoiceMessagesState(restored.voice)
  }
  const setAttachedFiles = useCallback(
    (update: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[])) => {
      setAttachedFilesState((prev) => {
        const next = typeof update === 'function' ? update(prev) : update
        const key = activeMediaKeyRef.current
        const current = mediaByThreadRef.current[key] ?? EMPTY_COMPOSER_MEDIA
        mediaByThreadRef.current[key] = { files: next, voice: current.voice }
        return next
      })
    },
    []
  )
  // Attached images are made ready as they are attached: their chips say how each goes, and Send uses what was prepared.
  const preparation = useAttachmentPreparation(attachedFiles, Boolean(remoteNode))
  // Every inline image also goes as its file: a pasted one is written now, so the send does not wait for it. A thread
  // on another computer gets its images inline only. An incognito chat, started or not, keeps its pastes in memory until
  // a send writes them (a new chat's move into its folder once made): nothing unsent waits on disk to outlive a reload.
  // The thread's own state, not `chatIncognito` (which a side pane never shows): a side chat of an incognito chat too.
  const stagesAhead = !remoteNode && !chatIncognito && !isIncognitoThread(activeThreadId, activeThread ? [activeThread] : undefined) && workspace.incognito !== true
  useEffect(() => { if (stagesAhead) prestageImages(attachedFiles, activeThreadId) }, [attachedFiles, activeThreadId, stagesAhead])
  const setVoiceMessages = useCallback(
    (update: VoiceMessage[] | ((prev: VoiceMessage[]) => VoiceMessage[])) => {
      setVoiceMessagesState((prev) => {
        const next = typeof update === 'function' ? update(prev) : update
        const key = activeMediaKeyRef.current
        const current = mediaByThreadRef.current[key] ?? EMPTY_COMPOSER_MEDIA
        mediaByThreadRef.current[key] = { files: current.files, voice: next }
        return next
      })
    },
    []
  )
  const [contextOpen, setContextOpen] = useState(false)
  // The open thread's context, as last measured. A thread opened again shows its own ring and Full/Compact chip
  // in the same frame as its transcript, and never the ones of the thread shown before; a thread not measured
  // yet shows neither until its measurement arrives.
  const contextKey = contextUsageKey(profileId, activeThreadId)
  const contextVersion = usePane((s) => (s.activeThreadId ? s.threads.find((thread) => thread.id === s.activeThreadId)?.updatedAt : undefined))
  const [measuredContext, setMeasuredContext] = useState<{ key: string; usage: ContextUsageSnapshot }>()
  const contextUsage = useMemo(() => {
    const usage = (measuredContext?.key === contextKey ? measuredContext.usage : cachedContextUsage(contextKey, contextVersion)) ?? EMPTY_CONTEXT_USAGE
    const report = usage.providerContext
    if (report && (report.turnId !== turnRunId || report.instanceId !== (selectedInstanceId ?? selectedProviderId) ||
      usage.modelName !== pickedSelection(selectedModelId).model)) return EMPTY_CONTEXT_USAGE
    return usage
  }, [measuredContext, contextKey, contextVersion, turnRunId, selectedInstanceId, selectedProviderId, selectedModelId])
  // Only the newest measurement asked for is shown: an older one that answers later is dropped.
  const contextRequest = useRef(0)
  const measureContext = useCallback((threadId: string | null, key: string, version: string | undefined, draftInput: string) => {
    const request = ++contextRequest.current
    void window.mousse.orchestrator
      .getContextUsage({ draftInput, mode: chatMode, ...(threadId && !isPendingRowId(threadId) ? { threadId } : {}) })
      .then((usage) => {
        if (request !== contextRequest.current) return
        rememberContextUsage(key, usage, version)
        setMeasuredContext({ key, usage })
      }, () => undefined)
  }, [chatMode])
  /** The thread measured last; a thread opened since is measured at once, without the typing debounce. */
  const measuredContextKey = useRef<string | undefined>(undefined)
  const [contextCompactionSetting, setContextCompactionSetting] = useState<ContextSettings>()
  // The open thread's agent questions; a question from another thread never shows or takes a message here.
  const [pendingQuestions, setPendingQuestions] = usePendingQuestions(activeThreadId, sidePanel)
  // The question card's answer on its way, or why it did not go through (the card still waits then).
  const [questionSending, setQuestionSending] = useState<{ requestId: string; sending: boolean; error: { text: string; tone: 'status' | 'alert' } | null } | null>(null)
  // The open thread's secret cards (#595): an agent asked for a secret; the value goes only to this computer's daemon.
  const secretsClient = useMemo(() => createSecretsClient(window.mousse?.platformRequest), [])
  // The open cards its row counts: a change reads the cards again (another computer's thread back in reach).
  const listedSecretCards = useAppStore((state) => state.threads.find((thread) => thread.id === state.activeThreadId)?.openSecretRequests ?? 0)
  const { requests: secretRequests, outdated: secretCardsOutdated, refresh: refreshSecretRequests } = usePendingSecretRequests(activeThreadId, secretsClient, listedSecretCards)
  // `/secform`: the open form (its thread and the fields it opened with), and the chips of the forms given here.
  const [secform, setSecform] = useState<{ threadId: string; fields: SecformField[] } | null>(null)
  const secretShares = useSecretShares(activeThreadId, secretsClient)
  const bots = useBotsStore((state) => state.bots)
  // Who may use them: this thread, or a bot of this computer (a thread of another computer offers only itself).
  const secformAudiences = useMemo<SecformAudienceOption[]>(() => [
    { value: 'thread', label: 'This thread' },
    ...(activeThreadId && isQualifiedId(activeThreadId) ? [] : bots.filter((bot) => !bot.lives).map((bot) => ({ value: `bot:${bot.id}`, label: `${bot.name} only` })))
  ], [activeThreadId, bots])
  const [connectionFailed, setConnectionFailed] = useState(false)
  const [sendFailure, setSendFailure] = useState<ComposerFailure | null>(null)
  const sendError = sendFailure?.message ?? null
  /** Sets what the composer says went wrong; `cause`, the failure it came from, names a computer to update. */
  const setSendError = useCallback((message: string | null, cause?: unknown) => setSendFailure(message === null ? null : composerFailure(message, cause)), [])
  /** A line a composer command answered with (`/goal` alone), until dismissed or the thread changes. */
  const [commandInfo, setCommandInfo] = useState<string | null>(null)
  useEffect(() => setCommandInfo(null), [activeThreadId])
  /** Discard for a send refused over a conflict in the thread worktree; shown only while `sendError` is that refusal’s line. */
  const [sendChanges, setSendChanges] = useState<{ line: string; message: string; details: PendingChangesDetails } | null>(null)
  /** Why this thread may not point at `threadId` (a private thread from a shared one), else null. */
  const refusalFor = useCallback((threadId: string) => {
    const { threads, activeThreadId: here } = pane.getState()
    const thread = threads.find((entry) => entry.id === here)
    return threadRefusal(threadId, { privateThread: Boolean(thread && isLocalOnlyThread(thread, threads)) })
  }, [pane])
  const pastedThreadRefusal = useCallback((threadId: string) => refusalFor(threadId)?.full ?? null, [refusalFor])
  /** The same rule as the short line a `#` row shows. */
  const threadTagRefusal = useCallback((threadId: string) => refusalFor(threadId)?.row ?? null, [refusalFor])
  const addResolvedReference = useCallback(async (reference: ChatReference) => {
    const expectedProfile = pane.getState().profileId
    const expectedThread = composerIdOf(pane.getState())
    if (reference.kind === 'thread' && reference.threadId) {
      const refused = pastedThreadRefusal(reference.threadId)
      if (refused) throw new Error(refused)
    }
    // A chat takes only the files and projects of the computer it runs on: a path of another one means nothing to its agent.
    const foreign = referenceRefusal(reference, remoteNode, computerName)
    if (foreign) throw new Error(foreign)
    const resolved = await resolveChatReference(reference)
    const state = pane.getState()
    if (state.profileId !== expectedProfile || composerIdOf(state) !== expectedThread) return
    state.addComposerReference(expectedThread, resolved)
    setSendError(null)
  }, [pastedThreadRefusal, remoteNode, computerName, pane])
  const sendIds = useRef(new SendRetryIds<string>())
  // Prompts sent here and still on their way, by thread (their send answers when the turn ends). A message sent
  // meanwhile is queued behind them, even before the thread reports the turn running.
  const promptsOnTheWay = useRef(new Map<string, number>())
  // The threads with a prompt on its way, for the composer: it works as during the reply from the send, so a steer made
  // before the thread reports the turn running is a steer (it joins the turn once it runs), not a queued message.
  const [promptThreadsOnTheWay, setPromptThreadsOnTheWay] = useState<ReadonlySet<string>>(() => new Set())
  const notePromptOnTheWay = useCallback((threadId: string, change: 1 | -1) => {
    const left = (promptsOnTheWay.current.get(threadId) ?? 0) + change
    if (left > 0) promptsOnTheWay.current.set(threadId, left)
    else promptsOnTheWay.current.delete(threadId)
    setPromptThreadsOnTheWay((current) => {
      if (current.has(threadId) === left > 0) return current
      const next = new Set(current)
      if (left > 0) next.add(threadId)
      else next.delete(threadId)
      return next
    })
  }, [])
  // Steers sent here and still on their way, by their request ids. One the running turn could not take yet is queued
  // and then sent now: it shows in the reply it joins, never for a moment in the queue too.
  const [steersOnTheWay, setSteersOnTheWay] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => { setSendError(null); setSendChanges(null); setConnectionFailed(false) }, [profileId, activeThreadId])
  const [optimisticQueueItems, setOptimisticQueueItems] = useState<QueuedMessage[]>([])
  const [lastSteer, setLastSteer] = useState<{ text: string; at: number } | null>(null)
  // Once a push has shown the saved row, the queue owns its lifetime. A send reply can still carry that row
  // after the queue has taken it, including when the thread was hidden for both updates.
  const sendsAwaitingQueue = useRef(new Map<string, { threadId: string; observed: boolean; onObserved?: () => void }>())
  const onQueueObserved = useCallback((id: string, items: QueuedMessage[]) => {
    for (const item of items) {
      const sent = item.clientRequestId && sendsAwaitingQueue.current.get(item.clientRequestId)
      if (sent && sent.threadId === id) {
        sent.observed = true
        sent.onObserved?.()
      }
    }
    if (items.length) setOptimisticQueueItems((current) => {
      const remaining = current.filter((optimistic) => optimistic.threadId !== id || !items.some((item) => sameQueuedSend(item, optimistic)))
      return remaining.length === current.length ? current : remaining
    })
  }, [])
  // A compaction the person started is running: a message sent now waits in the queue until it ends.
  const compactionRunning = useMemo(
    () => messages.some((message) => message.kind === 'context_compaction' && message.streaming === true && message.compaction?.manual === true),
    [messages]
  )
  // The history Send now keeps when it skips the compaction ("182K"), from the context snapshot.
  const historyTokens = historyTokensOf(contextUsage) || undefined
  const queueHold = useMemo(() => (compactionRunning ? { historyTokens } : null), [compactionRunning, historyTokens])
  // An unsaved edit of a queued message that started meanwhile goes to its thread's composer (shown or not) with the
  // message's images, browser elements and references. Files are kept by thread here, like a paste.
  const addComposerFiles = useCallback((threadId: string, files: AttachedFile[]) => {
    const key = composerMediaKey(threadId)
    if (key === activeMediaKeyRef.current) { setAttachedFiles((current) => [...current, ...files]); return }
    const current = mediaByThreadRef.current[key] ?? EMPTY_COMPOSER_MEDIA
    mediaByThreadRef.current[key] = { files: [...current.files, ...files], voice: current.voice }
  }, [setAttachedFiles])
  const onQueueDraftToComposer = useCallback((threadId: string, recovered: RecoveredQueueDraft) => {
    // Images that could not be fetched are said above the composer (or in a toast for a thread not shown), never dropped silently.
    void restoreQueuedDraft(threadId, recovered, addComposerFiles, (count) => {
      if (pane.getState().activeThreadId === threadId) setSendError(lostImagesLine(count))
      else showToast({ tone: 'error', message: lostImagesLine(count) })
    })
  }, [addComposerFiles])
  // The transcript's last prompt: the queue keeps a message that starts its turn until that turn's prompt shows.
  let lastUserMessage: (typeof messages)[number] | undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') { lastUserMessage = messages[index]; break }
  }
  // The transcript's last turn is the one a message sent now joins: a turn that takes steers runs, or a prompt sent
  // here is on its way (shown last). Otherwise, while a turn is set up (a wake, the queue's next message, a prompt from
  // another window), it would land in the previous turn's finished reply: it waits first in the queue instead.
  const replyTakesSteer = usePane((s) => (s.activeThreadId ? turnTakesSteer(s.turnStates[s.activeThreadId]) : false))
  const replyOpen = replyTakesSteer || (activeThreadId ? promptThreadsOnTheWay.has(activeThreadId) : false)
  const replyOpenRef = useRef(replyOpen)
  replyOpenRef.current = replyOpen
  const queue = useThreadQueue({
    threadId: activeThreadId,
    sidePanel,
    replyOpen,
    turnActive: isTurnStoppable(turnState),
    turnSettingUp: turnState?.phase === 'queued',
    optimisticItems: optimisticQueueItems,
    onQueueObserved,
    hold: queueHold,
    onDraftToComposer: onQueueDraftToComposer,
    lastPromptId: lastUserMessage?.id ?? null,
    lastPromptQueueItemId: lastUserMessage?.queueItemId ?? null,
    hiddenRequestIds: steersOnTheWay
  })
  // Read when a message is sent: whether something waits in the queue ahead of it.
  const queueItemsRef = useRef(queue.items)
  queueItemsRef.current = queue.items
  // The notice about the moved edit goes once the composer is empty again (sent or cleared).
  const { draftMoved: queueDraftMoved, dismissDraftMoved } = queue
  useEffect(() => { if (queueDraftMoved && !input.trim()) dismissDraftMoved() }, [queueDraftMoved, input, dismissDraftMoved])

  const turnActivityRequestRef = useRef(0)
  const [renderQuestions, setRenderQuestions] = useState(false)
  const [questionsAnim, setQuestionsAnim] = useState<'enter' | 'open' | 'leave'>('open')
  const questionsSnapshotRef = useRef(pendingQuestions)
  if (pendingQuestions) questionsSnapshotRef.current = pendingQuestions
  // The card closing on a thread switch belongs to the thread left behind: it does not play in the new one.
  else if (questionsSnapshotRef.current && (questionsSnapshotRef.current.threadId || undefined) !== (activeThreadId || undefined)) {
    questionsSnapshotRef.current = null
  }
  const pendingRequestId = pendingQuestions?.requestId
  const inputAreaRef = useRef<HTMLDivElement>(null)
  const chatRef = useRef<HTMLDivElement>(null)
  const keysInPane = useCallback(() => {
    const focused = document.activeElement
    return sidePanel
      ? Boolean(focused && inputAreaRef.current?.closest('[data-mousse="chat"]')?.contains(focused))
      : !focused?.closest('[data-side-chat]')
  }, [sidePanel])

  // Deterministic agent-elements adapter: sorted transcript -> UIMessage[]
  // No custom coalesce/grouping — MessageList handles turn grouping internally with stable keys.
  // A turn that a person on another of the user's computers sent says which one (the sender is kept on the run).
  const userTurns = useMemo(() => messages.reduce((count, message) => count + (message.role === 'user' && message.turnId ? 1 : 0), 0), [messages])
  const turnSenders = useTurnSenders(activeThreadId, Boolean(activeThread?.sentFrom && !activeThread.node), userTurns)
  // Permission requests show inline in the turn that asked them, with the answer they got; agent questions keep the dialog.
  const permissionRequests = usePermissionRequests(activeThreadId, setSendError, describeAnswerOutcome, sidePanel)
  const placePermissionRequests = permissionRequests.place
  // Steers sent here show in the reply from the click, until the copy the service writes there arrives.
  const transcript = useMemo(() => withSteersOnTheWay(messages, queue.steersOnTheWay, queue.threadId), [messages, queue.steersOnTheWay, queue.threadId])
  const uiMessages = useMemo(() => mousseToUIMessages(transcript, turnSenders), [transcript, turnSenders])
  // Placed in a separate pass, so a permission request arriving or being answered does not convert the transcript again.
  // Messages a delta did not change stay the same objects, so only the turn that changed renders again.
  const shownMessagesRef = useRef<UIMessage[]>([])
  // A key in this computer's thread is saved here, for that thread only (`secrets.keepPasted`).
  const threadKeyHint = useMemo<ComposerKeyHint | undefined>(() => (activeThreadId && !activeThread?.node ? {
    chat: `thread:${activeThreadId}`,
    save: async (value) => (await window.mousse.platformRequest.request<{ name: string }>('secrets.keepPasted', { threadId: activeThreadId, value, keep: DEFAULT_SECRET_KEEP })).name
  } : undefined), [activeThreadId, activeThread?.node])
  // A thread of another computer answers its cards from here too; one whose computer is too old for that says where to
  // answer them instead.
  const secretCardsThere = Boolean(activeThread?.node) && secretCardsOutdated
  const secretRequestsElsewhere = useSecretRequestsElsewhere(secretCardsThere ? activeThread?.node : undefined, uiMessages, turnPhase)
  const shownMessages = useMemo(() => {
    // An open secret request is the form at the end of the turn that asked for it.
    const next = reuseUIMessages(shownMessagesRef.current, placePermissionRequests(withSecretRequests(uiMessages, secretCardsThere ? secretRequestsElsewhere : secretRequests)))
    shownMessagesRef.current = next
    return next
  }, [uiMessages, placePermissionRequests, secretRequests, secretRequestsElsewhere, secretCardsThere])
  const secretActions = useMemo((): SecretRequestActions => ({
    save: async (request, value, keep) => { await secretsClient.answer(request.threadId, request.requestId, value, keep); refreshSecretRequests() },
    useSaved: async (request) => { await secretsClient.useSaved(request.threadId, request.requestId); refreshSecretRequests() },
    decline: async (request) => { await secretsClient.decline(request.threadId, request.requestId); refreshSecretRequests() }
  }), [secretsClient, refreshSecretRequests])
  const approvalRequest = permissionRequests.current
  const approvalRowId = approvalRequest ? `permission:${approvalRequest.requestId}` : null
  const approvalPlaced = approvalRowId !== null && shownMessages.some((message) => message.id === approvalRowId)
  // `focusPendingRequest` from the sidebar: once this thread is open, show its waiting request in the transcript.
  usePendingRequestFocus(
    activeThreadId,
    approvalPlaced ? approvalRowId : (shownMessages.find(isWaitingPermissionRequest)?.id ?? null)
  )
  // Images can come by name only (older ones of a long thread of another computer, or large ones of a message as it is
  // written); their bytes are fetched as the thread shows them.
  const imagesMissing = useMemo(() => missingImages(messages, 1).length > 0, [messages])
  // Opening a thread (also Retry, which opens it again) asks again for images that could not be fetched before.
  useEffect(() => {
    if (activeThreadId) forgetMessageImageRequests(activeThreadId)
  }, [activeThreadId, activeThread?.offline])
  useEffect(() => {
    if (!imagesMissing || !activeThreadId) return
    void hydrateMessageImages(activeThreadId, {
      fetchImage: window.mousse.threads.messageImage,
      shown: () => {
        const state = pane.getState()
        return { threadId: state.activeThreadId, messages: state.messages }
      },
      update: (message) => pane.getState().updateMessage(message)
    })
  }, [imagesMissing, activeThreadId, messages.length, pane])
  const optimisticSubagentStarting = isSubagentStartingOptimistically({
    subagent: ownSubagent?.subagent,
    turnPhase: turnState?.phase,
    messageCount: shownMessages.length,
    hasSetupFailure: Boolean(activeThread?.setupFailure)
  })
  const chatStatus = useMemo(() => {
    const base = chatStatusFromTurn(turnState)
    return optimisticSubagentStarting && base === 'ready' ? 'submitted' : base
  }, [turnState, optimisticSubagentStarting])
  const turnActive = isTurnActivePhase(turnState?.phase ?? 'idle') || optimisticSubagentStarting
  // Stop also ends a turn that waits on an approval or an answer (it closes the request).
  const turnStoppable = isTurnStoppable(turnState)
  // Up in an empty composer brings back the last prompt sent in this thread: its text, without attachments.
  const lastPrompt = useCallback(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!
      if (message.role !== 'user') continue
      const text = parseUserMessageContent(message.content).text
      if (text) return text
    }
    return undefined
  }, [messages])

  // Visible steer feedback: the daemon emits turn-steered when prompt text is
  // injected mid-turn. Show the steered text as a notice above the composer so
  // the steer is visible in the transcript even before the next drain.
  useEffect(() => {
    const unsub = window.mousse.orchestrator.onTurnSteered?.((payload) => {
      if (payload.threadId && payload.threadId !== activeThreadId) return
      if (!payload.text?.trim()) return
      setLastSteer({ text: payload.text.trim(), at: Date.now() })
    })
    return () => unsub?.()
  }, [activeThreadId])
  useEffect(() => {
    setLastSteer(null)
  }, [activeThreadId])
  // The "Steered" notice hides once the steered message lands in the transcript, or when the turn ends.
  useEffect(() => {
    if (!lastSteer) return
    if (!turnActive || messages.some((m) => m.role === 'user' && m.content.trim() === lastSteer.text)) {
      setLastSteer(null)
    }
  }, [messages, lastSteer, turnActive])

  // Quick-action approvals render inline on the PlanTool-style card instead
  // of the generic question modal. Bridge the pending question (requestId)
  // to its awaiting card (toolCallId); null keeps the generic modal so an
  // approval is never stranded without UI.
  const submitQuickActionDecision = useCallback(
    (requestId: string, questionThreadId: string | undefined, decision: 'approve' | 'reject') => {
      // The thread that asked, which may be on another computer; the shown one when it did not say.
      const threadId = questionAnswerThreadId({ threadId: questionThreadId }, pane.getState().activeThreadId)
      void window.mousse.orchestrator
        .answerQuestions(requestId, { approval: decision }, threadId)
        .then(() => {
          // `false` means the daemon no longer knows this question (answered
          // elsewhere, dismissed, timed out, or default-rejected by a
          // preempting send) — drop the stale prompt either way so an already
          // decided approval can never linger as answerable UI. A rejected
          // promise (IPC failure) keeps the prompt so input isn't lost.
          setPendingQuestions((current) =>
            current?.requestId === requestId ? null : current
          )
        })
        .catch(() => {})
    },
    [setPendingQuestions, pane]
  )
  const quickActionApproval = useMemo<QuickActionApproval | null>(() => {
    const match = findQuickActionCardForApproval(shownMessages, pendingQuestions)
    if (!match || !pendingQuestions) return null
    const { requestId, threadId } = pendingQuestions
    return {
      requestId,
      toolCallId: match.toolCallId,
      label: match.label,
      onApprove: () => submitQuickActionDecision(requestId, threadId, 'approve'),
      onReject: () => submitQuickActionDecision(requestId, threadId, 'reject'),
    }
  }, [pendingQuestions, shownMessages, submitQuickActionDecision])

  // The question card opens above the composer, which stays usable: a message sent while the
  // questions are open answers the one the card shows. The card's height animates in and out so there
  // is no layout jump. Inline quick-action approvals have no card (the decision UI lives on the card itself).
  const showQuestions = Boolean(pendingQuestions && !quickActionApproval)
  // Agent questions (not an approval request, whose message denies it) take the composer's message as an answer.
  const questionsTakeMessage = showQuestions && !pendingQuestions?.approval
  // The card's handle for answering its shown question, and whether that answer would be the last one (and submit).
  const questionCardRef = useRef<QuestionCardHandle | null>(null)
  const [questionAnswerSubmits, setQuestionAnswerSubmits] = useState(false)
  useEffect(() => {
    if (!showQuestions) return
    setRenderQuestions(true)
    setQuestionsAnim('enter')
    let inner = 0
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => setQuestionsAnim('open'))
    })
    return () => {
      cancelAnimationFrame(outer)
      cancelAnimationFrame(inner)
    }
  }, [showQuestions, pendingRequestId])
  useEffect(() => {
    if (showQuestions || !renderQuestions) return
    setQuestionsAnim('leave')
    const timer = window.setTimeout(() => setRenderQuestions(false), 300)
    return () => window.clearTimeout(timer)
  }, [showQuestions, renderQuestions])
  const questionsSnapshot = showQuestions
    ? (questionsSnapshotRef.current ?? pendingQuestions)
    : (questionsSnapshotRef.current ?? null)
  const questionsOpen = renderQuestions && questionsAnim === 'open'
  useEffect(() => {
    if (!showQuestions || (sidePanel && !keysInPane())) return
    const timer = window.setTimeout(() => {
      // Someone typing in the composer keeps it; an empty, unfocused composer hands focus to the first choice.
      const composerInput = inputAreaRef.current?.querySelector<HTMLTextAreaElement>('.composer-input')
      if (composerInput && (document.activeElement === composerInput || composerInput.value.trim())) return
      inputAreaRef.current
        ?.querySelector<HTMLElement>(
          '.composer-question-modal .composer-question-choice[tabindex="0"]'
        )
        ?.focus()
    }, 320)
    return () => window.clearTimeout(timer)
  }, [showQuestions, sidePanel, keysInPane])
  useEffect(() => {
    if (sidePanel || showQuestions || renderQuestions) return
    const active = document.activeElement
    if (
      active === document.body ||
      (active instanceof HTMLElement &&
        inputAreaRef.current?.contains(active))
    ) {
      inputAreaRef.current
        ?.querySelector<HTMLElement>('.composer-input')
        ?.focus()
    }
  }, [showQuestions, renderQuestions, sidePanel])

  // An incognito chat deleted, or a new chat with Incognito on left unsent: its files and voice notes go at once, even
  // the ones on screen (`incognitoGone`), so a New chat that reuses its draft starts without them.
  useEffect(() => onIncognitoGone((key) => {
    // The keys are the composer's own: a thread id, or `__blank__` (`composerMediaKey`).
    const media = mediaByThreadRef.current[key]
    if (media) releaseComposerMediaUrls(media)
    delete mediaByThreadRef.current[key]
    if (key === activeMediaKeyRef.current) {
      setAttachedFilesState([])
      setVoiceMessagesState([])
    }
  }), [])

  // A deleted thread's staged files and voice notes (a recovered queued edit's images among them) are let go.
  useEffect(() => pane.subscribe((state, previous) => {
    for (const threadId of deletedThreadIds(previous, state)) {
      const key = composerMediaKey(threadId)
      const media = mediaByThreadRef.current[key]
      if (!media || key === activeMediaKeyRef.current) continue
      releaseComposerMediaUrls(media)
      delete mediaByThreadRef.current[key]
    }
  }), [])

  useEffect(() => {
    return () => {
      for (const media of Object.values(mediaByThreadRef.current)) {
        releaseComposerMediaUrls(media)
      }
      mediaByThreadRef.current = {}
    }
  }, [])

  useEffect(() => {
    if (sidePanel) return
    const unsubConnection = window.mousse.orchestrator.onConnectionFailed((data) => {
      if (data?.threadId && data.threadId !== activeThreadId) return
      setConnectionFailed(true)
    })
    return () => {
      unsubConnection()
    }
  }, [activeThreadId, sidePanel])

  // The newest read of the shown model (or pick) decides the picker: an older read that answers late changes nothing.
  const selectionRequestRef = useRef(0)
  const refreshSelection = useCallback(async () => {
    if (!profileReady) return
    const selectionRequest = ++selectionRequestRef.current
    const skillsRequest = window.mousse.skills.list()
    // Rejection is still surfaced by the await below; this only avoids an
    // unhandled rejection when the settings requests fail first.
    skillsRequest.catch(() => undefined)
    // Show the model as soon as settings/options arrive; skill discovery is slower.
    const [settings, options] = await Promise.all([
      window.mousse.settings.get(),
      window.mousse.settings.getOptions()
    ])
    setCatalog((current) => keepCatalog(current, options.llmProviders))
    setReadDefaultMode({ profileId, mode: normalizePermissionMode(settings.permissions?.defaultMode) })
    const compaction = normalizeContextSettings(settings.context)
    setContextCompactionSetting((current) =>
      current?.compactionEnabled === compaction.compactionEnabled && current.compactionTokens === compaction.compactionTokens &&
        current.idleCompaction === compaction.idleCompaction
        ? current
        : compaction
    )
    // The thread's model, else the one the composer starts on; with neither yet, the shown model stays.
    // Only the newest read (and no pick since it began) sets the model shown: settings read before a pick are older than it.
    if (selectionRequest === selectionRequestRef.current) {
      const selectedModel = composerSelection({ threadModel: selectionThreadModel, profileDefault: settings.provider, providers: providersRef.current })
      setProfileDefault((current) =>
        current?.llmProvider === settings.provider.llmProvider &&
        current.instanceId === settings.provider.instanceId &&
        current.model === settings.provider.model
          ? current
          : { ...settings.provider }
      )
      // The picker shows the other computer's model while a chat that runs there is open.
      if (!remoteNodeRef.current && selectedModel) {
        setSelectedLlmProvider(selectedModel.llmProvider)
        setSelectedInstanceId(selectedModel.instanceId)
        setSelectedModelId(pickerModelId(selectedModel))
      }
    }

    const skillsSnapshot = await skillsRequest
    const enabled = new Set(settings.integrations.skills.enabledSkills)
    setLocalSkills(
      skillsSnapshot.skills.filter(
        (skill) =>
          skill.isActive !== false &&
          (enabled.size === 0 || enabled.has(skill.id) || enabled.has(skill.name))
      )
    )
    // activeThreadId: project-scoped skills follow the active thread, so a
    // snapshot fetched for another thread goes stale on switch.
  }, [selectionThreadModel, activeThreadId, profileReady, profileId])

  // Picking a computer swaps the picker to its default model (or its first usable one, as on this
  // computer); coming back restores this computer's. A thread of another computer shows the model it
  // has there. That computer is asked again (on focus, after a failed read): an answer that only
  // changes its default keeps a model the person picked meanwhile.
  const remoteDefault = remoteOptions.defaultModel
  const remoteDefaultKey = remoteDefault ? JSON.stringify(remoteDefault) : ''
  const remoteDefaultRef = useRef(remoteDefault)
  remoteDefaultRef.current = remoteDefault
  const shownSelectionRef = useRef('')
  shownSelectionRef.current = selectionKey({ instanceId: selectedInstanceId, llmProvider: selectedLlmProvider, pickerId: selectedModelId })
  const remoteAppliedRef = useRef<{ context: string; shown: string } | undefined>(undefined)
  const refreshSelectionRef = useRef(refreshSelection)
  refreshSelectionRef.current = refreshSelection
  // Coming back from another computer reads this computer's settings again. The read also replaces the
  // model catalogue, which `providers` is built from, so this runs on a change of computer only: keyed on
  // `providers` it re-read settings after every read, without end. The first read is the settings effect's.
  const wasRemoteRef = useRef(false)
  useEffect(() => {
    if (remoteNode) {
      wasRemoteRef.current = true
      return
    }
    remoteAppliedRef.current = undefined
    if (!wasRemoteRef.current) return
    wasRemoteRef.current = false
    void refreshSelectionRef.current()
  }, [remoteNode])
  // The local empty thread behind a draft for that computer is not the chat; a thread already made there is.
  const remoteThreadModel = activeThread && (activeThread.node ?? undefined) === remoteNode ? activeThreadModelOverride : undefined
  useEffect(() => {
    if (!remoteNode || !remoteOptions.loaded) return
    // A model last picked for that computer (or anywhere) only while that computer offers it; else its default.
    const own = pickedModel ?? remoteThreadModel ?? remoteProjectModel ?? (remoteDraft ? lastPickOffered : undefined)
    const pick = remoteComposerSelection(own, remoteDefaultRef.current, providersRef.current)
    const context = `${remoteNode}\u0000${remoteDraft}\u0000${own ? JSON.stringify(own) : ''}`
    const applied = remoteAppliedRef.current
    if (applied?.context === context && applied.shown !== shownSelectionRef.current) return
    setSelectedLlmProvider(pick?.llmProvider ?? '')
    setSelectedInstanceId(pick?.instanceId)
    setSelectedModelId(pick ? pickerModelId(pick) : '')
    remoteAppliedRef.current = {
      context,
      shown: pick ? selectionKey({ instanceId: pick.instanceId, llmProvider: pick.llmProvider, pickerId: pickerModelId(pick) }) : selectionKey({ llmProvider: '', pickerId: '' })
    }
  }, [remoteNode, remoteDraft, remoteOptions.loaded, remoteDefaultKey, remoteThreadModel, remoteProjectModel, pickedModel, lastPickOffered, providers])

  useEffect(() => {
    // A read that fails changes nothing shown; one that leaves the profile's default unread is tried again (below).
    const refresh = () => { refreshSelection().catch(() => undefined) }
    refresh()
    const unsubSettings = window.mousse.settings.onChanged(refresh)
    // A provider change can only change the model catalogue: read that alone, newest reply kept.
    let catalogRequest = 0
    const unsubProviders = onProviderListingsChanged(() => {
      const request = ++catalogRequest
      void window.mousse.settings
        .getOptions()
        .then((options) => {
          if (request === catalogRequest) setCatalog((current) => keepCatalog(current, options.llmProviders))
        })
        .catch(() => undefined)
    })
    const unsubSkills = window.mousse.skills.onChanged(refresh)
    return () => {
      unsubSettings()
      unsubProviders()
      unsubSkills()
    }
  }, [refreshSelection])

  // Settings that could not be read (the service stalled or was being replaced) are read again, each try once the last
  // has answered, until the profile's default mode is known: until then a chat that runs in it shows none (`modeUnread`).
  const [settingsRetry, setSettingsRetry] = useState(0)
  useEffect(() => {
    if (!profileReady || defaultModeKnown) return
    let ended = false
    const timer = setTimeout(() => {
      void refreshSelection().catch(() => undefined).finally(() => { if (!ended) setSettingsRetry((count) => count + 1) })
    }, DEFAULT_MODE_RETRY_MS)
    return () => {
      ended = true
      clearTimeout(timer)
    }
  }, [profileReady, defaultModeKnown, refreshSelection, settingsRetry])

  const buildMessageContent = useCallback((): string => {
    const raw = buildComposerMessageContent(input, attachedFiles, voiceMessages, browserElements, references)
    // An inline `@skill` token rides in the typed text: strip it, the skill
    // travels as the per-message mode override instead.
    return removeInlineSkillToken(raw, enabledSkills)
  }, [attachedFiles, browserElements, enabledSkills, input, voiceMessages, references])

  const refreshTurnActive = useCallback(async () => {
    const requestId = ++turnActivityRequestRef.current
    // Authoritative phase wins; activity fallback is for legacy threads without turnState.
    if (turnState) {
      const active = isTurnActivePhase(turnState.phase)
      if (requestId === turnActivityRequestRef.current) setLoading(active)
      return
    }
    if (activeThreadActivity === 'processing') {
      setLoading(true)
      return
    }
    try {
      const active = await window.mousse.orchestrator.isTurnActive(
        activeThreadId ?? undefined
      )
      if (requestId === turnActivityRequestRef.current) setLoading(active)
    } catch {
      // Keep prior loading state on transient IPC errors.
    }
  }, [activeThreadId, activeThreadActivity, turnState, setLoading])

  // Keep store loading in sync with authoritative turnState so spinner never outlives final message.
  useEffect(() => {
    if (!turnState) return
    const active = isTurnActivePhase(turnState.phase)
    // Sync store; optimistic true before phase arrives is allowed briefly.
    if (active !== loading) setLoading(active)
  }, [turnState, loading, setLoading])

  // Only re-probe on thread switch / this thread's activity changes — not every stream token.
  useEffect(() => {
    void refreshTurnActive()
  }, [activeThreadId, activeThreadActivity, turnState, refreshTurnActive])

  useEffect(() => {
    const draft = buildMessageContent()
    // Debounce context metering: typing and stream deltas used to fire an IPC
    // on every keystroke/token and stalled thread switches + model changes.
    // A thread just opened is measured at once, so its ring and chip come with its transcript.
    const timer = window.setTimeout(() => {
      measuredContextKey.current = contextKey
      measureContext(activeThreadId, contextKey, contextVersion, draft)
    }, measuredContextKey.current === contextKey ? 350 : 0)

    return () => window.clearTimeout(timer)
  }, [
    activeThreadId,
    contextKey,
    contextVersion,
    measureContext,
    messages,
    input,
    attachedFiles,
    voiceMessages,
    selectedProviderId,
    selectedModelId,
    turnRunId,
    chatMode,
    loading,
    buildMessageContent
  ])

  // A long tool loop can compact native context without adding a presentation message at
  // that exact boundary. Poll lightly while active so the ring drops from a stale 100%
  // even when streaming updates keep resetting the normal message-change debounce.
  useEffect(() => {
    if (!loading) return
    const refresh = () => measureContext(activeThreadId, contextKey, contextVersion, buildMessageContent())
    const interval = window.setInterval(refresh, 5_000)
    return () => window.clearInterval(interval)
  }, [loading, activeThreadId, contextKey, contextVersion, measureContext, buildMessageContent])

  // Prefer the closed-over file list so a post-send `clearComposer(false)` +
  // success-path revoke still frees the object URLs that were staged for that send
  // (the per-thread map entry is already empty by then).
  const releaseComposerUrls = useCallback(() => {
    releaseComposerMediaUrls({ files: attachedFiles, voice: voiceMessages })
  }, [attachedFiles, voiceMessages])

  const clearComposer = useCallback((releaseUrls = true) => {
    flushComposerDraft()
    clearComposerDraft(composerId)
    // What the composer shows now, by the same keys (a new incognito chat's own, never the ordinary blank's for it).
    const currentId = composerIdOf(pane.getState())
    clearComposerDraft(currentId)
    clearComposerReferences(currentId)
    clearBrowserElements(currentId)
    setComposerWorkspaceDraft(currentId)
    // Clear the media bucket currently on screen (may still be `__blank__` while a
    // first-send thread is being created).
    const key = activeMediaKeyRef.current
    mediaByThreadRef.current[composerKey] = { files: [], voice: [] }
    setComposerWorkspaceDraft(composerId)
    if (releaseUrls) releaseComposerUrls()
    mediaByThreadRef.current[key] = { files: [], voice: [] }
    // Drop a leftover blank bucket after blank → thread promotion so those
    // screenshots cannot reappear if the user opens a fresh blank composer.
    // A new incognito chat's send leaves the ordinary blank composer's own media as they are.
    if (key !== '__blank__' && composerId === null) {
      const blank = mediaByThreadRef.current.__blank__
      if (blank && (blank.files.length > 0 || blank.voice.length > 0)) {
        if (releaseUrls) releaseComposerMediaUrls(blank)
        delete mediaByThreadRef.current.__blank__
      }
    }
    setAttachedFilesState([])
    setVoiceMessagesState([])
    clearBrowserElements(composerId)
    clearComposerReferences(composerId)
  }, [releaseComposerUrls, composerId, composerKey, clearBrowserElements, clearComposerDraft, clearComposerReferences, setComposerWorkspaceDraft, pane, flushComposerDraft])

  const sendMessage = useCallback(
    async (
      content: string,
      mode = chatMode,
      images?: Awaited<ReturnType<typeof filesToImagePayloads>>,
      targetThreadId = activeThreadId,
      /** Puts the staged text, files and references back, for a message that turns out not to have arrived. */
      onUnsent?: () => void,
      /** The conversation branch the message must land on (an edited prompt's); refused on another. */
      conversationBranchId?: string,
      /** The settings the composer showed, which the turn must run on (a new chat's first send). */
      expect?: SendExpectation,
      /**
       * Steer: a message the running turn could not take yet (it is still being set up) is sent now once queued. `row`:
       * the copy painted in the reply since the click, which the send keeps instead of painting it again.
       */
      steer?: boolean | { row: string | null },
      /** The copy of this message shown since the click (a new chat's first message): it is kept, not painted again. */
      firstPrompt?: ShownFirstPrompt,
      steerTarget?: { runId?: string; retry?: SteerRetry },
      /**
       * A message sent from a control, not the composer (Continue): why it did not go out is told here instead of the
       * notice above the composer, and its text is never put in the composer.
       */
      reportUnsent?: (reason: string) => void,
      /**
       * `onAdmitted`: called once the service has the message, which is sooner than this resolves for a message that
       * starts a turn (its send answers when that turn ends): its saved prompt shows, its queue row shows, or the send
       * answers.
       */
      options?: {
        spoken?: true
        onAdmitted?: () => void
        /**
         * Files to a thread on another computer (`OrchestratorSendRequest.files`), each with the name it is sent by.
         * Until the saved copy arrives the message shows with those names (`withSentFileNames`).
         */
        routed?: { files: Array<{ name: string; data: string }> }
      }
    ) => {
      const routed = options?.routed?.files.length ? options.routed : undefined
      if (!content && !(images && images.length) && !routed) return
      // The person speaks to the agent: its browser, if this window holds it, goes back to it first. Nothing waits for that.
      if (targetThreadId) useThreadBrowserStore.getState().answered(targetThreadId)

      setConnectionFailed(false)
      setSendError(null)
      const stillVisible = () => pane.getState().profileId === profileId && pane.getState().activeThreadId === targetThreadId
      const steerRunId = steerTarget?.runId
      const request = {
        content: content || (images?.length ? '[Image attachment]' : ''),
        mode,
        images,
        ...(routed ? { files: routed.files } : {}),
        ...(conversationBranchId ? { conversationBranchId } : {}),
        ...(expect ? { expect } : {}),
        ...(options?.spoken ? { spoken: true as const } : {}),
        // Steer goes with the message: the service sends it into the turn, or keeps it first to join the turn being set
        // up, whatever this window shows by the time the send answers. Another computer's thread takes it the same way.
        ...(steer && targetThreadId ? { steer: true, ...(steerRunId ? { steerRunId } : {}) } : {})
      }
      // What the transcript and the queue show until the saved copy arrives, and what finds that copy: the text as sent
      // (the image placeholder included) and the files after it, as that computer appends them.
      const shown = routed ? withSentFileNames(request.content, routed.files.map((file) => file.name)) : request.content
      // Everything below up to the first await paints the message, in the same frame as the composer clears: it is
      // never off the screen. Its retry id is read after it shows (`requestId`).
      // Paint an ordinary send before IPC/disk/provider work. The App event handler swaps this
      // row for the durable message by matching its content; stale hydration snapshots retain it.
      // The messages the transcript had before this one, to tell it from an identical one sent earlier.
      const seenBefore = new Set(pane.getState().messages.map((message) => message.id))
      // During a reply or a compaction the message goes to the queue, so it is painted there; so does one sent while
      // an earlier prompt is still on its way (its turn is not reported running yet), or while messages wait in the
      // queue (between two queued turns). Messages a Stop held wait for the person: a send starts its turn at once.
      const onTheWay = targetThreadId ? promptsOnTheWay.current.get(targetThreadId) ?? 0 : 0
      const queueWaiting = Boolean(targetThreadId) && targetThreadId === queue.threadId && queueItemsRef.current.some((item) => !item.heldAfterStop)
      const queuesNow = loading || turnActive || compactionRunning || onTheWay > 0 || queueWaiting
      const optimisticMessageId = !queuesNow && targetThreadId
        ? firstPrompt?.id ?? `optimistic:${crypto.randomUUID()}`
        : null
      if (firstPrompt) {
        firstPrompt.taken = true
        // Shown since the click: it stays as it is (the same row, the same start), or goes to the queue with the send.
        if (optimisticMessageId !== firstPrompt.id) pane.getState().dropMessage(targetThreadId, firstPrompt.id)
      }
      const promptThread = optimisticMessageId ? targetThreadId : null
      if (promptThread) notePromptOnTheWay(promptThread, 1)
      // A steer queued first shows in the reply from now on, not only once it is sent now. One painted since the click
      // stays the same row; it goes if the message starts a turn of its own instead. While the transcript's last turn
      // is not the one it joins (a turn is still being set up), it shows in the queue, first, until a turn takes it.
      const shownRow = typeof steer === 'object' ? steer.row : null
      const paintsSteer = Boolean(steer) && queuesNow && targetThreadId === queue.threadId && replyOpenRef.current && (!request.steer || replyTakesSteer)
      if (shownRow && !paintsSteer) queue.endComposerSteer(shownRow, false)
      const steerRow = paintsSteer ? shownRow ?? queue.beginComposerSteer(shown, images) : null
      if (optimisticMessageId) {
        pane.getState().addMessage({
          id: optimisticMessageId,
          role: 'user',
          content: shown,
          timestamp: optimisticMessageId === firstPrompt?.id ? firstPrompt.at : new Date().toISOString(),
          images
        })
      }
      // A steered message painted in the reply is not painted in the queue too.
      const optimisticQueueId = queuesNow && targetThreadId && !paintsSteer ? `optimistic:${crypto.randomUUID()}` : null
      if (optimisticQueueId && targetThreadId) {
        setOptimisticQueueItems((current) => [...current, {
          id: optimisticQueueId,
          threadId: targetThreadId,
          content: shown,
          mode,
          images,
          enqueuedAt: new Date().toISOString(),
          order: Number.MAX_SAFE_INTEGER,
          intent: 'normal',
          state: 'pending',
          ...(request.steer ? { sendsNext: true as const } : {}),
          source: 'gui'
        }])
      }
      // Painted in the queue, but the service started its turn at once: the copy leaves the queue as the transcript
      // shows the message, not when the send answers (at the end of that turn).
      const stopWatchingStart = optimisticQueueId && targetThreadId
        ? pane.subscribe((state, previous) => {
          if (state.messages === previous.messages || state.activeThreadId !== targetThreadId) return
          if (!startedAsPrompt(state.messages, previous.messages, seenBefore, shown)) return
          stopWatchingStart?.()
          setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
        })
        : undefined
      let admitted = !options?.onAdmitted
      const admit = () => {
        if (admitted) return
        admitted = true
        stopWatchingAdmission?.()
        options?.onAdmitted?.()
      }
      const stopWatchingAdmission = admitted ? undefined : pane.subscribe((state, previous) => {
        if (state.messages !== previous.messages && startedAsPrompt(state.messages, previous.messages, seenBefore, shown, optimisticMessageId)) admit()
      })
      // Optimistically mark the selected thread busy; queue accepts keep loading true.
      setLoading(true)
      // Promote drafts immediately and pin the thread to the top of its group
      // on user send. Agent streaming must not change sidebar order.
      if (targetThreadId) {
        const store = pane.getState()
        const current = store.threads.find((t) => t.id === targetThreadId)
        if (current && !current.archivedAt) {
          const siblings = store.threads.filter(
            (entry) => (entry.projectId ?? null) === (current.projectId ?? null) && !entry.archivedAt
          )
          const minOrder = siblings.reduce((min, entry) => Math.min(min, entry.order), current.order)
          store.upsertThread({
            ...current,
            startedAt: current.startedAt ?? new Date().toISOString(),
            order: current.order === minOrder ? current.order : minOrder - 1
          })
        }
      }
      let signature = ''
      let requestId = ''
      try {
        // Keep retry identities across navigation without retaining message/image bodies. The message is sent even if
        // its thread was left meanwhile: it is already shown there.
        signature = steerTarget?.retry?.signature ?? await sendSignature(profileId, targetThreadId, content, mode, images, request.steer, routed?.files)
        const retry = steerTarget?.retry ?? sendIds.current.retry(signature)
        if (request.steer && retry) request.steerRunId = retry.context
        // The service's retry key: a send that may have arrived lends its id to the same message sent again.
        requestId = sendIds.current.begin(signature, request.steerRunId, retry)
        const sentId = requestId
        const pendingQueue = targetThreadId ? { threadId: targetThreadId, observed: false, onObserved: admit } : undefined
        if (pendingQueue) sendsAwaitingQueue.current.set(sentId, pendingQueue)
        if (paintsSteer) setSteersOnTheWay((current) => new Set(current).add(sentId))
        // The daemon's item carries the same id: whichever arrives first, the queue shows one.
        if (optimisticQueueId) setOptimisticQueueItems((current) => current.map((item) => item.id === optimisticQueueId ? { ...item, clientRequestId: sentId } : item))
        if (targetThreadId && !await waitForThreadModelSave(profileId, targetThreadId)) {
          throw new Error("Couldn't save the selected model. Try sending again.")
        }
        if (pane.getState().profileId !== profileId) return false
        const result = await (targetThreadId
          ? window.mousse.orchestrator.sendToThread(targetThreadId, { requestId: sentId, ...request })
          : window.mousse.orchestrator.send({ requestId: sentId, ...request })
        ).finally(() => sendIds.current.replied(sentId))
        if (result.error && result.requestAcknowledged === false) throw result.error
        admit()
        sendIds.current.settle(signature, requestId, 'answered')
        if (pane.getState().profileId !== profileId) return
        // A computer whose Mousse takes no Steer with a send took the message alone, then was asked to send it now: said
        // when that was refused (it waits in the queue) or got no answer (the queue shows it if it still waits).
        if (stillVisible() && result.steerRefused) setSendError(STEER_QUEUED)
        else if (stillVisible() && result.steerUncertain) setSendError(STEER_SEND_NOW_UNCONFIRMED)
        // A queue push can replace the copy before the send answers. Reconcile it even after navigation.
        if (optimisticQueueId) {
          setOptimisticQueueItems((current) => current.flatMap((item) =>
            item.id !== optimisticQueueId ? [item] : !pendingQueue?.observed && result.queued && result.queueItem ? [result.queueItem] : []
          ))
        }
        // A queued message is shown in the queue. A replay of a delivered Steer already has its own transcript row.
        if (optimisticMessageId && (result.queued || (request.steer && result.accepted && result.steerApplied))) {
          pane.getState().dropMessage(targetThreadId, optimisticMessageId)
          if (result.queueItem && !pendingQueue?.observed) {
            const held = result.queueItem
            setOptimisticQueueItems((items) => [...items.filter((item) => item.id !== held.id), held])
          }
        }
        if (!stillVisible()) return
        if (steerRow) queue.endComposerSteer(steerRow, false)
        if (result.error) {
          // A failed turn shows its error in the transcript, with Retry. Only a lost connection to the service is a notice here.
          if (result.error.code === 'workspace_connection_lost') setSendError(sendErrorLine(result.error), result.error)
          const stillActive = await window.mousse.orchestrator.isTurnActive(targetThreadId ?? undefined).catch(() => false)
          if (stillVisible()) setLoading(stillActive)
          // Admission succeeded: the prompt is already saved in the transcript.
          return true
        }
        if (result.queued) {
          const stillActive = await window.mousse.orchestrator.isTurnActive(
            targetThreadId ?? undefined
          ).catch(() => true)
          if (stillVisible()) setLoading(stillActive)
          return true
        }

        const stillActive = await window.mousse.orchestrator.isTurnActive(
          targetThreadId ?? undefined
        ).catch(() => true)
        if (stillVisible()) setLoading(stillActive)
        return true
      } catch (error) {
        // A send the service refused ran nothing: the same text sent again is a new message. One with no
        // answer (a timeout, another computer that did not confirm) keeps its id, so sending it again replays it.
        const observed = sendsAwaitingQueue.current.get(requestId)?.observed
        const uncertain = isOutcomeUncertain(error)
        sendIds.current.settle(signature, requestId, observed ? 'arrived' : uncertain ? 'unknown' : 'refused')
        if (pane.getState().profileId !== profileId) return
        if (observed) return true
        const refusal = boundSendRefusal(error, Boolean(expect)) ?? sendErrorLine(error)
        if (reportUnsent && !uncertain) reportUnsent(refusal)
        if (!stillVisible()) {
          if (uncertain) return 'uncertain' as const
          if (optimisticMessageId) pane.getState().dropMessage(targetThreadId, optimisticMessageId)
          if (optimisticQueueId) setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
          return false
        }
        if (!reportUnsent) setSendError(refusal, error)
        // Settings changed since they were shown: the composer shows what the thread really runs now, and for a thread of
        // another computer that computer's default mode and this device's limit too, which the thread may run in.
        const refusedCode = errorCodeOf(error)
        // A thread without a mode or model of its own runs on the profile's, which may have changed unheard too.
        if (refusedCode === 'thread_settings_changed') refreshSelection().catch(() => undefined)
        if ((refusedCode === 'thread_settings_changed' || refusedCode === 'first_send_unbound') && targetThreadId) {
          void window.mousse.threads.get(targetThreadId).then((thread) => { if (thread && stillVisible()) pane.getState().upsertThread(thread) }).catch(() => undefined)
          const node = pane.getState().threads.find((thread) => thread.id === targetThreadId)?.node
          if (node) void readComputerModels(node as NodeId).catch(() => undefined)
        }
        const changes = pendingChangesDetails(error)
        setSendChanges(changes ? { line: sendErrorLine(error), message: errorText(error), details: changes } : null)
        if (uncertain && targetThreadId) {
          // No answer came (another computer did not confirm, or the reply timed out): the message may be there. Keep what is shown, read the thread again,
          // and only then say whether it arrived. Sending the same text again replays this request, so it cannot run twice.
          const thread = targetThreadId
          // Another computer that could not be read is asked again when it is back, so a message it never got does not
          // stay in the transcript, and its text and files come back. Only while this is still the send to settle.
          const node = parseQualifiedId(thread)?.node
          const unsettled = () => pane.getState().profileId === profileId && sendIds.current.retry(signature)?.id === requestId
          void settleUncertainSend({
            // Read again in view only: a thread the person left is never brought back to the screen.
            refresh: () => stillVisible() ? window.mousse.threads.select(thread) : Promise.resolve(),
            ...(node ? { again: async (attempt: number) => unsettled() && await nextChanceOn(node, attempt) && unsettled() } : {}),
            arrived: async () => {
              // A steer can leave the queue before this window sees it. Admission is still in the send receipt.
              if (request.steer) {
                const { accepted } = await window.mousse.platformRequest.request<{ accepted: boolean }>(
                  'orchestrator.sendAccepted', { threadId: thread, clientRequestId: requestId }
                )
                return accepted
              }
              // A queued message still waits in the queue; one gone from it may have started a turn there, so its
              // admission is asked by its request id before it is called missing.
              if (optimisticQueueId) {
                if ((await window.mousse.queue.list(thread)).some((item) => item.clientRequestId === requestId)) return true
                if (!node) return false
                const { accepted } = await window.mousse.platformRequest.request<{ accepted: boolean }>(
                  'orchestrator.sendAccepted', { threadId: thread, clientRequestId: requestId }
                )
                return accepted
              }
              // Files are named by that computer: whether this send arrived is asked by its request id, never told from
              // another message with the same words. So is a send whose thread is no longer the one in view.
              if (routed || !stillVisible()) {
                const { accepted } = await window.mousse.platformRequest.request<{ accepted: boolean }>(
                  'orchestrator.sendAccepted', { threadId: thread, clientRequestId: requestId }
                )
                return accepted
              }
              return pane.getState().messages.some((message) =>
                message.role === 'user' && !message.id.startsWith('optimistic:') && !seenBefore.has(message.id) && sameSentMessage(shown, message.content))
            },
            dropOptimistic: () => {
              if (optimisticQueueId) setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
              if (optimisticMessageId) pane.getState().dropMessage(targetThreadId, optimisticMessageId)
            }
          }).then((outcome) => {
            // It arrived: the same text sent later is a new message, not a repeat of this one.
            sendIds.current.settle(signature, requestId, outcome === 'arrived' ? 'arrived' : 'unknown')
            // It did not arrive while the person was in another thread: its text and files wait in that thread's composer.
            // Only while it is still this send: a retry with the same id may be on its way and settle it instead.
            const stillThisSend = sendIds.current.retry(signature)?.id === requestId
            if (!stillVisible()) {
              if (outcome === 'missing' && stillThisSend && onUnsent && pane.getState().profileId === profileId) onUnsent()
              return
            }
            if (outcome === 'missing' && sendIds.current.retry(signature)?.id === requestId && reportUnsent) {
              reportUnsent(`${sendErrorLine(error)} It did not arrive.`)
            } else if (outcome === 'missing' && sendIds.current.retry(signature)?.id === requestId) {
              setSendError(`${sendErrorLine(error)} It did not arrive, so it is back in the composer.`, error)
              if (onUnsent) onUnsent()
              else setInput((current) => current || extractChatReferences(content).text)
            } else if (outcome === 'arrived') setSendError(null)
            // Asked again until the tries ran out, and still nothing known: said, and nothing is taken back.
            else if (outcome === 'unknown' && node && stillThisSend && !reportUnsent) {
              setSendError(`${sendErrorLine(error)} Couldn’t check whether it arrived: look at the thread before sending it again.`, error)
            }
          })
          return 'uncertain' as const
        }
        if (!onUnsent && !reportUnsent) setInput((current) => current || extractChatReferences(content).text)
        if (optimisticQueueId) {
          setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
        }
        if (optimisticMessageId) pane.getState().dropMessage(targetThreadId, optimisticMessageId)
        const stillActive = await window.mousse.orchestrator.isTurnActive(
          targetThreadId ?? undefined
        ).catch(() => false)
        if (stillVisible()) setLoading(stillActive)
        return false
      } finally {
        sendsAwaitingQueue.current.delete(requestId)
        if (steer) setSteersOnTheWay((current) => { const next = new Set(current); next.delete(requestId); return next })
        if (steerRow) queue.endComposerSteer(steerRow, false)
        if (promptThread) notePromptOnTheWay(promptThread, -1)
        stopWatchingStart?.()
        stopWatchingAdmission?.()
      }
    },
    [activeThreadId, profileId, chatMode, loading, turnActive, compactionRunning, replyTakesSteer, setLoading, notePromptOnTheWay, refreshSelection, queue.threadId, queue.items.length, queue.steer, queue.beginComposerSteer, queue.endComposerSteer, pane]
  )

  // The thread's subagents, and whether any still runs: the chat then shows "Waiting for subagents…".
  const threadSubagents = useSubagents(newChat ? null : activeThreadId)
  const subagentsRunning = threadSubagents.some(isRunningSubagent)
  // What else it runs in the background (monitors, commands, holds, the provider's own work).
  const backgroundWork = useBackgroundWork(newChat ? null : activeThreadId)
  const stoppingTurn = usePane((s) => Boolean(s.activeThreadId && s.stopRequests[s.activeThreadId]))
  const activityKey = JSON.stringify([profileId, activeThreadId])
  const stoppingActivity = useActivityStops((ids) => ids.includes(activityKey))
  const stopping = stoppingTurn || (!turnStoppable && stoppingActivity)
  const handleStop = useCallback(async () => {
    if (stopping) return
    const activityRequest = turnActivityRequestRef.current
    if (!turnStoppable) useActivityStops.setState((ids) => [...ids, activityKey], true)
    try {
      // A thread waiting only for subagents stops them. With other work, Stop ends all of it.
      if (activeThreadId && !turnStoppable && !turnActive && !loading && subagentsRunning && !hasStoppableWork(backgroundWork)) {
        await stopAllSubagents({ stopAll: window.mousse.subagents.stopAll, abort: window.mousse.orchestrator.abort }, activeThreadId, threadSubagents)
        return
      }
      if (activeThreadId) await stopThreadNow(activeThreadId)
      else await window.mousse.orchestrator.abort()
      // Only legacy threads need a probe. A newer activity push or thread switch already refreshed it.
      if (!turnState && activeThreadActivity !== 'processing' && activityRequest === turnActivityRequestRef.current) {
        void refreshTurnActive()
      }
    } catch (error) {
      showToast({ tone: 'error', message: readableError(error, 'Couldn’t stop the thread. Try again.') })
    } finally {
      if (!turnStoppable) useActivityStops.setState((ids) => ids.filter((id) => id !== activityKey), true)
    }
  }, [stopping, activityKey, activeThreadId, activeThreadActivity, refreshTurnActive, turnState, turnStoppable, turnActive, loading, subagentsRunning, threadSubagents, backgroundWork])
  // Stop run is bound to a key; the command's own rule limits it to a thread with a run going.
  useCommand('run.stop', () => void handleStop(), keysInPane)

  // "Roll back to <version>" beside a failed turn's error: the thread's provider entry, while it offers an earlier version
  // Mousse can roll back to itself. A thread of another computer runs on that computer's entry, rolled back there; its
  // list is read only while the last turn failed in a way an earlier version may fix (`remoteProviderRollback.ts`).
  const rollbackInstanceId = selectedInstanceId ?? providers.find((entry) => entry.id === selectedProviderId)?.instanceId
  const rollbackNode = remoteDraft ? undefined : remoteNode
  const remoteTurnFailed = usePane((state) => Boolean(rollbackNode) && lastTurnFailedFixably(state.messages))
  const { snapshots: rollbackNodeSnapshots } = useProviderSnapshots(DEVICE_SCOPE, rollbackNode, remoteTurnFailed)
  const rollbackSnapshot = rollbackNode
    ? remoteTurnFailed ? remoteRollbackSnapshot(rollbackNodeSnapshots, rollbackInstanceId) : undefined
    : rollbackInstanceId ? providerSnapshots?.find((snapshot) => snapshot.instanceId === rollbackInstanceId) : undefined
  const rollback = useMemo(
    () => providerRollbackAction(rollbackSnapshot, {
      ...(rollbackNode ? remoteRollbackCalls(rollbackNode) : {
        start: (instanceId: string, version: string) => window.mousse.providers.instances.update(instanceId, version),
        outcome: operationOutcome
      }),
      say: (tone, message) => void showToast({ tone, message })
    }),
    // A new snapshot object for the same offer builds the same action.
    [rollbackNode, rollbackSnapshot?.instanceId, rollbackSnapshot?.displayName, rollbackSnapshot?.rollback?.version, rollbackSnapshot?.rollback?.command, rollbackSnapshot?.rollback?.manual]
  )
  // Retry and Continue on the last turn send through the normal path, never while a run is going.
  const resendBusy = turnActive || loading
  const watchOnly = isWatchOnlyThread(activeThread)
  const turnActions = useMemo<TurnActions | null>(() => {
    if (!activeThreadId) return null
    const actions = createTurnActions({
      // Read at use: depending on the transcript would rebuild this on every streamed token.
      prompt: (promptId) => pane.getState().messages.find((message) => message.id === promptId && message.role === 'user'),
      send: (content, images) => {
        if (resendBusy || !pane.getState().workspaceReady) return
        void sendMessage(content, chatMode, images, activeThreadId)
      },
      // Retry sends the prompt's images too: one known here by name only (an older or large one, another computer's
      // thread) is fetched first, and when one cannot be, Retry sends nothing and says which.
      fetchImage: (promptId, index) => window.mousse.threads.messageImage(activeThreadId, promptId, index),
      retryFailed: (reason) => showToast({ tone: 'error', message: reason }),
      // Continue goes through the normal send (a new turn, which resumes the provider's session where it can); a refusal
      // is said on the "Run interrupted" notice, not above the composer.
      sendContinuation: (content, failed) => {
        const unready = continueUnready(resendBusy)
        if (unready) return failed(unready)
        void sendMessage(content, chatMode, undefined, activeThreadId, undefined, undefined, undefined, undefined, undefined, undefined, failed)
      },
      // SPEC §16.4: a run a restart left uncertain continues as itself, with the tools the person confirmed acknowledged.
      continueRunOf: (runId, failed) => {
        const unready = continueUnready(resendBusy)
        if (unready) return failed(unready)
        void window.mousse.orchestrator.sendToThread(activeThreadId, { content: 'Continue where you left off.', mode: chatMode, continuationOfRunId: runId, acknowledgeUncertain: true })
          .then((result) => {
            if (result.error) failed(readableError(result.error, "The run couldn't be continued. Try again."))
          })
          .catch((error: unknown) => failed(readableError(error, "The run couldn't be continued. Try again.")))
      },
      // The fork opens once it is made; a turn that can't be forked says why.
      forkFrom: (turnId) => {
        void window.mousse.threads.fork(activeThreadId, { atRunId: turnId }).catch((error: unknown) => {
          showToast({ tone: 'error', message: readableError(error, "This turn couldn't be forked. Try again.") })
        })
      },
      // An edited prompt: the conversation goes back to before that prompt on a new branch, made and switched to in
      // one step by the daemon; the files stay as they are. The edited text is sent there, naming that branch, with the
      // prompt's images and attached files. The original stays a version to switch back to.
      editPrompt: async (promptId, turnId, text) => {
        try {
          const history = await readThreadActionHistory(activeThreadId, true)
          const action = editablePrompt(history, turnId)
          if (!action) throw new Error("This message can't be edited now.")
          // The prompt's images and files go with the edit. They are read now, before the switch puts back the
          // conversation from before the prompt; an image known here by name only (another computer's thread) is
          // fetched first, and when one cannot be, nothing changes and the line names it. The editor shows only the
          // text, so the files are named again after it.
          const prompt = pane.getState().messages.find((message) => message.id === promptId && message.role === 'user')
          const original = prompt?.images ?? []
          const files = attachedFilesIn(prompt?.content ?? '')
          const content = files.length ? [text.trim(), formatAttachedFilesMarker(files)].filter(Boolean).join('\n\n') : text
          const { images, missing } = await withAllImageBytes(original, (index) => window.mousse.threads.messageImage(activeThreadId, promptId, index))
          if (missing.length) throw new Error(imagesNotSentLine(missing))
          const { branch } = await window.mousse.actions.fork({
            threadId: activeThreadId, actionId: action.id, at: 'start', activate: true, name: 'Edited', expectedJournalGeneration: history.journalGeneration
          }) as { branch: { id: string } }
          invalidateThreadActionHistory(activeThreadId)
          await sendMessage(content, chatMode, images.length ? images : undefined, activeThreadId, undefined, branch.id)
        } catch (error) {
          showToast({ tone: 'error', message: readableError(error, "The edited message wasn't sent. Try again.") })
          throw error
        }
      }
    })
    return {
      ...actions,
      stopCompaction: () => void window.mousse.threads.stopCompaction(activeThreadId).catch(() => undefined),
      ...(rollback ? { rollback } : {}),
      // Reply: the message's opening becomes this thread's reply, in place of any other, and the composer takes focus.
      // A thread only watched takes no messages, so it offers no Reply.
      ...(watchOnly ? {} : {
        reply: ({ messageId, text }: { messageId: string; text: string }) => {
          const opening = replyOpening(text)
          if (!opening) return
          setComposerReply(activeThreadId, { messageId, text: opening })
          setReplyFocusKey((count) => count + 1)
        }
      }),
      // A reply's quote of an older message of a long thread loads the pages before the loaded ones, one at a time.
      // The thread pane's store keeps no pages of its own.
      ...(pane === useAppStore ? {
        loadEarlier: async () => {
          const state = useAppStore.getState()
          const earlier = state.activeThreadId === activeThreadId ? state.earlierByThread[activeThreadId] : undefined
          if (!earlier) return false
          await loadEarlierPage(activeThreadId, earlier.before)
          return true
        }
      } : {})
    }
  }, [activeThreadId, resendBusy, sendMessage, chatMode, rollback, watchOnly, pane])

  // Compact now (the composer's chip, the context popover): it starts at once and runs while the person types.
  // Until the daemon's compaction row arrives, and while the request is out, the chip reads Compacting….
  // Never offered beside work in progress: a running turn, or working subagents whose results come back to this thread.
  const subagentsWorking = threadSubagents.some(isWorkingSubagent)
  // The composer works as the thread shows: while it is working or waiting (its subagents, a turn ending, a turn that
  // started elsewhere), it offers Queue and Steer and a send follows them, even when this window has no running turn.
  // A prompt sent here counts from the send: its turn may not be reported running for a moment yet.
  const promptOnTheWay = activeThreadId !== null && promptThreadsOnTheWay.has(activeThreadId)
  // Activity is a separate push and may still describe the turn we just stopped.
  const activityWorking = turnPhase === 'stopped' ? hasStoppableWork(backgroundWork) : isThreadActivityActive(activeThreadActivity)
  const composerWorking = turnActive || loading || promptOnTheWay || activityWorking || subagentsRunning
  const [compactingThread, setCompactingThread] = useState<string | null>(null)
  const handleCompactNow = useCallback(() => {
    const threadId = activeThreadId
    if (!threadId || turnActive || loading || subagentsWorking) return
    setCompactingThread(threadId)
    // The compaction rows already in the conversation: a new one means this compaction started, and its row says how it ended.
    const compactionRows = () => pane.getState().messages.filter((message) => message.kind === 'context_compaction').map((message) => message.id)
    const rowsBefore = new Set(compactionRows())
    void window.mousse.threads.compact(threadId)
      .catch((error: unknown) => {
        // Only a refusal before the compaction started is said here, and only on the thread that asked.
        const line = compactNowFailureLine(error)
        if (!line) console.warn('[compact] Compact now got no answer', { threadId, error: errorText(error) })
        else if (pane.getState().activeThreadId === threadId && compactionRows().every((id) => rowsBefore.has(id))) setSendError(line, error)
      })
      .finally(() => setCompactingThread((current) => (current === threadId ? null : current)))
  }, [activeThreadId, turnActive, loading, subagentsWorking])

  // What composer commands act on: this thread (none yet on a blank chat) and whether a turn is running.
  const slashCommandEnv = (hasAttachments: boolean): SlashCommandEnv => ({
    threadId: newChat ? null : activeThreadId,
    turnActive: turnActive || loading,
    hasAttachments,
    openUsage: () => window.dispatchEvent(new Event('mousse:open-usage')),
    stop: handleStop,
    steer: (text) => window.mousse.orchestrator.steer(text, activeThreadId ?? undefined),
    // On the computer the chat runs on, as a new chat there.
    newThread: async (title) => { await window.mousse.threads.createAndSelect(title, undefined, remoteNode ? { node: remoteNode } : undefined) },
    clearContext: async (threadId) => { await window.mousse.threads.clearContext(threadId) },
    // A compaction that got no answer in time may still be running; its row in the conversation says how it ends.
    compact: async (threadId, focus) => {
      try {
        await window.mousse.threads.compact(threadId, focus)
      } catch (error) {
        if (!isRequestTimeout(error)) throw error
        console.warn('[compact] /compact got no answer', { threadId, error: errorText(error) })
      }
    },
    fork: async (threadId) => { await window.mousse.threads.fork(threadId) },
    rename: async (threadId, title) => { await window.mousse.threads.rename(threadId, title) },
    // The sidebar cancels the event when it opened the thread's rename box.
    openRename: (threadId) => !window.dispatchEvent(new CustomEvent('mousse:rename-thread', { detail: { threadId }, cancelable: true })),
    goal: (threadId, action, text) => window.mousse.platformRequest.request<{ text?: string }>('threads.goal', { threadId, action, ...(text !== undefined ? { text } : {}) }),
    openSecform: (threadId, spec) => setSecform({ threadId, fields: spec.fields })
  })

  // A message sent from the warm start (WarmChat) while the window was connecting goes once, as an ordinary send of the
  // thread's draft, as soon as this chat has read the profile's settings. A send held for another thread is dropped;
  // its text stays in that thread's draft.
  const handleSendRef = useRef<typeof handleSend | null>(null)
  const selectionRead = profileDefault !== undefined
  useEffect(() => {
    if (sidePanel || !workspaceReady || !selectionRead) return
    if (pane.getState().takeWarmSend(activeThreadId)) void handleSendRef.current?.()
  }, [workspaceReady, selectionRead, activeThreadId, sidePanel, pane])
  /**
   * Sends the composer's message. `text` sends those words in place of the draft (voice chat's spoken turn): the same
   * path, but words refused never come back to the composer. Resolves true once the message, an answer to the open
   * questions or a composer command was taken; anything else was refused or stopped and said so. `onThread` names the
   * thread a new chat's send made, just before the chat moves to it.
   */
  const handleSend = async (skillMode?: SkillChatMode, options?: { steer?: boolean; skipQuestions?: boolean; spoken?: true; text?: string; onAdmitted?: () => void; onThread?: (threadId: string) => void }): Promise<boolean | undefined> => {
    if (!pane.getState().workspaceReady) return
    // A first message for another computer runs in a mode its rules decide. Send is held until they are read; a message
    // that comes another way (spoken) waits for them here, then goes through the Send of the render that has them. A
    // chat left meanwhile sends nothing.
    if (remoteModeUnread && (newChat || sendingFirst)) {
      const shown = activeThreadId
      const read = await new Promise<boolean>((resolve) => remoteRulesWaiters.current.add(resolve))
      const now = pane.getState()
      if (!read || now.profileId !== profileId || now.activeThreadId !== shown) return
      return handleSendRef.current?.(skillMode, options)
    }
    const spokenText = options?.text
    const draft = spokenText ?? storedDraft(composerId)
    // The thread's reply opens a typed message (`lib/composerReply.ts`); spoken words go without it. Set once the
    // message is known to be an ordinary one: a composer command leaves the reply for the next message.
    const replying = spokenText === undefined ? composerReplyFor(activeThreadId) : undefined
    let replySent: ComposerReply | undefined
    // Kept with the thread it was picked in, so it comes back there even when another thread is shown by then.
    const restoreReply = () => {
      if (replySent && activeThreadId && pane.getState().profileId === profileId) restoreUnsentReply(activeThreadId, replySent)
    }
    // A thread on another computer gets its files (and long pastes) with the message, within what one message carries
    // there. Checked when they are attached; again here for files attached while the chat was for this computer.
    const remoteRefusal = remoteNode ? admitAttachments([], attachedFiles, { remote: true }).refusal : undefined
    if (remoteRefusal) {
      setSendError(remoteRefusal)
      return
    }
    // A file or project of another computer than the one the chat runs on, added before the new chat was moved, goes
    // nowhere its agent can open: refused as when it is added.
    const foreignReference = references.map((reference) => referenceRefusal(reference, remoteNode, computerName)).find(Boolean)
    if (foreignReference) {
      setSendError(foreignReference)
      return
    }
    const startingBlank = newChat
    let targetThreadId = activeThreadId
    // The composer's own key at the click: what is put back before the chat is made goes there (a new incognito chat's
    // own key, never the ordinary blank composer's).
    const startComposerId = composerId
    // A quick action may already be preparing this new chat; a second send would create another thread.
    if (firstSendShown || isWorkspacePending(pane.getState())) return
    // Held from the click, without a render: a quick action or a second Send for this chat is refused until it ends.
    const releaseHold = startingBlank ? holdNewChat(profileId, activeThreadId) : undefined
    if (startingBlank && !releaseHold) return
    const openingThread = startingBlank && !activeThreadId ? openingThreadForSend(profileId, workspace) : undefined
    // The create can fail before this Send reaches workspace preparation.
    if (openingThread) void openingThread.catch(() => undefined)
    // Only this send's own lock is cleared, never one a quick action set.
    let locked = false
    const lockWorkspace = () => {
      locked = true
      pane.getState().setWorkspacePending(profileId, activeThreadId, true)
    }
    const releaseWorkspacePending = () => {
      if (!startingBlank) return
      releaseHold?.()
      if (!locked) return
      locked = false
      const store = pane.getState()
      store.setWorkspacePending(profileId, activeThreadId, false)
      store.setWorkspacePending(profileId, targetThreadId, false)
    }
    const stillVisible = () => {
      const store = pane.getState()
      return store.profileId === profileId && store.activeThreadId === targetThreadId &&
        (targetThreadId !== null || (store.openingThreadId === null && composerIdOf(store) === startComposerId))
    }
    let pendingRow: PendingThreadRow | undefined
    // The message as shown in the transcript from the click, and the threads it was shown in (the chat at the click,
    // then the thread made for it).
    let firstPrompt: ShownFirstPrompt | undefined
    const firstPromptIn = new Set<string | null>([activeThreadId])
    // What was typed while the row's frame was drawn (the composer is not locked yet): kept when the send clears it.
    let typedMeanwhile = ''
    // On a thread already made, what was typed after the click while the send was still being prepared (references,
    // files, a command, the model it runs on): the clear keeps it as the start of the next message. Spoken words were
    // never the draft, so whatever the draft holds (text an applet added during voice chat) stays as it is.
    const typedSince = () => {
      const now = storedDraft(composerId)
      return spokenText !== undefined ? now : startingBlank ? '' : typedAfterSend(draft, now)
    }
    let keptTyped = ''
    const clearSent = (releaseUrls?: boolean) => {
      keptTyped = typedSince()
      clearComposer(releaseUrls)
      if (keptTyped) setInput(keptTyped)
      if (replySent && activeThreadId) clearSentReply(activeThreadId, replySent)
    }
    // A message that did not go comes back to the composer: ahead of what the clear kept, as the draft was; never over
    // a message typed since.
    const unsentText = (current: string, sent: string) =>
      spokenText !== undefined ? current : !current || current === sent ? draft : keptTyped && current === keptTyped ? draft + keptTyped : current
    // A file from outside the thread's folder goes as a copy kept with the thread (`composerFilePaths`). Until the
    // message may have left (`copies.mayHaveGone`), a send that stops removes the copies again; one refused for certain
    // afterwards does too (`copies.refused`). A send whose outcome is unknown keeps them.
    let copies: { files: typeof attachedFiles; threadId: string | null; paths: ReadonlyMap<string, string>; mayHaveGone: boolean; refused: boolean } | undefined
    const mayHaveGone = () => { if (copies) copies.mayHaveGone = true }
    const refusedForCertain = () => { if (copies) copies.refused = true }
    try {
    // The thread this send starts is listed now, before anything below awaits: the sidebar paints its row in the next
    // frame, named from the prompt and Working, and the thread's own row takes its place when the service lists it.
    pendingRow = startingBlank
      ? pendingThreadRow({
        profileId,
        text: draft,
        attached: attachedFiles.length > 0 || voiceMessages.length > 0 || browserElements.length > 0 || references.length > 0,
        shown: activeThread,
        reuses: Boolean(activeThread) && !composerCreatesThread(activeThread, workspace),
        workspace,
        threads: pane.getState().threads
      })
      : undefined
    if (pendingRow) {
      addPendingThreadRow(pendingRow)
      // The message shows in the transcript in the same frame, under Working (from the click) and Starting…, while its
      // thread is made and set up. Its files and images join it when the send paints it with them.
      const shown = removeInlineSkillToken(buildComposerMessageContent(draft, [], voiceMessages, browserElements), enabledSkills).trim()
      if (shown) {
        firstPrompt = { id: `optimistic:${crypto.randomUUID()}`, at: new Date(pendingRow.at).toISOString(), taken: false }
        pane.getState().addMessage({ id: firstPrompt.id, role: 'user', content: shown, timestamp: firstPrompt.at })
        const shownId = firstPrompt.id
        const sentMode = shownPermissionMode
        setFirstSendIds((current) => new Map(current).set(shownId, sentMode))
      }
      // Locking the composer redraws the whole chat, so it waits for the row's frame; the hold above stops a second send.
      await afterNextPaint()
      // Read before the lock: a locked composer shows no draft.
      const typedNow = storedDraft(composerId)
      lockWorkspace()
      typedMeanwhile = typedAfterSend(draft, typedNow)
    } else if (startingBlank) lockWorkspace()
    const resolutionProfile = profileId
    const resolutionThread = activeThreadId
    const resolvedReferences = await resolveChatReferences(references)
    if (pane.getState().profileId !== resolutionProfile || pane.getState().activeThreadId !== resolutionThread) return
    // Before anything is set up or uploaded: whether that computer's Mousse takes these files at all. A long paste to
    // one that takes none goes in the message as text, as before; any other file is refused with what to do.
    let inlinePastes: typeof attachedFiles = []
    const routedNow = remoteNode ? routedFiles(attachedFiles) : []
    if (remoteNode && routedNow.length) {
      const takes = await remoteThreadFiles(remoteNode)
      if (pane.getState().profileId !== resolutionProfile || pane.getState().activeThreadId !== resolutionThread) return
      const outdated = `Update Mousse on ${computerName(remoteNode)} to send it files.`
      if (takes && !takes.files) {
        if (!routedNow.every((attached) => attached.pastedText)) {
          setSendError(outdated)
          return
        }
        inlinePastes = routedNow
      } else if (takes && !takes.videos && threadFilesHaveVideo(routedNow.map((attached) => ({ name: routedFileName(attached) })))) {
        setSendError(outdated)
        return
      }
    }
    // The images as prepared when they were attached (nothing is fitted again here); one made smaller also goes as its
    // original file. Send is disabled until they are ready, so this is null only after a change in the same moment.
    const fitted = preparedSend(attachedFiles, preparation.snapshot)
    if (!fitted) return
    // To a thread on another computer, files go with the message (`files`), and that computer names them in its text.
    // Only a file given back from a message queued there is already there, and goes as its path.
    const routedAttachments = remoteNode ? routedFiles(fitted.files).filter((attached) => !inlinePastes.includes(attached)) : []
    const pathFiles = routedAttachments.length || inlinePastes.length
      ? fitted.files.filter((attached) => !routedAttachments.includes(attached) && !inlinePastes.includes(attached))
      : fitted.files
    // Files other than images go as paths: a pasted one is written to a temporary file first.
    // Staged under the composer's own key: a new incognito chat's go with its key, never with the ordinary blank's.
    const filePaths = await composerFilePaths(pathFiles, startComposerId)
    copies = { files: pathFiles, threadId: startComposerId, paths: filePaths, mayHaveGone: false, refused: false }
    const routedPayloads = routedAttachments.length ? await routedFilePayloads(routedAttachments) : []
    const pastedTexts = await Promise.all(inlinePastes.map(async (attached) => ({ name: attachedFileName(attached), text: await attached.file.text() })))
    if (pane.getState().profileId !== resolutionProfile || pane.getState().activeThreadId !== resolutionThread) return
    let text = removeInlineSkillToken(
      buildComposerMessageContent(draft, pathFiles, voiceMessages, browserElements, resolvedReferences, filePaths, pastedTexts),
      enabledSkills
    )
    // The service refuses a longer message with a raw error; say what to do instead.
    if (text.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) {
      setSendError(pastedTexts.length ? REMOTE_PASTE_TOO_LONG : MESSAGE_TOO_LONG)
      return
    }
    const images = fitted.images
    if (!stillVisible()) return
    const trimmed = text.trim()

    // Composer commands run here before they can become an ordinary agent prompt
    // (`lib/slashCommands.ts`). The usage dialog intentionally contains every configured provider.
    const attached = images.length > 0 || attachedFiles.length > 0 || voiceMessages.length > 0 || browserElements.length > 0 || resolvedReferences.length > 0
    const command = await runSlashCommand(trimmed, slashCommandEnv(attached))
    // A command's earlier answer (`/goal` alone) is about what was true then.
    if (command) setCommandInfo(null)
    // A reply's quote opens an ordinary message, as a Markdown quote the sent bubble shows as its pill.
    if (!command && replying) {
      text = withReplyQuote(text, replying)
      if (text.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) {
        setSendError(pastedTexts.length ? REMOTE_PASTE_TOO_LONG : MESSAGE_TOO_LONG)
        return
      }
      replySent = replying
    }
    // What a steer sends: the message with its reply's quote.
    const sentTrimmed = text.trim()
    // A retry of a send-with-Steer must take the receipt-based path even if the reply now takes direct Steer: here or on
    // another computer, with the same files, it goes again with its request id and the run it was for.
    let retrySteer: SteerRetry | undefined
    if (!command && activeThreadId && sendIds.current.hasRetry) {
      const signature = await sendSignature(profileId, activeThreadId, text, skillMode ?? chatMode, images, true, routedPayloads)
      if (!stillVisible()) return
      const retry = sendIds.current.retry(signature)
      if (retry) retrySteer = { signature, ...retry }
    }
    let steerQueued = false
    // A steer the turn could not take yet, painted in the reply since the click: the send below keeps that row.
    let steerShown: string | null = null
    // `/goal <text>` on a new chat: the text is the first message, and the goal of the thread the send makes.
    let goalToAdopt: string | undefined
    if (command) {
      if (command.kind === 'done' || command.kind === 'info') mayHaveGone()
      if (command.kind === 'done') {
        setInput(typedSince())
        return true
      }
      if (command.kind === 'info') {
        setInput(typedSince())
        if (stillVisible()) setCommandInfo(command.message)
        return true
      }
      if (command.kind === 'keep') return
      if (command.kind === 'refused') {
        if (stillVisible()) setSendError(command.message, command.cause)
        return
      }
      // A /steer no turn took: next-turn guidance, sent as an ordinary message.
      text = command.text
      if (command.adoptGoal) goalToAdopt = command.text
    } else if (retrySteer || (options?.steer && !skillMode && !trimmed.startsWith('/') && (
      images.length > 0 || routedPayloads.length > 0 || (activeThreadId &&
        (turnState?.phase === 'queued' || (promptThreadsOnTheWay.has(activeThreadId) && !replyTakesSteer)))
    ))) {
      // While the run starts, send the Steer with the message. The same send also carries images.
      steerQueued = true
    } else if (options?.steer && !skillMode && images.length === 0 && !routedPayloads.length && trimmed && !trimmed.startsWith('/')) {
      // Steer (Ctrl/Cmd+Enter) during a run: the text goes into the running turn instead of the queue. The composer
      // clears at once, as a send does: what is typed while this steer is on its way is the next message, and a clear
      // when the steer answers would wipe it.
      clearSent(false)
      const steerThread = activeThreadId
      const seenBefore = new Set(pane.getState().messages.map((message) => message.id))
      // It shows in the reply at once, as sent, until the copy the service writes there arrives.
      const steerRow = steerThread && steerThread === queue.threadId ? queue.beginComposerSteer(sentTrimmed) : null
      let steered: OrchestratorSteerResult
      mayHaveGone()
      try {
        steered = await window.mousse.orchestrator.steer(sentTrimmed, steerThread ?? undefined)
      } catch {
        // No answer: the steer may have reached the reply. It is not sent again (it would run twice); the thread is
        // read again, and the text comes back to the composer only if it did not arrive.
        steered = 'uncertain'
      }
      // Not taken yet: it stays in the reply while it is queued and sent now below (a timer takes it out if no send follows).
      if (steerRow) queue.endComposerSteer(steerRow, steered === true || steered === false)
      if (steerRow && steered === false) steerShown = steerRow
      if (steered && typeof steered === 'object' && steered.refused) {
        refusedForCertain()
        restoreReply()
        if (stillVisible()) {
          setSendError(steered.message || STEER_NOT_ARRIVED)
          setInput((current) => unsentText(current, trimmed))
        }
        return
      }
      if (steered === 'uncertain') {
        setSendError(STEER_UNCONFIRMED)
        if (steerThread) {
          void settleUncertainSend({
            refresh: () => window.mousse.threads.select(steerThread),
            arrived: async () =>
              pane.getState().messages.some((message) => message.role === 'user' && !seenBefore.has(message.id) && message.content.trim() === sentTrimmed) ||
              (await window.mousse.queue.list(steerThread)).some((item) => item.content.trim() === sentTrimmed),
            dropOptimistic: () => {}
          }).then((outcome) => {
            if (outcome === 'missing') restoreReply()
            if (!stillVisible()) return
            if (outcome === 'missing') {
              setSendError(STEER_NOT_ARRIVED)
              setInput((current) => unsentText(current, trimmed))
            } else if (outcome === 'arrived') {
              setSendError(null)
              releaseComposerUrls()
            }
          })
        }
        // It may have arrived; it is not sent again.
        return true
      }
      if (steered === 'queued') {
        // Not steered: the running turn could not take it, so it waits at the end of the queue. Said, not hidden.
        setSendError(STEER_QUEUED)
        releaseComposerUrls()
        return true
      }
      if (steered) {
        releaseComposerUrls()
        return true
      }
      // The turn cannot take it yet (it is still being set up, or it was stopped): it is queued and sent now, so it
      // goes into the turn as soon as it runs, or first.
      steerQueued = true
    }

    if (!text && images.length === 0 && !routedPayloads.length) return

    // Questions open above the composer: the message, with its images and files, answers the question the card
    // shows, and the card moves on to the next unanswered one. Answering the last one submits all the answers, once,
    // each question with its own images. The card's "Skip questions and send" sends it as usual instead.
    const asked = questionsTakeMessage && !options?.skipQuestions && !retrySteer ? pendingQuestions : null
    const card = questionCardRef.current
    // An answer to another computer's question carries text and images only: its files would be lost.
    if (asked && card && routedPayloads.length) {
      setSendError(REMOTE_ANSWER_FILES)
      return
    }
    if (asked && card && (text || images.length > 0)) {
      // It answers a question instead: it is not on its way into the reply.
      if (steerShown) queue.endComposerSteer(steerShown, false)
      mayHaveGone()
      const answered = card.answerWithMessage(text, images)
      if (!answered) {
        clearSent()
        return true
      }
      const outcome = await window.mousse.orchestrator.answerQuestionsDetailed(
        asked.requestId,
        answered.answers,
        questionAnswerThreadId(asked, activeThreadId),
        answered.attachments
      )
      // Not through yet, or refused on the way: the questions still wait, and the message stays in the composer.
      if (answerStillWaits(outcome)) {
        setSendError(describeAnswerOutcome(outcome) ?? 'Couldn’t send your answer. Try again.')
        return
      }
      setPendingQuestions((current) => (current?.requestId === asked.requestId ? null : current))
      if (outcome.ok) {
        clearSent()
        return true
      }
      // Another client answered first or the request was closed: say so and keep the message.
      const refusal = outcome.reason === 'expired' ? null : describeAnswerOutcome(outcome)
      if (refusal) {
        setSendError(refusal)
        return
      }
      // The questions closed before the answer arrived: the message goes to the thread as usual.
      if (!stillVisible()) return
    }

    // What the first turn of a new chat is bound to (`expect`): the daemon runs nothing on other settings.
    let bound: SendExpectation | undefined
    let autoModelRevision: number | undefined
    if (newChat && !retrySteer) {
      // What the composer shows at this click, read before anything below awaits.
      const wanted = selectedProviderId && selectedModelId
        ? { ...selectionFor(selectedProviderId, selectedInstanceId), ...pickedSelection(selectedModelId) }
        : undefined
      const shownMode = shownPermissionMode
      const lastPickedModeShownAtClick = lastPickedModeShown
      const shownThread = activeThread
      const picked: Array<'model' | 'permissionMode'> = [...(pickedModel ? ['model' as const] : []), ...(pickedMode ? ['permissionMode' as const] : [])]
      const computer = workspace.node ? pickedDeviceName : 'this computer'
      let made: Thread | undefined
      const actions = composerThreadActions()
      const row = pendingRow
      // A thread made after the composer moved on is listed as made until the service pushes it.
      const listIfMissing = (thread: Thread) => {
        const store = pane.getState()
        if (store.profileId === profileId && !store.threads.some((entry) => entry.id === thread.id)) store.upsertThread(thread)
      }
      // Apply this draft's workspace before sending; a project change creates a
      // new hidden draft instead of moving another thread's transcript storage.
      // A thread made on this computer is made with the shown model and permission mode, so nothing is left to set.
      const created = openingThread ? await openingThread : undefined
      const reuse = created && (pane.getState().threads.find((thread) => thread.id === created.id) ?? created)
      if (!stillVisible()) return
      let prepared = reuse
      const activate = (thread: Thread) => {
        made = thread
        const store = pane.getState()
        store.upsertThread(thread)
        // Move the staged prompt and media with this draft when its project changes.
        // A selection/model failure must leave the prompt recoverable on the new thread.
        // A new incognito chat's draft was already given to the chat, tabs and session included (`adoptIncognitoDraft`, in
        // `prepareComposerThread`); these clear only the composer's own key, never the ordinary blank composer's for it.
        store.setComposerDraft(thread.id, spokenText === undefined ? draft : '')
        store.clearComposerDraft(startComposerId)
        references.forEach((reference) => store.addComposerReference(thread.id, reference))
        store.clearComposerReferences(startComposerId)
        browserElements.forEach((element) => store.addBrowserElementAttachment(thread.id, element))
        store.clearBrowserElementAttachments(startComposerId)
        store.setComposerWorkspaceDraft(startComposerId)
        mediaByThreadRef.current[thread.id] = { files: attachedFiles, voice: voiceMessages }
        mediaByThreadRef.current[composerMediaKey(startComposerId)] = { files: [], voice: [] }
        activeMediaKeyRef.current = thread.id
        targetThreadId = thread.id
        store.setWorkspacePending(profileId, thread.id, true)
        // The message shown since the click moves with the chat to its thread.
        const carried = firstPrompt ? store.messages.find((message) => message.id === firstPrompt?.id) : undefined
        if (carried) firstPromptIn.add(thread.id)
        options?.onThread?.(thread.id)
        store.switchToThread(thread.id, carried ? { carry: [carried] } : undefined)
      }
      // A chat there made while this message was typed is the one it is sent to (`remoteChatPreparation.ts`).
      const early = remoteDraft ? takeRemoteChat(activeThreadId ?? '__blank__', workspace, (id) => pane.getState().threads.find((thread) => thread.id === id)) : undefined
      const create = async (...args: Parameters<typeof actions.create>) => (await early) ?? actions.create(...args)
      const id = await prepareComposerThread({
        thread: activeThread ?? reuse,
        workspace,
        started: true,
        ...actions,
        // The pending row becomes the made thread's row, whatever the composer shows by the time it is made.
        create: row ? async (...args: Parameters<typeof actions.create>) => claimPendingThreadRow(row.key, await create(...args), listIfMissing) : create,
        update: (thread) => {
          if (thread.id === reuse?.id) prepared = thread
          actions.update(thread)
        },
        shown: { ...(wanted ? { model: wanted } : {}), ...(!remoteDraft ? { permissionMode } : {}) },
        picked,
        stillVisible,
        activate
      })
      if (prepared && id === prepared.id && stillVisible()) {
        // New Thread already made the compatible empty draft. Keep its id for this Send.
        if (row) claimPendingThreadRow(row.key, prepared, listIfMissing)
        activate(prepared)
        void actions.select(id).catch(() => undefined)
      }
      if (!id) return
      if (!stillVisible()) return
      // Files pasted before the chat had an id were staged under `new` (or the empty thread shown at the click): they
      // move to the chat's own folder, which goes with the chat, and the message names them there.
      if (id !== activeThreadId) {
        text = withMovedFilePaths(text, await adoptStagedFiles(startComposerId, id))
        if (!stillVisible()) return
      }
      // The thread as read once: what its creation answered, else the empty thread shown at the click. Never the store
      // after an await, where another window's update would stand in for what was shown. Without a revision, it is
      // read from the computer that runs it first.
      let base: Thread | undefined = made ?? (shownThread?.id === id ? shownThread : undefined)
      if (typeof base?.settingsRevision !== 'number') {
        const fresh = await window.mousse.threads.get(id).catch(() => null)
        if (!stillVisible()) return
        if (!fresh || typeof fresh.settingsRevision !== 'number') {
          const code = fresh ? 'computer_outdated' : 'failed'
          setSendError(setupRefusalLine(code, computer), setupRefusalCause(code, computer))
          return
        }
        base = fresh
      }
      let revision = base.settingsRevision!
      // In this same send, the thread is given what was picked for it and it lacks (the shown model on a thread made on
      // another computer, and a mode picked for it there), each set only on the revision this send last read. Any refusal
      // sends nothing, drops the picks, and leaves the composer showing what the thread really has.
      const setup: ThreadSetup = {
        ...(wanted && !sameModel(base.modelOverride, wanted) ? { model: wanted } : {}),
        // The mode shown, where the thread may lack it: on another computer the one picked or remembered for it (held to
        // the limit that computer gives this device), here the last pick on an empty thread reused for the chat.
        ...((remoteDraft ? (pickedMode || rememberedRemoteMode) : lastPickedModeShownAtClick) && base.permissionMode !== shownMode ? { permissionMode: shownMode } : {})
      }
      if (needsSetup(setup)) {
        const result = await window.mousse.threads.applySettings(id, setup, revision)
        if (!stillVisible()) return
        if (result.thread) pane.getState().upsertThread(result.thread)
        const draft = pane.getState().composerWorkspaceDrafts[id]
        if (draft) pane.getState().setComposerWorkspaceDraft(id, withoutPicks(draft))
        if (!result.ok || typeof result.thread?.settingsRevision !== 'number') {
          const code = result.ok ? 'computer_outdated' : result.code
          setSendError(setupRefusalLine(code, computer), setupRefusalCause(code, computer))
          return
        }
        revision = result.thread.settingsRevision
      }
      bound = { permissionMode: shownMode, ...(wanted ? { model: wanted } : {}), settingsRevision: revision }
    } else if (!retrySteer && autoModel && activeThreadId) {
      // A thread without a model of its own would run on the unusable default: give it the shown one.
      const updated = await window.mousse.threads.setModel(activeThreadId, autoModel)
      if (!stillVisible()) return
      if (updated) storeSavedModel(activeThreadId, updated)
      if (typeof updated?.settingsRevision === 'number') autoModelRevision = updated.settingsRevision
    }
    // A thread made for its first message is listed at once, so after a failed selection, a reload or another route in
    // it is no longer a "new chat" here; its first message is bound all the same (`Thread.firstSendPending`). Bound to
    // what this composer showed at the click (render-time values, never the store after an await): a change made in
    // another window since is refused by the service, and the composer then shows it.
    // The service clears the flag once the first message is saved, so it, not the transcript this window holds, decides.
    // A turn already under way (the first one still setting up its worktree, say) means this message is not the first:
    // it is sent unbound and queued, as any other.
    if (!bound && !newChat && !retrySteer && activeThreadId && activeThread && sendIsFirst(activeThread, turnState?.phase, activeThreadActivity)) {
      const shownModel = autoModel ?? (selectedProviderId && selectedModelId
        ? { ...selectionFor(selectedProviderId, selectedInstanceId), ...pickedSelection(selectedModelId) }
        : undefined)
      const revision = autoModelRevision ?? activeThread.settingsRevision
      bound = {
        permissionMode: shownPermissionMode,
        ...(shownModel ? { model: shownModel } : {}),
        ...(typeof revision === 'number' ? { settingsRevision: revision } : {})
      }
    }

    // Clear only after we accept the send/queue path (control commands already cleared above).
    // A skill chip attached in the composer applies to this prompt only —
    // the global chat mode is left untouched.
    clearSent(false)
    // Thread preparation is complete. The send promise lasts for the entire
    // first turn, so it must not keep typing, queueing, or Stop disabled.
    releaseWorkspacePending()
    const restoreUnsent = () => {
      flushComposerDraft()
      const state = pane.getState()
      if (state.profileId !== profileId) return
      const owner = targetThreadId ?? startComposerId
      const key = composerMediaKey(owner)
      const current = state.composerDrafts[key] ?? ''
      state.setComposerDraft(owner, spokenText === undefined && current && current !== text && current !== keptTyped ? [draft, current].filter(Boolean).join('\n\n') : unsentText(current, text))
      if (key === activeMediaKeyRef.current) {
        setAttachedFiles((files) => [...attachedFiles, ...files])
        setVoiceMessages((voice) => [...voiceMessages, ...voice])
      } else {
        const media = mediaByThreadRef.current[key] ?? EMPTY_COMPOSER_MEDIA
        mediaByThreadRef.current[key] = { files: [...attachedFiles, ...media.files], voice: [...voiceMessages, ...media.voice] }
      }
      browserElements.forEach((element) => state.addBrowserElementAttachment(owner, element))
      resolvedReferences.forEach((reference) => state.addComposerReference(owner, reference))
      restoreReply()
    }
    if (typedMeanwhile) setInput(typedMeanwhile)
    // `/goal` on a new chat: the goal is set before its text is sent, so the first turn runs under it and its end decides.
    const goalThread = goalToAdopt ? targetThreadId : null
    mayHaveGone()
    if (goalToAdopt && goalThread) {
      try {
        await window.mousse.platformRequest.request('threads.goal', { threadId: goalThread, action: 'adopt', text: goalToAdopt })
      } catch (error) {
        if (stillVisible()) {
          setSendError(sendErrorLine(error), error)
          restoreUnsent()
        }
        return
      }
    }
    // The composer is clear and the send paints the message from here: the chat is no longer a new one.
    if (firstPrompt) {
      const shownId = firstPrompt.id
      setFirstSendIds((current) => withoutFirstSend(current, shownId))
    }
    const routed = routedPayloads.length ? { files: routedPayloads } : undefined
    const sent = await sendMessage(text, skillMode ?? chatMode, images, targetThreadId, restoreUnsent, undefined, bound,
      steerShown ? { row: steerShown } : steerQueued, firstPrompt, {
        runId: hasAdmittedTurn ? turnRunId ?? undefined : undefined,
        retry: retrySteer
      }, undefined, { ...options, ...(routed ? { routed } : {}) })
    // Refused: nothing runs, so the goal set for it goes too. (An unconfirmed send may have arrived; it keeps the goal.)
    if (goalThread && sent === false) void window.mousse.platformRequest.request('threads.goal', { threadId: goalThread, action: 'clear' }).catch(() => undefined)
    if (sent === false) {
      refusedForCertain()
      restoreUnsent()
      return
    } else if (sent !== 'uncertain') {
      // An unconfirmed send keeps its files: they come back with the text if it did not arrive.
      releaseComposerUrls()
    }
    return true
    } catch (error) {
      // Creation and image decoding happen before clearing the draft.
      if (stillVisible()) {
        setSendError(sendErrorLine(error), error)
        setLoading(false)
      }
    } finally {
      releaseWorkspacePending()
      if (copies && (!copies.mayHaveGone || copies.refused)) discardComposerCopies(copies.files, copies.threadId, copies.paths)
      // Not sent (a failed create or setup, a refusal, the chat left): the message leaves the transcript, so its
      // Working time stops, and the composer, which kept it with its files, shows it again.
      if (firstPrompt && !firstPrompt.taken) {
        const shownId = firstPrompt.id
        for (const threadId of firstPromptIn) pane.getState().dropMessage(threadId, shownId)
        setFirstSendIds((current) => withoutFirstSend(current, shownId))
      }
      // Sent (this lasts the first turn) or not: the thread list lists the thread from now on. A send that stopped
      // first (a failed create, a refusal shown above the composer, which keeps the prompt) takes the row away; a
      // thread the service made already is listed (claimed above).
      if (pendingRow) dropPendingThreadRows([pendingRow.key])
    }
  }

  // The picker stays open on a model click; a level or speed in it closes it (`modelPickerRunSettings`).
  const handleModelSelect = async (providerId: string, modelId: string, instanceId?: string) => {
    // A read of the shown model that began before this pick must not put the previous model back.
    selectionRequestRef.current += 1
    const instance = selectionFor(providerId, instanceId)
    setSelectedLlmProvider(instance.llmProvider)
    setSelectedInstanceId(instance.instanceId)
    setSelectedModelId(modelId)
    // Stored as the model and its level apart; no level is the model's default.
    const pick = pickedSelection(modelId)
    // The next new chat on the computer this one runs on starts on it, while that computer offers it.
    pane.getState().rememberNewThreadPick(remoteNode, { model: { ...instance, ...pick } })

    // A chat whose thread is still to be made keeps the pick until a send stamps it on the new thread, which
    // also makes it what the project's next new thread starts with.
    if (createsThread || !activeThreadId || remoteDraft) {
      setComposerWorkspaceDraft(composerId, { ...workspace, model: { ...instance, ...pick } })
      // Without a project it is the last-used default for new threads at once, as a send would make it. A chat for
      // another computer takes its model there; this computer's default stays as it is.
      if (!remoteDraft && !workspace.projectId) {
        // The new default wins over the automatic model at once, not after settings reply.
        setProfileDefault({ ...instance, model: pick.model })
        void window.mousse.settings.set({
          provider: { ...instance, model: pick.model, effort: pick.effort }
        })
      }
      return
    }

    await saveThreadModel(activeThreadId, { ...instance, ...pick }, (error) => setSendError(sendErrorLine(error), error))
  }

  // The projects the toolbar offers: this computer's, or the picked computer's, which it lists with its own.
  const toolbarProjects = useMemo(
    () => workspace.node ? projects.filter((project) => project.node === workspace.node) : localProjectsOf(projects),
    [projects, workspace.node]
  )

  const toolbarGroups = useMemo(() => groupProjects(toolbarProjects), [toolbarProjects])
  const selectedGroup = toolbarGroups.groups.find((group) => group.id === toolbarGroups.groupOf.get(workspace.projectId ?? ''))
  // Keep the current folder visible if it becomes unavailable, so the draft can switch to an available sibling.
  const checkoutChoices = selectedGroup?.members.filter((checkout) =>
    checkout.id === workspace.projectId || (!checkout.offline && !checkout.notShared))

  const pickToolbarProject = (next: ComposerWorkspace) => {
    const group = toolbarGroups.groups.find((entry) => entry.id === next.projectId)
    const checkout = group && newThreadCheckout(group, pane.getState().threads)
    pickDraftProject(checkout && checkout.id !== next.projectId
      ? workspaceWithProject(workspace, checkout.id, toolbarProjects)
      : next)
  }

  /** Remembers where a new chat was picked to run (its computer and project), so the next new thread opens there. */
  const rememberPlace = (next: Pick<ComposerWorkspace, 'node' | 'projectId'>) => {
    const state = pane.getState()
    state.setLastNewThreadProjectId(next.projectId ?? null)
    state.setLastNewThreadNode(next.node ?? null)
  }

  /** Sets the new chat's draft; the project picked is remembered for the next new thread. */
  const pickDraftProject = (next: ComposerWorkspace) => {
    setComposerWorkspaceDraft(composerId, next)
    if (next.projectId !== workspace.projectId || next.node !== workspace.node) rememberPlace(next)
  }

  /** Opens a folder as a project and makes it the new chat's project. */
  const openProjectForDraft = async () => {
    const project = await window.mousse.projects.open()
    const state = pane.getState()
    if (!project || state.profileId !== profileId || state.activeThreadId !== activeThreadId) return
    if (!state.projects.some((entry) => entry.id === project.id)) state.setProjects([...state.projects, project])
    pickDraftProject({ ...workspace, projectId: project.id })
  }

  /** Picks where the new chat runs; the project carries over only if the target lists the same Git repository. */
  const selectRunOnDevice = (node: NodeId | undefined) => {
    if (node === workspace.node) return
    setSendError(null)
    const next = workspaceOnDevice(workspace, projects, node)
    if (!node || !next.projectId) {
      setComposerWorkspaceDraft(composerId, next)
      rememberPlace(next)
      return
    }
    const destination = groupProjects(projects.filter((project) => project.node === node))
    const groupId = destination.groupOf.get(next.projectId)
    const group = destination.groups.find((entry) => entry.id === groupId)
    const checkout = group && newThreadCheckout(group, pane.getState().threads)
    const placed = checkout ? { ...next, projectId: checkout.id } : next
    setComposerWorkspaceDraft(composerId, placed)
    rememberPlace(placed)
  }

  // The computer menu follows the draft's project. Add to machine can put it on a computer that does not have it yet.
  // Which other computers have it comes from their project lists, the one store every computer picker reads.
  const { node: draftNode, projectId: draftProjectId, localProjectId: draftLocalId } = workspace
  const computerLists = useComputerProjects()
  const places = useMemo(
    () => draftProjectPlaces({ node: draftNode, projectId: draftProjectId, localProjectId: draftLocalId, worktreeEnabled: false }, projects, computerLists),
    [draftNode, draftProjectId, draftLocalId, projects, computerLists]
  )
  const draftProject = places?.source
  const addHere = places && !places.here ? localName : undefined
  const canAddToMachine = Boolean(places && addTargets(runOnDevices, places, undefined, addHere).length > 0)
  const [addingToMachine, setAddingToMachine] = useState<{ projectId: string; threadId: string | null } | null>(null)
  // Add project in an empty new chat on another computer: a folder of that computer.
  const [addingRemoteProject, setAddingRemoteProject] = useState(false)
  /** The project is on `node` now (`HERE`: this computer): the draft runs there, in it. */
  const addedToMachine = (node: string, project: Project, source?: Pick<Project, 'id' | 'path' | 'repositoryOrigin'>) => {
    const request = addingToMachine
    setAddingToMachine(null)
    const state = pane.getState()
    if (!request || state.profileId !== profileId) return
    const listed = state.projects.find((entry) => entry.id === project.id)
    const rows = state.projects.map((entry) => {
      if (entry.id === project.id) {
        const updated = withProjectReplyOrigin(entry, project)
        return project.checkoutOf && !updated.checkoutOf ? { ...updated, checkoutOf: project.checkoutOf } : updated
      }
      if (source && entry.id === source.id) return withProjectReplyOrigin(entry, source)
      return entry
    })
    if (!listed) rows.push(project)
    state.setProjects(rows)
    const draft = composerWorkspaceFor(state.composerWorkspaceDrafts[request.threadId ?? '__blank__'], state.threads.find((t) => t.id === request.threadId), rows)
    const worktreeEnabled = project.threadDefaults?.worktreeEnabled ?? draft.worktreeEnabled
    if (node === HERE) {
      setComposerWorkspaceDraft(request.threadId, { projectId: project.id, worktreeEnabled, ...(draft.localOnly ? { localOnly: true } : {}) })
      return
    }
    // The project here it was added from is remembered, so going back to this computer restores it.
    const local = isQualifiedId(request.projectId) ? {} : { localProjectId: request.projectId }
    setComposerWorkspaceDraft(request.threadId, { ...workspaceOnOtherComputer(draft, node as NodeId, project.id), worktreeEnabled, ...local })
  }

  /** Asks the picked computer to open a folder; resolves with its refusal, if any. */
  const openProjectOnRunOnDevice = async (path: string): Promise<string | undefined> => {
    const node = workspace.node
    if (!node) return 'Pick a computer first.'
    try {
      const opened = await openRemoteProject(node, path)
      if (!opened.ok) return opened.error
      const state = pane.getState()
      if (state.profileId !== profileId || state.activeThreadId !== activeThreadId) return undefined
      // This computer names the project as it lists it; the list that follows from the other computer replaces this row.
      const id = qualifyId(node, opened.project.id)
      if (!state.projects.some((entry) => entry.id === id)) state.setProjects([...state.projects, { ...opened.project, id, node }])
      // A project picked on this computer replaces the one remembered from here.
      setComposerWorkspaceDraft(composerId, { projectId: id, worktreeEnabled: workspace.worktreeEnabled, node, ...(workspace.localProjectId ? { localProjectId: workspace.localProjectId } : {}) })
      rememberPlace({ projectId: id, node })
      return undefined
    } catch (error) {
      return remoteErrorMessage(error, pickedDeviceName)
    }
  }

  // The modes picked for threads of another computer while that computer applies them, by thread, each with the request
  // it belongs to: the chip of that thread shows its pick as pending until its own request ends, wherever the window
  // is meanwhile. The ref is the same map, read at once by a second pick.
  const [remoteModesPending, setRemoteModesPending] = useState<Readonly<Record<string, { mode: PermissionMode; request: number }>>>({})
  const remoteModesPendingRef = useRef(remoteModesPending)
  const remoteModeRequests = useRef(0)
  const updateRemoteModesPending = (change: (pending: typeof remoteModesPending) => typeof remoteModesPending) => {
    remoteModesPendingRef.current = change(remoteModesPendingRef.current)
    setRemoteModesPending(remoteModesPendingRef.current)
  }
  // Applies from the next turn; a running turn and a pending approval keep what they were asked under.
  const handlePermissionSelect = async (mode: PermissionMode) => {
    // The next new chat on this computer (or the other one this chat runs on) starts in it; a thread's pick only once
    // it is taken.
    const node = remoteNode
    const remember = () => pane.getState().rememberNewThreadPick(node, { permissionMode: mode })
    // A chat whose thread is still to be made (here or on another computer): the pick waits with the draft, and goes
    // to the new thread.
    if (createsThread || remoteDraft || !activeThreadId) {
      remember()
      setComposerWorkspaceDraft(composerId, { ...workspace, permissionMode: mode })
      return
    }
    const current = pane.getState().threads.find((t) => t.id === activeThreadId)
    if (node) {
      // That computer decides (its limit for this device, a subagent's ceiling): its answer is shown, never a guess.
      const threadId = activeThreadId
      // One change at a time per thread: a second pick waits for that computer's answer to the first.
      if (remoteModesPendingRef.current[threadId]) return
      const request = ++remoteModeRequests.current
      updateRemoteModesPending((pending) => ({ ...pending, [threadId]: { mode, request } }))
      try {
        const updated = await window.mousse.threads.setPermissionMode(threadId, mode)
        remember()
        if (updated) pane.getState().upsertThread(updated)
      } catch (error) {
        setSendError(sendErrorLine(error), error)
      } finally {
        updateRemoteModesPending((pending) => {
          if (pending[threadId]?.request !== request) return pending
          const { [threadId]: _ended, ...rest } = pending
          return rest
        })
      }
      return
    }
    if (current) pane.getState().upsertThread({ ...current, permissionMode: mode })
    try {
      const updated = await window.mousse.threads.setPermissionMode(activeThreadId, mode)
      remember()
      if (updated) pane.getState().upsertThread(updated)
    } catch (error) {
      // The daemon refused (a subagent above its ceiling): show what the thread really has.
      if (current) pane.getState().upsertThread(current)
      setSendError(sendErrorLine(error), error)
    }
  }

  // A thread of another computer runs in that computer's default mode unless it has its own, and never above what
  // that computer lets this device have: show that, not this computer's default.
  const remoteComputer = useComputer(remoteNode)
  const remoteProjectMode = remoteProjectDefaults?.permissionMode ?? undefined
  // A new chat there with no mode picked and none set for its project starts in the mode last picked for that computer.
  const rememberedRemoteMode = remoteNode && createsThread && !remoteProjectMode ? lastPickedMode : undefined
  // Every mode there is held to that computer's default and its limit for this device: until its rules are read the chip
  // shows no mode, as for this computer's unread default (`modeUnread`), and a first message waits for them.
  const remoteModeUnread = Boolean(remoteNode && !remoteOptions.loaded)
  const modePendingHere = remoteNode && activeThreadId ? remoteModesPending[activeThreadId] : undefined
  const remoteMode = remoteNode
    ? remotePermissionView({
        threadMode: pickedMode ?? (createsThread ? (remoteModeUnread ? undefined : remoteProjectMode ?? rememberedRemoteMode) : activeThread?.permissionMode),
        permission: remoteOptions.loaded ? remoteOptions.permission : undefined
      })
    : undefined
  const shownPermissionMode = remoteMode ? remoteMode.mode : permissionMode
  // While a first message starts, the chip shows the mode it was sent with, not the blank draft's.
  const chipPermissionMode = firstSendMode ?? modePendingHere?.mode ?? shownPermissionMode
  // The mode shown would be this profile's default (the thread has no mode of its own; a new chat has none picked or
  // remembered) and that default is not read yet: the chip shows no mode rather than one the thread may not run in, and
  // a first message, which runs only in the mode shown, waits for it.
  const modeUnread = !remoteMode && !defaultModeKnown && (createsThread ? !pickedMode && !remembered?.permissionMode && !lastPickedMode : !activeThread?.permissionMode && !(ownEmptyThread && lastPickedMode))
  const sendingFirst = sendIsFirst(activeThread, turnState?.phase, activeThreadActivity)
  const firstSendWaits = (remoteModeUnread || modeUnread) && (newChat || sendingFirst)
  const permissionPickDisabled = firstSendShown || workspacePending || (composerWorking && sendingFirst) || Boolean(modePendingHere)
  // First messages waiting in Send for that computer's rules (`handleSend`): woken once they are read, or told no when
  // the chat goes away.
  const remoteRulesWaiters = useRef(new Set<(read: boolean) => void>())
  useEffect(() => {
    if (remoteModeUnread) return
    const waiting = [...remoteRulesWaiters.current]
    remoteRulesWaiters.current.clear()
    for (const wake of waiting) wake(true)
  }, [remoteModeUnread])
  useEffect(() => () => {
    const waiting = [...remoteRulesWaiters.current]
    remoteRulesWaiters.current.clear()
    for (const wake of waiting) wake(false)
  }, [])
  const shownCeiling = remoteMode
    ? remotePermissionCeiling(activeThread?.lineage ? permissionCeiling : undefined, remoteMode.limit, remoteComputer?.name ?? UNKNOWN_COMPUTER_NAME)
    : { ceiling: activeThread?.lineage ? permissionCeiling : undefined }

  // Sending while an approval waits denies it (with the message as the reason); the composer says so.
  const approvalWaiting = permissionRequests.waiting || Boolean(pendingQuestions?.approval)
  const composerHasContent = input.trim().length > 0 || attachedFiles.length > 0

  const retryConnection = () => {
    const retryProfile = profileId
    const retryThread = activeThreadId
    // The busy state and the notice belong to the shown thread: an answer for another one changes neither.
    const shown = () => pane.getState().profileId === retryProfile && pane.getState().activeThreadId === retryThread
    setConnectionFailed(false)
    setLoading(true)
    void window.mousse.orchestrator
      .retryConnection(retryThread ?? undefined)
      .then((started) => {
        if (!shown()) return
        if (!started) setLoading(false)
        else void refreshTurnActive()
      })
      .catch(() => {
        // The service could not be asked: still not reachable.
        if (!shown()) return
        setLoading(false)
        setConnectionFailed(true)
      })
  }

  // A thread whose transcript is still loading is not empty: it shows the plain chat (no headline, logo or glow) until it lands.
  // A subagent thread is never the new-chat empty screen either.
  const newChatAnimations = usePane((s) => s.newChatAnimations)
  // A started thread of another computer with nothing to show (its computer offline) is that thread, not a new chat.
  const emptyThread = !sidePanel && !isSubagent && !isOtherComputersThread(activeThreadId, activeThread) && shownMessages.length === 0 && !transcriptPending && !openFailed && !turnActive && !loading && !showQuestions && !sendError && !connectionFailed
  // A new thread's settings (project above the composer, where it runs and Private / Archive after below) leave once the first send starts.
  const newThreadSettings = newChat && !turnActive && !loading && !firstSendShown
  // The first message shows in the transcript while its thread is made: the locked composer that still holds it (to
  // show it again if the send does not go ahead) looks empty meanwhile, so the message is not shown twice.
  const composerHeld = firstSendShown && workspacePending
  // A file the message can't take is refused as it is attached, with a line naming it above the composer.
  const attachRules = useMemo(() => ({ remote: Boolean(remoteNode), onRefused: setSendError }), [remoteNode])
  const newThreadKey = `${profileId}:${composerKey}`
  const composerDevice: ComposerDeviceProps = {
    localName,
    devices: runOnDevices,
    notSharing,
    onRefresh: refreshRunOnDevices,
    onSelect: (node) => void selectRunOnDevice(node),
    onOpenRemoteProject: openProjectOnRunOnDevice,
    ...(places ? { places, onRetryProjects: (node: string) => void retryComputerProjects(node) } : {}),
    ...(canAddToMachine && draftProject ? { onAddToMachine: () => setAddingToMachine({ projectId: draftProject.id, threadId: activeThreadId }) } : {})
  }

  handleSendRef.current = handleSend

  // Voice chat talks to the thread on screen through the same Send as the button (pill plan rule 6). A new chat offers it
  // too: its first spoken message makes the thread, and voice chat goes on there. The session is held here, not in the
  // composer, which is mounted again when the chat moves to the thread made.
  const voiceFollowRef = useRef<{ key: string; startedOn: string | null; threadId: string | null } | null>(null)
  // Each visit to a chat is its own conversation for voice chat, so going to another new chat ends one going on.
  const chatVisit = useMemo(() => ++chatVisits, [profileId, activeThreadId])
  const followed = voiceFollowRef.current
  // Where a new chat's voice chat is: the chat it started on until its first message made a thread, then that thread.
  const voiceFollows = followed !== null && activeThreadId === (followed.threadId ?? followed.startedOn)
  const voiceThreadId = !newChat && activeThreadId && !isWatchOnlyThread(activeThread) ? activeThreadId : null
  const voiceKey = voiceFollows ? followed.key : voiceThreadId ? `thread:${voiceThreadId}` : newChat ? `new:${chatVisit}` : null
  const voiceChatSource = useMemo(() => {
    if (!voiceKey) return undefined
    // The target's send options (`spoken`, which asks for a reply that reads well aloud) go into Send with the words.
    // It resolves once the thread has the message (saved or queued), not when the turn it starts ends: voice chat then
    // sends what is said next at once, queued as typed (voiceTarget.ts).
    const send = (text: string, options?: VoiceSendOptions, onThread?: (threadId: string) => void) => new Promise<void>((resolve, reject) => {
      let admitted = false
      const admit = () => {
        admitted = true
        resolve()
      }
      const sent = handleSendRef.current?.(undefined, { ...(options?.spoken ? { spoken: true as const } : {}), text, onAdmitted: admit, ...(onThread ? { onThread } : {}) })
      void Promise.resolve(sent).then((taken) => {
        if (taken) admit()
        else if (!admitted) reject(new Error('The spoken message was not sent.'))
      }, (error: unknown) => { if (!admitted) reject(error) })
    })
    const threadId = voiceThreadId
    if (threadId && voiceKey === `thread:${threadId}`) {
      return { key: voiceKey, target: async () => (await import('../voice/threadVoiceTarget')).createThreadVoiceTarget(threadId, send) }
    }
    return {
      key: voiceKey,
      target: async () => {
        const { createNewChatVoiceTarget } = await import('../voice/threadVoiceTarget')
        // Started again on the thread a new chat's voice chat made: it follows that thread, under the same key.
        const held = voiceFollowRef.current
        const active = pane.getState().activeThreadId
        const follow = held?.key === voiceKey && active === (held.threadId ?? held.startedOn) ? held : { key: voiceKey, startedOn: active, threadId: null }
        voiceFollowRef.current = follow
        return createNewChatVoiceTarget(() => follow.threadId, (text, options) =>
          send(text, options, follow.threadId === null ? (made) => { follow.threadId = made } : undefined))
      }
    }
  }, [voiceKey, voiceThreadId, pane])
  const voiceChat = useVoiceChat(voiceChatSource)

  return (
    <div ref={chatRef} data-mousse="chat" className={`chat${emptyThread ? ' chat--empty' : ''}`} data-new-chat-motion={emptyThread && !newChatAnimations ? 'off' : undefined} style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {!sidePanel && <>
        <ChatWallpaper />
        {emptyThread && newChatAnimations && <AmbientGlow since={continuesWarmEmpty ? warmEmpty.since : undefined} />}
        <SubagentParentBar />
        <ThreadComputerBar />
        <ThreadOpeningView />
        <ThreadStartedByBar />
        <ThreadModeBar />
        <EarlierMessagesBar />
      </>}
      <ThreadMoveBanner instanceId={selectedInstanceId ?? providers.find((entry) => entry.id === selectedProviderId)?.instanceId} snapshots={providerSnapshots} />
      <SecretRequestActionsContext.Provider value={secretActions}>
      <SecretCardsElsewhereContext.Provider value={secretCardsThere}>
      <SecretSharesContext.Provider value={secretShares}>
      <MousseAgentChatShell
        key={activeThreadId ?? 'no-thread'}
        threadId={activeThreadId}
        busy={turnActive || loading}
        starting={Boolean(activeThreadId && promptThreadsOnTheWay.has(activeThreadId))}
        messages={shownMessages}
        status={chatStatus}
        toolRenderers={THREAD_TOOL_RENDERERS}
        onSend={() => void handleSend()}
        onStop={() => void handleStop()}
        quickActionApproval={quickActionApproval}
        permissionRequests={permissionRequests.controls}
        turnActions={turnActions}
        queue={queue}
        beforeTurns={beforeTurns}
        startingSince={optimisticSubagentStarting ? ownSubagent?.subagent.createdAt : undefined}
        composer={(
      <div
        ref={inputAreaRef}
        className={`chat-input-area${showQuestions ? ' has-questions' : ''}`}
      >
        {emptyThread && <EmptyThreadHeading headline={emptyHeadline} incognito={chatIncognito || undefined} animate={newChatAnimations} continued={continuesWarmEmpty} />}
        <ComposerNoticeProvider>
        {sendError && (sendChanges?.line === sendError && activeThreadId
          ? <PendingChangesNotice threadId={activeThreadId} message={sendChanges.message} details={sendChanges.details}
              onResolved={() => { setSendError(null); setSendChanges(null); void handleSend() }}
              onDismiss={() => { setSendError(null); setSendChanges(null) }} />
          : <ComputerNotice failure={sendFailure!} onDismiss={() => setSendError(null)} />)}
        <PromptUndoNotice />
        <PausedRunNotice threadId={activeThreadId} />
        <ChainHoldNotice threadId={newChat ? null : activeThreadId} />
        <SetupFailureNotice threadId={activeThreadId} />
        <ArchiveKeptNotice threadId={activeThreadId} />
        {/* A thread of another computer shows its goal from its row there; its Stop and Continue go there (`threads.goal` routes). */}
        <GoalNotice threadId={newChat ? null : activeThreadId} />
        {commandInfo && <CommandInfoNotice message={commandInfo} onDismiss={() => setCommandInfo(null)} />}
        <ServiceLostNotice lost={connectionFailed} onReconnect={retryConnection} onDismiss={() => setConnectionFailed(false)} />
        <ComposerNoticeSource notice={lastSteer ? { tone: 'info', title: 'Steered', detail: lastSteer.text, onDismiss: () => setLastSteer(null) } : null} />
        <ApprovalNotice
          request={approvalRequest}
          composerHasText={composerHasContent}
          placed={approvalPlaced}
          isShown={() => !inputAreaRef.current?.closest('[inert]')}
          keysActive={keysInPane}
          serviceLost={connectionFailed}
        />
        <div
          className={`composer-question-swap${questionsOpen ? ' is-open' : ''}`}
          aria-hidden={!showQuestions || undefined}
        >
          <div className="composer-question-swap-inner">
            {renderQuestions && questionsSnapshot && !quickActionApproval && (
              <ComposerQuestionModal
                key={questionsSnapshot.requestId}
                pending={questionsSnapshot}
                handleRef={questionCardRef}
                onComposerSubmitsChange={setQuestionAnswerSubmits}
                sending={questionSending?.requestId === questionsSnapshot.requestId && questionSending.sending}
                error={questionSending?.requestId === questionsSnapshot.requestId ? questionSending.error : null}
                onSubmit={(answers, attachments) => {
                  const requestId = questionsSnapshot.requestId
                  const threadId = questionAnswerThreadId(questionsSnapshot, activeThreadId)
                  setQuestionSending({ requestId, sending: true, error: null })
                  void window.mousse.orchestrator.answerQuestionsDetailed(requestId, answers, threadId, attachments).then((outcome) => {
                    // Not through yet (still being sent) or refused on the way: the questions still wait, and say so.
                    if (answerStillWaits(outcome)) {
                      setQuestionSending((current) => current?.requestId === requestId ? { requestId, sending: false, error: { text: describeAnswerOutcome(outcome) ?? 'Couldn’t send your answer. Try again.', tone: answerNoticeTone(outcome) } } : current)
                      return
                    }
                    setQuestionSending((current) => current?.requestId === requestId ? null : current)
                    // The daemon accepted the answers or no longer knows this
                    // question (answered elsewhere / expired / preempted) —
                    // either way the prompt is settled: drop it so a decided
                    // question can never linger as answerable UI. A rejected
                    // promise (IPC failure) keeps the modal so the answer
                    // isn't silently discarded.
                    setPendingQuestions((current) =>
                      current?.requestId === requestId ? null : current
                    )
                    // Another client answered a saved approval request first, or it was closed: say so.
                    const refusal = describeAnswerOutcome(outcome)
                    if (refusal) setSendError(refusal)
                  }, () => {
                    // This app's service did not take it: the questions stay, to answer again.
                    setQuestionSending((current) => current?.requestId === requestId ? { requestId, sending: false, error: { text: 'Couldn’t send your answer. Try again.', tone: 'alert' } } : current)
                  })
                }}
                onDismiss={() => {
                  void window.mousse.orchestrator.dismissQuestions(questionsSnapshot.requestId, questionAnswerThreadId(questionsSnapshot, activeThreadId))
                  setPendingQuestions(null)
                }}
                {...(composerHasContent ? { onSkipAndSend: () => void handleSend(undefined, { skipQuestions: true }) } : {})}
              />
            )}
          </div>
        </div>

        {/* Computer use the agent asked to set up: nothing waits on it, it applies from the agent's next turn. */}
        <ComputerUseSetupCard threadId={activeThreadId} remoteNode={remoteNode} remoteHostName={remoteComputer?.name} messages={messages} />
        {/* /secform: the values go once to the computer that runs the thread, never into the composer or the chat. */}
        {secform && secform.threadId === activeThreadId && (
          <div className="secform-dock">
            <SecformCard
              key={secform.threadId}
              fields={secform.fields}
              audiences={secformAudiences}
              {...(remoteNode ? { storedOn: remoteComputer?.name ?? 'the computer that runs this thread' } : {})}
              onCancel={() => setSecform(null)}
              onSave={async (save) => {
                const audience = save.audience.startsWith('bot:') ? { kind: 'bot' as const, botId: save.audience.slice(4) } : { kind: 'thread' as const }
                await secretsClient.share({ threadId: secform.threadId, fields: save.fields, expiry: save.expiry, singleUse: save.singleUse, audience })
                secretShares.refresh()
                setSecform(null)
              }}
            />
          </div>
        )}
        <ComposerNoticeSource notice={queue.error ? { tone: 'error', title: queue.error, onDismiss: queue.clearError } : null} />
        <ComposerNoticeSource notice={queue.draftMoved ? { tone: 'info', title: QUEUE_DRAFT_MOVED_NOTICE, shortTitle: 'Your edit is in the composer', onDismiss: queue.dismissDraftMoved } : null} />
        <ComposerNoticeSource notice={queue.notice ? { tone: 'info', title: queue.notice, onDismiss: queue.clearNotice } : null} />
        {/* Background work: a capsule floating just above the composer, and above its notice, so it never covers one;
            it takes no room in the stack. It carries its subagents' own notice (a usage limit paused them) itself. */}
        {!newChat && activeThreadId && (
          <BackgroundWorkRow key={activeThreadId} threadId={activeThreadId} subagents={threadSubagents} work={backgroundWork} onStopAll={() => void handleStop()} {...(remoteNode ? {} : { openJob: openAutomationRuns })} />
        )}
        {/* The dock on the composer's top edge: the top notice, one at a time. */}
        <ComposerNoticeSlot />

        {addingToMachine && draftProject?.id === addingToMachine.projectId && places && (
          <AddToMachineDialog
            project={draftProject}
            projects={projects}
            devices={runOnDevices}
            places={places}
            lists={computerLists}
            {...(addHere ? { here: addHere } : {})}
            notSharing={notSharing}
            onAdded={addedToMachine}
            onClose={() => setAddingToMachine(null)}
          />
        )}
        {/* An incognito chat has no project: its row keeps its room, so the composer does not move. */}
        {newThreadSettings && workspace.incognito && <div className="new-thread-row new-thread-row-above" aria-hidden="true" />}
        {newThreadSettings && !workspace.incognito && (
          <ComposerProjectPicker
            key={`${newThreadKey}:project`}
            projects={toolbarProjects}
            workspace={workspace}
            disabled={workspaceLocked}
            device={composerDevice}
            onChange={pickToolbarProject}
            onOpenProject={openProjectForDraft}
            onError={setSendError}
          />
        )}
            <ChatComposer
              connecting={threadLoading || undefined}
              disabled={workspacePending || !workspaceReady || isWatchOnlyThread(activeThread)}
              input={composerHeld ? '' : input}
              onInputChange={takeComposerDraft}
              draftKey={composerKey}
              {...(threadKeyHint ? { keyHint: threadKeyHint } : {})}
              draftFlushRef={composerDraftFlushRef}
              attachedFiles={composerHeld ? NO_ATTACHED_FILES : attachedFiles}
              onAttachedFilesChange={setAttachedFiles}
              attachmentStatus={preparation.statuses}
              sendBlocked={composerHeld ? null : preparation.blocked ?? (firstSendWaits ? MODE_UNREAD_SEND_TITLE : null)}
              attachRules={attachRules}
              messageLimit={MMS_PROTOCOL_MAX_TEXT_LENGTH}
              voiceMessages={composerHeld ? NO_VOICE_MESSAGES : voiceMessages}
              onVoiceMessagesChange={setVoiceMessages}
              browserElements={composerHeld ? EMPTY_BROWSER_ELEMENTS : browserElements}
              onRemoveBrowserElement={(id) => removeBrowserElement(composerId, id)}
              references={composerHeld ? EMPTY_REFERENCES : references}
              onAddReference={addResolvedReference}
              onRemoveReference={(id) => removeComposerReference(composerId, id)}
              onReferenceError={setSendError}
              pastedThreadRefusal={pastedThreadRefusal}
              threadTagRefusal={threadTagRefusal}
              mentionBots={mentionBots}
              enabledSkills={enabledSkills}
              skillsUnavailable={skillsUnavailable}
              // No page here sets up another computer's skills.
              onOpenSkillsSettings={remoteNode ? null : undefined}
              run={{
                providers,
                selectedProviderId,
                selectedInstanceId,
                selectedModelId,
                modelMenuOpen,
                onModelMenuOpenChange: setModelMenuOpen,
                onModelSelect: (providerId, modelId, instanceId) => void handleModelSelect(providerId, modelId, instanceId),
                // The models of a chat that runs on another computer are set up there, as is where it compacts.
                onOpenSettings: () => (remoteNode ? openProvidersOf(remoteNode) : openSettingsSection('providers')),
                contextUsage,
                contextCompactionSetting: remoteNode ? remoteOptions.context : contextCompactionSetting,
                contextOpen,
                onContextOpenChange: setContextOpen,
                ...(!newChat && activeThreadId && !subagentsWorking ? { onCompactNow: handleCompactNow } : {}),
                workInProgress: turnActive || loading || turnStoppable || subagentsWorking,
                compacting: compactionRunning || (activeThreadId !== null && compactingThread === activeThreadId),
                ...(activeThread?.botOwned ? { contextHidden: true } : {})
              }}
              loading={composerWorking}
              stoppable={composerWorking || turnStoppable || stopping}
              stopping={stopping}
              placeholder={!workspaceReady ? ''
                : questionsTakeMessage ? QUESTION_COMPOSER_PLACEHOLDER
                  : approvalWaiting ? APPROVAL_COMPOSER_PLACEHOLDER
                    // While a reply runs, the composer's own words say how a message steers or queues.
                    : chatIncognito && !composerWorking ? INCOGNITO_COMPOSER_PLACEHOLDER : undefined}
              sendLabel={questionsTakeMessage
                ? questionComposerSendLabel(questionAnswerSubmits)
                : approvalWaiting ? DENY_AND_SEND_LABEL : undefined}
              onSend={(skillMode, options) => void handleSend(skillMode, options)}
              onSteerQueued={() => {
                // A waiting approval or question is answered first; a steer then would deny it.
                if (approvalWaiting || questionsTakeMessage) return false
                const next = nextSteerableQueueItem(queue.items, queue.busyIds, queue.sendingNext)
                if (!next) return false
                void queue.steer(next.id)
                return true
              }}
              onStop={() => void handleStop()}
              lastPrompt={lastPrompt}
              {...(voiceChatSource ? { voiceSession: voiceChat } : {})}
              banner={<>
                <RemoteSubagentNotice runsOn={activeThread?.runsOn} />
                <NativeHelperNotice thread={activeThread} />
              </>}
              searchMentions={searchMentions}
              mentionScope={mentionScope}
              permission={(modeUnread || remoteModeUnread) && !firstSendMode ? undefined : { mode: chipPermissionMode, disabled: permissionPickDisabled, ...(modePendingHere && remoteNode ? { pending: `Waiting for ${computerName(remoteNode)}…` } : {}), ceiling: shownCeiling.ceiling, ceilingReason: shownCeiling.reason, onSelect: (mode) => void handlePermissionSelect(mode) }}
              sendModeThreadId={activeThreadId ?? undefined}
              replyFocusKey={replyFocusKey}
              reply={composerReply && activeThreadId && !composerHeld ? {
                text: composerReply.text,
                onCancel: () => setComposerReply(activeThreadId, null),
                onShow: () => showQuote({ threadId: activeThreadId, messageId: composerReply.messageId, text: composerReply.text })
              } : undefined}
            />
        {newThreadSettings && (
          <ComposerThreadSettings
            key={`${newThreadKey}:settings`}
            workspace={workspace}
            disabled={workspaceLocked}
            device={composerDevice}
            checkouts={checkoutChoices}
            onChange={pickDraftProject}
            {...(offersIncognito ? {
              // On: the blank composer under a draft key of its own; an empty thread it was turned on in stays as it was.
              // Off: what the draft held under Incognito goes first (`turnIncognitoOff`), never kept as an ordinary draft's.
              onIncognitoChange: (on: boolean) => (on ? turnIncognitoOn(activeThreadId) : void turnIncognitoOffHere())
            } : {})}
            onExpiryChange={(ms, stopsRun) => setComposerWorkspaceDraft(composerId, workspaceWithExpiry(workspace, ms, stopsRun))}
          />
        )}
        {/* A started incognito chat keeps its toggle, pressed. Keeping the chat by turning it off is not here yet. */}
        {!newThreadSettings && chatIncognito && !isSubagent && (
          <div className="new-thread-row new-thread-row-below" role="group" aria-label="Chat settings">
            <div className="new-thread-row-group new-thread-row-end"><IncognitoToggle on locked /></div>
          </div>
        )}
        </ComposerNoticeProvider>
        {emptyThread && newChat && !workspace.incognito && offersAddProject(projects.length) && (
          <EmptyThreadAddProject onAdd={() => workspace.node
            ? setAddingRemoteProject(true)
            : void openProjectForDraft().catch((error) => setSendError(errorText(error)))} />
        )}
        {addingRemoteProject && workspace.node && (
          <AddRemoteProjectDialog node={workspace.node} device={composerDevice} projects={toolbarProjects} onClose={() => setAddingRemoteProject(false)} />
        )}
      </div>
        )}
      />
      </SecretSharesContext.Provider>
      </SecretCardsElsewhereContext.Provider>
      </SecretRequestActionsContext.Provider>
      {/* The agent's browser, live over the transcript while it has one open: here, or on the thread's computer. */}
      {!sidePanel && activeThreadId && !emptyThread && <ThreadBrowserPreview key={activeThreadId} threadId={activeThreadId} remote={isQualifiedId(activeThreadId)} area={chatRef} composer={inputAreaRef} />}
      <NativeSubagentPage threadId={activeThreadId} />
    </div>
  )
}
