import type { ComposerKeyHint } from './PastedKeyHint'
import { DEFAULT_SECRET_KEEP } from '../../shared/secretRequests'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { create, useStore, type StoreApi } from 'zustand'
import type { ReactNode } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useVoiceChat } from '../voice/useVoiceChat'
import type { VoiceSendOptions } from '../voice/voiceTarget'
import { stopThreadNow } from '../lib/stopThread'
import type { UIMessage } from 'ai'
import { expiryPresetMs } from '../../shared/threadExpiry'
import { ChevronDown, ChevronUp } from '../lib/icons'
import { EmptyThreadAddProject, offersAddProject } from './EmptyThreadAddProject'
import { ChatWallpaper } from './ChatWallpaper'
import { AmbientGlow } from './AmbientGlow'
import { EmptyThreadHeading } from './EmptyThreadHeading'
import { endWarmEmptyView, warmEmptyViewOf } from '../lib/warmHandover'
import { emptyThreadHeadline } from '../utils/emptyThreadHeadline'
import type { LlmProviderOption } from '../../shared/settings'
import type {
  ChatImageAttachment,
  ChatMessage,
  ChatMode,
  ContextUsageSnapshot,
  OrchestratorSteerResult,
  Project,
  QueuedMessage,
  SendExpectation,
  SkillChatMode,
  Thread,
  ThreadForkOptions
} from '../../shared/types'
import { listingServes } from '../../shared/providerInstances'
import { modeOnModel } from './ComposerPermissionPicker'
import { DEFAULT_CHAT_MODE } from '../../shared/types'
import { fileWorkspaceScope } from '../stores/filesStore'
import { DEFAULT_PERMISSION_MODE, describePermissionMode, normalizePermissionMode, permissionModeSettled, type PermissionMode } from '../../shared/permissionMode'
import { removeInlineSkillToken, type ComposerSkill } from '../../shared/composerCommands'
import { runSlashCommand, type SlashCommandEnv } from '../lib/slashCommands'
import { showBrowserTab } from '../lib/surfaces'
import { canStartSideChat, endSideChatStart, isUnmadeSideChat, makeSideChat, newSideChat, pickForSideChat, useSideChatsStore } from '../stores/sideChatsStore'
import { createComposerMedia, EMPTY_COMPOSER_MEDIA, releaseComposerMediaUrls, setComposerMedia, sidePaneMedia, useSidePaneFailures, type ComposerMedia } from '../stores/composerMedia'
import type { SkillDescriptor } from '../../shared/integrations'
import { isThreadActivityActive, isTurnStoppable, type TurnPhase } from '../../shared/types'
import { threadPaneStore } from '../stores/threadPaneStore'
import { registerBrowserChat } from '../services/browserChat'
import { deletedThreadIds, peekCachedMessages, useAppStore, withoutLandedCopies, type AppState } from '../stores/appStore'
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
import { useSendNewestNow } from '../hooks/useSendNewestNow'
import { turnTakesSteer, withPendingSteers } from '../lib/pendingSteers'
import type { SendingQueueItem } from '../lib/queuedContent'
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
import { composerFilePaths, prestageImages, withFilePaths, MESSAGE_TOO_LONG, REMOTE_ANSWER_FILES, REMOTE_PASTE_TOO_LONG } from '../lib/composerFilePaths'
import { threadFilesHaveVideo } from '../../shared/bridge/threadFiles'
import { remoteThreadFiles } from '../lib/remoteThreadFiles'
import { admitAttachments, preparedSend, routedFileName, routedFilePayloads, routedFiles } from '../lib/attachmentPreparation'
import { sameSentMessage, withSentFileNames } from '../lib/routedSendContent'
import { useAttachmentPreparation } from '../hooks/useAttachmentPreparation'
import { IMAGE_ONLY_TEXT, parseUserMessageContent } from '../utils/messageAttachments'
import { MousseAgentChatShell } from '../chat/components/MousseAgentChatShell'
import { createTurnActions, type TurnActions } from '../chat/components/agent-elements/turn-actions'
import { countRender } from '../chat/components/agent-elements/render-counts'
import { SubagentParentBar } from './SubagentParentBar'
import { findSubagentEntry, isSubagentStartingOptimistically } from './subagentStatus'
import { useSubagents } from '../hooks/useSubagents'
import { ComposerTakeaways } from './ComposerTakeaways'
import { useBackgroundWork } from '../hooks/useBackgroundWork'
import { BackgroundWorkRow } from './BackgroundWorkRow'
import { hasStoppableWork } from '../../shared/backgroundWork'
import { openAutomationRuns } from './automations/inbox/inboxStore'
import { NativeSubagentPage } from './NativeSubagentPage'
import { nativeSubagentOverChat, useNativeSubagentViewStore } from '../stores/nativeSubagentViewStore'
import { isRunningSubagent, isWorkingSubagent, type SubagentForkRequest } from '../../shared/subagents'
import { agentMessageWords, isPersonsReviewQuestion } from '../../shared/agentMessageWords'
import { stopAllSubagents } from './sideCard/lineageLogic'
import { CannotWrite } from './CannotWrite'
import { RemoteSubagentNotice } from './RemoteSubagentNotice'
import { isWatchOnlyThread, NativeHelperNotice } from './NativeHelperNotice'
import { mousseToUIMessages, chatStatusFromTurn, reuseUIMessages } from '../chat/adapters/mousseToUI'
import { useTurnSenders } from '../hooks/useTurnSenders'
import { usePermissionRequests } from '../hooks/usePermissionRequests'
import { usePendingQuestions } from '../hooks/usePendingQuestions'
import { isWaitingPermissionRequest } from '../chat/components/agent-elements/tools/permission-request'
import { showQuote, usePendingRequestFocus } from '../stores/chatNavigationStore'
import { clearSentReply, composerReplyFor, replyOpening, restoreUnsentReply, setComposerReply, useComposerReply, withReplyQuote, type ComposerReply } from '../lib/composerReply'
import { composerReviewTargetFor, hasFinishedReply, pickComposerReviewTarget, reviewEligible, sendComposerReview, setComposerReviewTarget, updateComposerReviewTarget, useComposerReviewTarget, type ComposerReviewTarget } from '../lib/composerReview'
import { useReviewModels } from '../lib/modelReviewTargets'
import { stripReviewChips } from '../lib/composerReviewChips'
import { ApprovalNotice, SEND_AFTER_ANSWER_LABEL } from './ApprovalNotice'
import {
  findQuickActionCardForApproval,
  questionAnswerThreadId,
  type QuickActionApproval,
} from '../chat/components/agent-elements/tools/quick-action-approval'
import '../chat/components/agent-elements/agent-ui.css'
import type { NodeId } from '../../shared/net'
import { isQualifiedId, parseQualifiedId, qualifyId } from '../../shared/threadRef'
import { composerCreatesThread, prepareComposerThread } from '../lib/createComposerThread'
import { openingThreadForSend, saveThreadModel, startAnotherChat, storeSavedModel, waitForThreadModelSave } from '../lib/threadActions'
import { prepareRemoteChat, takeRemoteChat } from '../lib/remoteChatPreparation'
import { boundSendRefusal, errorCodeOf, sameModel, sendIsFirst, setupRefusalCause, setupRefusalLine } from '../lib/threadSetup'
import { openRemoteProject, referenceRefusal, remoteErrorMessage, remotePermissionMode, workspaceOnDevice } from '../lib/remoteComputers'
import { UNKNOWN_COMPUTER_NAME, useComputer, useComputersStore } from '../lib/computers'
import { useBotsStore } from '../stores/botsStore'
import { threadTaggableBots } from '../lib/composerBotChips'
import { retryComputerProjects, useComputerProjects } from '../lib/computerProjects'
import { useRunOnDevices } from '../hooks/useRunOnDevices'
import { readComputerModels, useComputerComposerOptions } from '../lib/computerModels'
import { canMoveTo, localDeviceName, runOnLabel, unreadComputers } from './sideCard/deviceMenu'
import { ComputerNotice, composerFailure, type ComposerFailure } from './ComputerNotice'
import { ThreadComputerBar } from './ThreadComputerBar'
import { ThreadOpeningView, useOpenFailedShown } from './ThreadOpening'
import { ThreadStartedByBar } from './ThreadStartedByBar'
import { ThreadModeBar } from './ThreadModeBar'
import { EarlierMessagesBar, loadEarlierPage } from './EarlierMessagesBar'
import { forgetMessageImageRequests, hydrateMessageImages, imagesNotSentLine, missingImages, withAllImageBytes } from '../lib/messageImages'
import { keepUnsentWords } from '../voice/unsentWords'
import { mayAnswerCard } from '../../shared/spokenWords'
import { isOutcomeUncertain, nextChanceOn, notArrivedLine, SEND_UNANSWERED_MS, sendAccepted, settleUncertainSend, unconfirmedLine, watchSendTaken } from '../lib/uncertainSend'
import { isSendCancelled, reconnectGaveUp, sendWhileReconnecting } from '../lib/reconnectingSend'
import { SendRetryIds, type SendRetry } from '../lib/sendRetryIds'
import { describeStatus } from '../../shared/harness/status'
import { awaitsFirstCheck, composerAutoModel, composerSelection, DEVICE_SCOPE, onProviderListingsChanged, operationOutcome, pickerListsModel, pickerIdFor, pickerProviders, projectScope, remoteComposerSelection, useProviderSnapshots } from '../lib/providerSnapshots'
import { providerRollbackAction } from '../lib/providerRollback'
import { lastTurnFailedFixably, remoteRollbackCalls, remoteRollbackSnapshot } from '../lib/remoteProviderRollback'
import { compactNowFailureLine, errorText, isRequestTimeout, nothingToForkLine, readableError, sendErrorLine } from '../lib/errorText'
import { openConnectAi, openProvidersOf, openSettingsSection } from '../lib/settingsNavigation'
import { dismissToastByKey, showToast } from './ui/Toast'
import { failureTone } from '../lib/actionToast'
import { isComputerUnreached } from '../../shared/bridge/computerErrors'
import { editablePrompt, PromptUndoNotice } from './PromptUndoControls'
import { invalidateThreadActionHistory, readThreadActionHistory } from '../utils/threadActionHistory'
import { pendingChangesDetails, type PendingChangesDetails } from '../../shared/workspace'
import { PendingChangesNotice } from './PendingChangesNotice'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource } from './ComposerNotice'
import { ComputerUseSetupCard } from './ComputerUseSetupCard'
import { ReconnectingSendNotice, ServiceLostNotice } from './ServiceLostNotice'
import { PausedRunNotice } from '../chat/components/PausedRunNotice'
import { ChainHoldNotice } from '../chat/components/ChainHoldNotice'
import { SetupFailureNotice } from '../chat/components/SetupFailureNotice'
import { THREAD_SETUP_FAILED } from '../../shared/setupFailure'
import { ArchiveKeptNotice } from '../chat/components/ArchiveKeptNotice'
import { CommandInfoNotice, GoalNotice } from '../chat/components/GoalNotice'
import { composerThreadActions } from '../lib/composerThreadActions'
import { addPendingThreadRow, afterNextPaint, claimPendingThreadRow, dropPendingThreadRows, holdNewChat, isPendingRowId, pendingThreadRow, typedAfterSend, type PendingThreadRow } from '../lib/pendingThreadRows'
import { newThreadPickFor } from '../lib/newThreadPicks'
import { chatChoicesOf, type ComposerWorkspace, composerWorkspaceFor, isComposerWorkspaceLocked, isThreadTurnActive, workspaceOnOtherComputer, workspacePendingKey, isNewEmptyThread, isOtherComputersThread, isWorkspacePending, newThreadWorktree, rememberedChoiceOf, withoutPicks, workspaceWithExpiry, workspaceWithPrivate } from '../lib/newThread'
import { AddRemoteProjectDialog, ComposerProjectPicker, ComposerThreadSettings, type ComposerDeviceProps } from './ComposerWorkspaceToolbar'
import { addPlan, addTargets, draftLocalProject, draftProjectPlaces, HERE } from '../lib/addToMachine'
import { cannotRunOn, cannotStartIn } from '../lib/cannotRun'
import { groupProjects, newThreadCheckout, withProjectReplyOrigin, type ProjectGroup } from '../lib/projectGroups'
import { newThreadPlace, placeWithoutProject, workspaceInProject, workspaceStaying, workspaceWithoutProject } from '../lib/projectPlace'
import { AddToMachineDialog } from './AddToMachineDialog'
import { useProjectSource } from '../lib/sourceControl'
import { extractChatReferences, type ChatReference } from '../../shared/chatReferences'
import { resolveChatReference, resolveChatReferences } from '../utils/chatLinks'
import { threadRefusal } from '../lib/threadReference'
import { isLocalOnlyThread, isSubagentThread } from '../../shared/threadLineage'
import type { ModelOverride } from '../../shared/providerInstances'
import { pickedSelection, type ModelPick } from '../../shared/modelSelection'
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

/** The review target without the reply or text it was anchored at: it then reads up to the latest finished turn. */
function withoutAnchor({ anchor: _anchor, excerpt: _excerpt, refusal: _refusal, ...rest }: ComposerReviewTarget): ComposerReviewTarget {
  return rest
}

function withoutRefusal({ refusal: _refusal, ...rest }: ComposerReviewTarget): ComposerReviewTarget {
  return rest
}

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
const EMPTY_REFERENCES: ChatReference[] = []
const NO_ATTACHED_FILES: AttachedFile[] = []
const NO_SKILLS: ComposerSkill[] = []
const NO_VOICE_MESSAGES: VoiceMessage[] = []

/** Counts visits to chats, to tell voice chat's conversations apart (`chatVisit`). */
let chatVisits = 0

function composerMediaKey(threadId: string | null): string {
  return threadId ?? '__blank__'
}

/** One picker selection as a comparable string. */
function selectionKey({ instanceId, llmProvider, model, effort }: ModelPick & { instanceId?: string; llmProvider: string }): string {
  return JSON.stringify([instanceId, llmProvider, model, effort])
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

/**
 * Has the side chat there for a message of its first moments: made on its computer (`makeSideChat`), with every message
 * sent before this one taken, as the service takes no other before the first. Meanwhile the prompt counts as on its way
 * (until `finish`, called as the send itself begins), and its words are saved with the draft. `first`: whether the message
 * is still the chat's first.
 */
async function readySideChat(pane: Pick<StoreApi<AppState>, 'getState' | 'subscribe'>, threadId: string, expect: SendExpectation, words: string): Promise<{ first: boolean; finish?: () => void }> {
  const { profileId, pendingPromptSends, beginPromptSend, holdSendAwaitingReconnect, releaseSendAwaitingReconnect } = pane.getState()
  const key = workspacePendingKey(profileId, threadId)
  const finish = pendingPromptSends[key] ? undefined : beginPromptSend(profileId, threadId)
  const held = crypto.randomUUID()
  holdSendAwaitingReconnect(held, profileId, threadId, extractChatReferences(words).text)
  try {
    const waits = (state: AppState) => !finish && Boolean(state.pendingPromptSends[key]) && !isThreadTurnActive(state, threadId)
    while (waits(pane.getState())) {
      await new Promise<void>((resolve) => {
        const stop = pane.subscribe((state) => {
          if (waits(state)) return
          stop()
          resolve()
        })
      })
    }
    const { instanceId } = expect.model ?? {}
    await makeSideChat(threadId, { permissionMode: expect.permissionMode, ...(expect.model && instanceId ? { model: { ...expect.model, instanceId } } : {}) })
    const { threads, turnStates, threadActivity, messages } = pane.getState()
    const first = sendIsFirst(threads.find((thread) => thread.id === threadId), turnStates[threadId]?.phase, threadActivity[threadId]) &&
      !messages.some((message) => message.role === 'user' && !message.id.startsWith('optimistic:'))
    return { first, finish }
  } catch (error) {
    finish?.()
    throw error
  } finally {
    releaseSendAwaitingReconnect(held)
  }
}

/** Why Continue cannot go out now, said on the "Run interrupted" notice; undefined when it can. */
function withoutFirstSend(sends: ReadonlyMap<string, PermissionMode>, id: string): ReadonlyMap<string, PermissionMode> {
  const next = new Map(sends)
  next.delete(id)
  return next
}

/** Why Continue waits while the interrupted run's approval request does: answering it continues the run. */
export const CONTINUE_WAITS_FOR_ANSWER = 'Answer the waiting request first. Answering it continues the run.'

function continueUnready(busy: boolean, answerWaits = false): string | undefined {
  if (busy) return 'Another run is starting. Try again when it has.'
  // A message never answers a waiting request: a Continue now would only wait for it, then run beside the continue turn
  // the answer starts.
  if (answerWaits) return CONTINUE_WAITS_FOR_ANSWER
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
  const transcriptPending = usePane((s) => s.transcriptPending)
  // A thread whose transcript could not be read says so (ThreadOpeningView) rather than looking like a new thread.
  const mainOpenFailed = useOpenFailedShown()
  const openFailed = !sidePanel && mainOpenFailed
  // A thread still loading shows the composer's connecting dots, as while the app connects to its service.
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
  // re-render the chat on every background thread's activity tick. Until its turn has completed, the chat reads only
  // whether it is active, so Working and Waiting are one.
  const activeThreadActivity = usePane((s) => {
    if (!s.activeThreadId) return undefined
    const activity = s.threadActivity[s.activeThreadId]
    const phase = s.turnStates[s.activeThreadId]?.phase
    return phase && phase !== 'completed' && isThreadActivityActive(activity) ? 'processing' : activity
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
  const projects = usePane((s) => s.projects)
  const workspaceDraft = usePane((s) => s.composerWorkspaceDrafts[s.activeThreadId ?? '__blank__'])
  const setComposerWorkspaceDraft = usePane((s) => s.setComposerWorkspaceDraft)
  const privateThreadExpiry = usePane((s) => s.privateThreadExpiry)
  const privateDefaultMs = privateThreadExpiry === 'never' ? undefined : expiryPresetMs(privateThreadExpiry)
  const workspace = composerWorkspaceFor(workspaceDraft, activeThread, projects)
  // A thread's mode is picked until its first message is taken, and stays from there.
  const modeSettled = Boolean(activeThread && permissionModeSettled(activeThread))
  // What was picked for this new chat, kept with its draft (so quick actions see it too) until a send applies it.
  const pickedMode = modeSettled ? undefined : workspace.permissionMode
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
  // A side chat nobody wrote in: its first message makes it (`makeSideChat`), so the service knows nothing of it yet.
  const unmade = usePane((s) => sidePanel && isUnmadeSideChat(s, sideThreadId))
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
  const permissionMode = pickedMode ?? (createsThread
    ? remembered?.permissionMode ?? lastPickedMode
    : activeThread?.permissionMode ?? (ownEmptyThread ? lastPickedMode : undefined)) ?? defaultPermissionMode
  // Picked once per chat, so it holds while typing; another chat may get another line.
  const newChatFocusKey = usePane((s) => sidePanel ? 0 : s.newChatFocusKey)
  // A blank new chat keeps its view when it becomes a thread: its box stays as it is under the person's hands.
  const madeFromBlank = useRef<string | null>(null)
  const [shownView, setShownView] = useState({ chat: activeThreadId, key: activeThreadId ?? '__blank__' })
  let view = shownView
  if (view.chat !== activeThreadId) {
    view = { chat: activeThreadId, key: view.chat === null && madeFromBlank.current === activeThreadId ? view.key : activeThreadId ?? `new-chat:${newChatFocusKey}` }
    setShownView(view)
  }
  const emptyHeadline = useMemo(() => emptyThreadHeadline(new Date(), view.key), [view.key])
  // The warm start showed this same empty chat: its logo and glow carry on rather than playing in again. Only for the
  // chat it showed, until another one opens.
  const [warmEmpty] = useState(() => sidePanel ? null : warmEmptyViewOf(activeThreadId ?? '__blank__'))
  const warmEmptyLeft = useRef(false)
  if (warmEmpty && warmEmpty.threadKey !== (activeThreadId ?? '__blank__')) warmEmptyLeft.current = true
  const continuesWarmEmpty = warmEmpty !== null && !warmEmptyLeft.current
  useEffect(() => { if (!sidePanel) endWarmEmptyView() }, [sidePanel])

  const input = usePane(
    (s) => s.composerDrafts[s.activeThreadId ?? '__blank__'] ?? ''
  )
  const setComposerDraft = usePane((s) => s.setComposerDraft)
  const clearComposerDraft = usePane((s) => s.clearComposerDraft)
  const references = usePane((s) => s.composerReferences[s.activeThreadId ?? '__blank__'] ?? EMPTY_REFERENCES)
  const removeComposerReference = usePane((s) => s.removeComposerReference)
  const clearComposerReferences = usePane((s) => s.clearComposerReferences)
  // The message the next one replies to, kept per thread (`lib/composerReply.ts`). Reply on a message moves focus to
  // the composer: `replyFocusKey` counts the presses.
  const composerReply = useComposerReply(activeThreadId)
  const [replyFocusKey, setReplyFocusKey] = useState(0)
  // One blank new chat can take the place of another: what was said about that one goes with it.
  const blankChat = usePane((s) => s.activeThreadId === null ? s.openingComposerDraft?.token : undefined)
  // A direct review the next message starts (issue #3456): kept per thread, set from the composer or Review with….
  const composerReviewTarget = useComposerReviewTarget(activeThreadId)
  const reviewModels = useReviewModels()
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
    const threadId = state.activeThreadId
    const current = state.composerDrafts[threadId ?? '__blank__'] ?? ''
    setComposerDraft(threadId, typeof value === 'function' ? value(current) : value)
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
  const remoteNode = (remoteDraft ? workspace.node : activeThread?.node) as NodeId | undefined
  // The computer the chat runs on, or would, does not let this one work there: a line says so where the composer would be.
  const cannotWrite = cannotRunOn(remoteNode, runOnDevices)
  const prepares = remoteDraft && typing && !cannotWrite
  useEffect(() => {
    if (!prepares) return
    prepareRemoteChat(activeThreadId ?? '__blank__', workspace, (projectId, opts) => window.mousse.threads.create(undefined, projectId, opts))
  }, [prepares, activeThreadId, workspace.node, workspace.projectId, workspace.worktreeEnabled, workspace.baseBranch, workspace.localOnly])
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
  // A model picked while the chat ran on another computer stays only while this one offers it, once what its provider offers is known.
  const carriedNotOffered = Boolean(workspace.modelCarried && pickedModel && providers.length > 0 && (remoteNode || providerSnapshots) &&
    !pickerListsModel(pickedModel, providers) && (remoteNode || !awaitsFirstCheck(pickedModel.instanceId, providerSnapshots)))
  useEffect(() => {
    if (!carriedNotOffered) return
    const { model: _model, modelCarried: _carried, ...rest } = workspace
    setComposerWorkspaceDraft(activeThreadId, rest)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once, for the draft that has it
  }, [carriedNotOffered, activeThreadId])
  const remoteNodeRef = useRef(remoteNode)
  remoteNodeRef.current = remoteNode
  const providersRef = useRef(providers)
  providersRef.current = providers
  // `@` mentions search the thread's own checkout, or the project picked for a blank composer. The
  // project of a draft for another computer is named by its qualified id, which the daemon routes.
  const mentionProjectId = workspace.projectId
  const mentionThreadId = (remoteDraft ? undefined : unmade ? activeThread?.lineage?.parentThreadId : activeThreadId) ?? undefined
  const searchMentions = useCallback(
    (query: string) => window.mousse.fs.search(query, { limit: 20 }, mentionProjectId ?? undefined, mentionThreadId),
    [mentionProjectId, mentionThreadId]
  )
  // `@` also tags the owner's bots (`threadTaggableBots`): the message carries each tag, which tells the agent exactly
  // which bot is meant. A tag alone sends the bot nothing.
  const ownBots = useBotsStore((s) => s.bots)
  // Only the older networking lists this computer among the devices: over the new one the other computer knows it by
  // another id, and could not tell whose bot a tag with this one names.
  const selfNode = useComputersStore((state) => state.devices.find((device) => device.self)?.node)
  const mentionBots = useMemo(() => threadTaggableBots(ownBots, remoteNode, selfNode), [ownBots, remoteNode, selfNode])
  const mentionScope = useMemo(
    () => ({
      scopeKey: fileWorkspaceScope(profileId, mentionThreadId ?? null, mentionProjectId),
      threadId: mentionThreadId,
      projectId: mentionProjectId ?? undefined
    }),
    [profileId, mentionThreadId, mentionProjectId]
  )
  // A thread with a model shows it from the first paint, before settings are read.
  const [selectedLlmProvider, setSelectedLlmProvider] = useState(() => activeThreadModelOverride?.llmProvider ?? '')
  const [selectedInstanceId, setSelectedInstanceId] = useState<string | undefined>(() => activeThreadModelOverride?.instanceId)
  const selectedProviderId = pickerIdFor({ instanceId: selectedInstanceId, llmProvider: selectedLlmProvider }, providers)
  const [selectedModel, setSelectedModel] = useState<ModelPick>(() => activeThreadModelOverride ?? { model: '' })
  // The profile's default model, once settings are read; undefined until then.
  const [profileDefault, setProfileDefault] = useState<ModelOverride | undefined>(undefined)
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
  // The local empty thread behind a draft for that computer is not the chat; a thread already made there is.
  const remoteThreadModel = activeThread && (activeThread.node ?? undefined) === remoteNode ? activeThreadModelOverride : undefined
  // A chat that runs on another computer: its own model, else one last picked for that computer (or anywhere) while
  // that computer offers it; without either it shows that computer's default.
  const remoteOwnModel = remoteNode ? pickedModel ?? remoteThreadModel ?? remoteProjectModel ?? (remoteDraft ? lastPickOffered : undefined) : undefined
  // The picker is one per window, not one per thread. The chat opened shows its own model in the render that opens
  // it, as does a chat whose own model changes; settings or that computer's models, read after, only refine a default.
  // Waiting for that read left the model of the chat shown before on screen for as long as the read took (right after
  // a start, until every provider's first check is done), or until the next read when it failed.
  const ownModel = remoteNode ? remoteOwnModel : selectionThreadModel?.model ? selectionThreadModel : undefined
  const openedChat = activeThreadId ?? '__blank__'
  const ownModelKey = ownModel ? selectionKey(ownModel) : ''
  const [shownChat, setShownChat] = useState({ chat: openedChat, own: ownModelKey })
  if (shownChat.chat !== openedChat || shownChat.own !== ownModelKey) {
    const opened = shownChat.chat !== openedChat
    setShownChat({ chat: openedChat, own: ownModelKey })
    // Without its own model: the default already read for where it runs, else none until it is read.
    const shown = ownModel ?? (remoteNode
      ? remoteOptions.loaded ? remoteComposerSelection(undefined, remoteOptions.defaultModel, providers) : undefined
      : profileDefault && composerSelection({ threadModel: undefined, profileDefault, providers }))
    if (shown || opened) {
      setSelectedLlmProvider(shown?.llmProvider ?? '')
      setSelectedInstanceId(shown?.instanceId)
      setSelectedModel(shown ?? { model: '' })
    }
  }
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
    setSelectedModel(autoModel)
  }, [autoModel, selectedLlmProvider, selectedInstanceId, selectedModel.model])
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
  const [media] = useState(() => sidePanel ? sidePaneMedia : createComposerMedia())
  // Staged media swap with the thread in the render that shows it, matching composerDrafts / browser chips: no frame,
  // and no send, offers one thread's files or voice notes under another's heading.
  const mediaKey = composerMediaKey(activeThreadId)
  const activeMediaKeyRef = useRef(mediaKey)
  activeMediaKeyRef.current = mediaKey
  const { files: attachedFiles, voice: voiceMessages } = media((state) => state[mediaKey] ?? EMPTY_COMPOSER_MEDIA)
  // New thread, or any other way to a new chat: its box is ready to type in.
  const seenNewChatFocus = useRef(newChatFocusKey)
  useEffect(() => {
    if (seenNewChatFocus.current === newChatFocusKey) return
    seenNewChatFocus.current = newChatFocusKey
    const box = inputAreaRef.current?.querySelector<HTMLTextAreaElement>('.composer-input')
    box?.focus()
    // Words that came back are gone on with, not written before.
    box?.setSelectionRange(box.value.length, box.value.length)
  }, [newChatFocusKey])
  useEffect(() => pane.subscribe((state, previous) => {
    if (state.composerDraftMoves === previous.composerDraftMoves) return
    for (const { from, to } of state.composerDraftMoves) {
      if (to === state.activeThreadId) madeFromBlank.current = to
      const moved = media.getState()[from]
      if (!moved) continue
      setComposerMedia(media, to, moved)
      setComposerMedia(media, from)
    }
  }), [])
  const changeMedia = useCallback((key: string, change: (current: ComposerMedia) => Partial<ComposerMedia>) => {
    const current = media.getState()[key] ?? EMPTY_COMPOSER_MEDIA
    setComposerMedia(media, key, { ...current, ...change(current) })
  }, [media])
  const setAttachedFiles = useCallback(
    (update: AttachedFile[] | ((prev: AttachedFile[]) => AttachedFile[])) =>
      changeMedia(activeMediaKeyRef.current, ({ files }) => ({ files: typeof update === 'function' ? update(files) : update })),
    [changeMedia]
  )
  // Attached images are made ready as they are attached: their chips say how each goes, and Send uses what was prepared.
  const preparation = useAttachmentPreparation(attachedFiles, Boolean(remoteNode))
  // Every inline image also goes as its file: a pasted one is written now, so the send does not wait for it. A thread
  // on another computer gets its images inline only.
  useEffect(() => { if (!remoteNode) prestageImages(attachedFiles) }, [attachedFiles, remoteNode])
  const setVoiceMessages = useCallback(
    (update: VoiceMessage[] | ((prev: VoiceMessage[]) => VoiceMessage[])) =>
      changeMedia(activeMediaKeyRef.current, ({ voice }) => ({ voice: typeof update === 'function' ? update(voice) : update })),
    [changeMedia]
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
      usage.modelName !== selectedModel.model)) return EMPTY_CONTEXT_USAGE
    return usage
  }, [measuredContext, contextKey, contextVersion, turnRunId, selectedInstanceId, selectedProviderId, selectedModel.model])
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
  const [reconnecting, setReconnecting] = useState<string | null>(null)
  /** Sends waiting for this window to reconnect to the service before they go again (`sendWhileReconnecting`). */
  const [reconnectingSends, setReconnectingSends] = useState<Array<{ id: string; threadId: string | null; cancel: () => void }>>([])
  const [ownFailure, setOwnFailure] = useState<ComposerFailure | null>(null)
  const sideFailure = useSidePaneFailures((state) => (sideThreadId ? state[sideThreadId] : undefined)) ?? null
  const sendFailure = sidePanel ? sideFailure : ownFailure
  const sendError = sendFailure?.message ?? null
  /** Sets what the composer says went wrong; `cause`, the failure it came from, names a computer to update. */
  const setSendError = useCallback((message: string | null, cause?: unknown) => {
    const failure = message === null ? null : composerFailure(message, cause)
    if (sideThreadId) useSidePaneFailures.setState({ [sideThreadId]: failure })
    else setOwnFailure(failure)
  }, [sideThreadId])
  /** Says that a message did not go while another thread is on screen, where a notice above the composer would be about that one. */
  const sayNotSentFrom = useCallback((threadId: string | null, reason: string) => {
    const name = pane.getState().threads.find((thread) => thread.id === threadId)?.name
    // A thread deleted meanwhile has no composer to find it in.
    showToast({ tone: 'error', message: name ? `Your message to “${name}” wasn’t sent. It’s in that thread’s composer. ${reason}` : `Your message wasn’t sent. ${reason}` })
  }, [pane])
  /** A line a composer command answered with (`/goal` alone), until dismissed or the thread changes. */
  const [commandInfo, setCommandInfo] = useState<string | null>(null)
  useEffect(() => setCommandInfo(null), [activeThreadId, blankChat])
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
    const expectedThread = pane.getState().activeThreadId
    if (reference.kind === 'thread' && reference.threadId) {
      const refused = pastedThreadRefusal(reference.threadId)
      if (refused) throw new Error(refused)
    }
    // A chat takes only the files and projects of the computer it runs on: a path of another one means nothing to its agent.
    const foreign = referenceRefusal(reference, remoteNode, computerName)
    if (foreign) throw new Error(foreign)
    const resolved = await resolveChatReference(reference)
    const state = pane.getState()
    if (state.profileId !== expectedProfile || state.activeThreadId !== expectedThread) return
    state.addComposerReference(expectedThread, resolved)
    setSendError(null)
  }, [pastedThreadRefusal, remoteNode, computerName, pane])
  const sendIds = useRef(new SendRetryIds<string>())
  const preparingSendsRef = useRef(new Set<string>())
  const [preparingSends, setPreparingSends] = useState<ReadonlySet<string>>(preparingSendsRef.current)
  const promptOnTheWay = usePane((state) => Boolean(state.pendingPromptSends[workspacePendingKey(state.profileId, state.activeThreadId)]))
  // A side pane is one thread's, and says what went wrong there while another tab of the panel was shown.
  useEffect(() => { if (!sidePanel) setSendError(null); setSendChanges(null); setConnectionFailed(false) }, [profileId, activeThreadId, blankChat])
  const [optimisticQueueItems, setOptimisticQueueItems] = useState<SendingQueueItem[]>([])
  // Once a push has shown the saved row, the queue owns its lifetime. A send reply can still carry that row
  // after the queue has taken it, including when the thread was hidden for both updates.
  const sendsAwaitingQueue = useRef(new Map<string, { threadId: string; observed: boolean; onObserved?: () => void; steerPreviewId?: string | null }>())
  // Sends the person took away here before their computer answered, by request id, each with what gives that id up. One
  // its queue lists after all is taken out there too, so it never runs beside the copy they sent again.
  const withdrawnSends = useRef(new Map<string, () => void>())
  const takingOut = useRef(new Map<string, Promise<void>>())
  /** Takes a withdrawn send out of its computer's queue. Rejects while that computer has not said it is out. */
  const takeOutThere = useCallback((threadId: string, itemId: string, requestId: string | undefined): Promise<void> => {
    const giveUpId = requestId && withdrawnSends.current.get(requestId)
    if (!giveUpId) return Promise.resolve()
    const underWay = takingOut.current.get(requestId)
    if (underWay) return underWay
    const removal = window.mousse.queue.remove(threadId, itemId).then(() => {
      withdrawnSends.current.delete(requestId)
      // A computer answers a send it already took with that send, removed or not: the same text is now a new message.
      giveUpId()
    }, (error) => {
      const code = errorCodeOf(error)
      // It started there first. The same text sent again is answered with that run.
      if (code === 'item_started' || code === 'queue_item_not_found') { withdrawnSends.current.delete(requestId); return }
      giveUpId()
      throw error
    }).finally(() => takingOut.current.delete(requestId))
    takingOut.current.set(requestId, removal)
    return removal
  }, [])
  const onQueueObserved = useCallback((id: string, items: QueuedMessage[], previous: readonly QueuedMessage[]) => {
    if (pane.getState().profileId !== profileId) return
    for (const item of items) {
      takeOutThere(id, item.id, item.clientRequestId).catch(() => undefined)
      const sent = item.clientRequestId && sendsAwaitingQueue.current.get(item.clientRequestId)
      if (sent && sent.threadId === id) {
        sent.observed = true
        sent.onObserved?.()
        if (sent.steerPreviewId) pane.getState().dropMessage(id, sent.steerPreviewId)
      }
    }
    if (items.length) setOptimisticQueueItems((current) => {
      const remaining = current.filter((optimistic) => optimistic.threadId !== id || !items.some((item) => sameQueuedSend(item, optimistic)))
      return remaining.length === current.length ? current : remaining
    })
    // Direct Steer has no request id. Retire its preview when the service lists the steer, including a first list
    // after Stop already put it back in the queue. A repeated list must not consume a later send of the same words.
    const state = pane.getState()
    const transcript = state.activeThreadId === id ? state.messages : peekCachedMessages(id)
    if (!transcript) return
    const previews = transcript.filter((message) => message.steered && message.id.startsWith('optimistic:'))
    if (!previews.length) return
    const confirmed: ChatMessage[] = items.filter((item) => !item.clientRequestId && !item.internal && !item.origin &&
      (item.intent === 'steer' || item.heldAfterStop) &&
      !previous.some((before) => before.id === item.id && (before.intent === 'steer' || before.heldAfterStop)) &&
      !transcript.some((message) => message.id === item.id || message.queueItemId === item.id)
    )
      .map((item) => ({ id: item.id, role: 'user', content: item.content, timestamp: item.enqueuedAt }))
    const remaining = new Set(withoutLandedCopies(previews, confirmed))
    for (const preview of previews) {
      if (!remaining.has(preview)) state.dropMessage(id, preview.id)
    }
  }, [pane, profileId, takeOutThere])
  // A compaction the person started is running: a message sent now waits in the queue until it ends.
  const compactionRunning = useMemo(
    () => messages.some((message) => message.kind === 'context_compaction' && message.streaming === true && message.compaction?.manual === true),
    [messages]
  )
  // The history Send now keeps when it skips the compaction ("182K"), from the context snapshot.
  const historyTokens = historyTokensOf(contextUsage) || undefined
  const compactionHold = useMemo(() => (compactionRunning ? { historyTokens } : null), [compactionRunning, historyTokens])
  // An unsaved edit of a queued message that started meanwhile goes to its thread's composer (shown or not) with the
  // message's images, browser elements and references. Files are kept by thread here, like a paste.
  const addComposerFiles = useCallback((threadId: string, files: AttachedFile[]) => {
    changeMedia(composerMediaKey(threadId), (current) => ({ files: [...current.files, ...files] }))
  }, [changeMedia])
  // What the person picks on a page of this thread's browser goes to its composer.
  useEffect(() => (!sidePanel && activeThreadId ? registerBrowserChat(activeThreadId, ({ text, file }) => {
    setInput((current) => (current ? `${current}\n\n${text}` : text))
    if (file) addComposerFiles(activeThreadId, [file])
  }) : undefined), [sidePanel, activeThreadId, setInput, addComposerFiles])
  const onQueueDraftToComposer = useCallback((threadId: string, recovered: RecoveredQueueDraft) => {
    // Images that could not be fetched are said above the composer (or in a toast for a thread not shown), never dropped silently.
    void restoreQueuedDraft(threadId, recovered, addComposerFiles, (count) => {
      if (pane.getState().activeThreadId === threadId) setSendError(lostImagesLine(count))
      else showToast({ tone: 'error', message: lostImagesLine(count) })
    })
  }, [addComposerFiles])
  // Whether a queued message's own row is in the shown thread's transcript: the steer it was (the same id), or the prompt
  // of the turn it started. Looked for in what is loaded, then in the thread read again, then in earlier pages.
  const arrivedInThread = useCallback(async (threadId: string, item: QueuedMessage): Promise<boolean> => {
    const isItsRow = (message: ChatMessage) => message.id === item.id || message.queueItemId === item.id
    const loaded = () => pane.getState().activeThreadId === threadId && pane.getState().messages.some(isItsRow)
    if (loaded()) return true
    await window.mousse.threads.select(threadId)
    if (loaded()) return true
    let { earlier, oldest }: { earlier?: { before: string }; oldest?: string } =
      { earlier: pane.getState().earlierByThread[threadId], oldest: pane.getState().messages[0]?.timestamp }
    for (let page = 0; page < 5 && earlier && oldest && oldest > item.enqueuedAt; page += 1) {
      const read = await window.mousse.threads.loadEarlier(threadId, earlier.before)
      if (read.messages.some(isItsRow)) return true
      earlier = read.earlier
      oldest = read.messages[0]?.timestamp
    }
    return false
  }, [pane])
  // The transcript's last prompt: the queue keeps a message that starts its turn until that turn's prompt shows.
  let lastUserMessage: (typeof messages)[number] | undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') { lastUserMessage = messages[index]; break }
  }
  // The transcript's last turn is the one a message sent now joins: a turn that takes steers runs, or a prompt sent
  // here is on its way (shown last). Otherwise, while a turn is set up (a wake, the queue's next message, a prompt from
  // another window), it would land in the previous turn's finished reply: it waits first in the queue instead.
  const replyTakesSteer = usePane((s) => (s.activeThreadId ? turnTakesSteer(s.turnStates[s.activeThreadId]) : false))
  const queue = useThreadQueue({
    threadId: activeThreadId,
    sidePanel,
    turnSettingUp: turnState?.phase === 'queued',
    replyTakesSteer,
    optimisticItems: optimisticQueueItems,
    arrivedInThread,
    onQueueObserved,
    hold: compactionHold,
    onDraftToComposer: onQueueDraftToComposer,
    lastPromptId: lastUserMessage?.id ?? null,
    lastPromptQueueItemId: lastUserMessage?.queueItemId ?? null
  })
  // Read when a message is sent: whether something waits in the queue ahead of it.
  const queueItemsRef = useRef(queue.items)
  queueItemsRef.current = queue.items
  // The notice about the moved edit goes once the composer is empty again (sent or cleared).
  const { draftMoved: queueDraftMoved, dismissDraftMoved, keepAnswered: keepAnsweredItem } = queue
  useEffect(() => { if (queueDraftMoved && !input.trim()) dismissDraftMoved() }, [queueDraftMoved, input, dismissDraftMoved])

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
  // A message sent on another device says which one.
  const userMessages = useMemo(() => messages.reduce((count, message) => count + (message.role === 'user' && (message.turnId || message.steered) ? 1 : 0), 0), [messages])
  // One that waits says it too, by whoever edited it last.
  const waiting = [...queue.items, ...queue.steers]
  const turnSenders = useTurnSenders(
    activeThreadId, activeThread?.node, Boolean(activeThread?.sentFrom) || waiting.some((item) => item.sentFrom),
    [userMessages, ...waiting.map((item) => `${item.id} ${item.starter}`)].join()
  )
  // Permission requests show inline in the turn that asked them, with the answer they got; agent questions keep the dialog.
  const permissionRequests = usePermissionRequests(activeThreadId, setSendError, describeAnswerOutcome, sidePanel)
  const placePermissionRequests = permissionRequests.place
  // Steers sent here show in the reply from the click, until the copy the service writes there arrives.
  // The live turn's steers it has not read yet (and messages whose delivery is uncertain) show at the tail of the reply,
  // until each one's own row arrives.
  const steersTaken = useAppStore((state) => (activeThreadId ? state.turnStates[activeThreadId]?.steersTaken : undefined))
  const transcript = useMemo(() => withPendingSteers(messages, queue.steers, queue.uncertain, steersTaken), [messages, queue.steers, queue.uncertain, steersTaken])
  const uiMessages = useMemo(() => mousseToUIMessages(transcript, turnSenders), [transcript, turnSenders])
  // Placed in a separate pass, so a permission request arriving or being answered does not convert the transcript again.
  // Messages a delta did not change stay the same objects, so only the turn that changed renders again.
  const shownMessagesRef = useRef<UIMessage[]>([])
  // A key in this computer's thread is saved here, for that thread only (`secrets.keepPasted`).
  const threadKeyHint = useMemo<ComposerKeyHint | undefined>(() => (activeThreadId && !unmade && !activeThread?.node ? {
    chat: `thread:${activeThreadId}`,
    save: async (value) => (await window.mousse.platformRequest.request<{ name: string }>('secrets.keepPasted', { threadId: activeThreadId, value, keep: DEFAULT_SECRET_KEEP })).name
  } : undefined), [activeThreadId, activeThread?.node, unmade])
  // A thread of another computer answers its cards from here too; one whose computer is too old for that says where to
  // answer them instead.
  const secretCardsThere = Boolean(activeThread?.node) && secretCardsOutdated
  const secretRequestsElsewhere = useSecretRequestsElsewhere(secretCardsThere ? activeThread?.node : undefined, uiMessages, turnPhase)
  const shownMessages = useMemo(() => {
    // An open secret request is the form at the end of the turn that asked for it.
    const next = reuseUIMessages(shownMessagesRef.current, placePermissionRequests(withSecretRequests(uiMessages, secretCardsThere ? secretRequestsElsewhere : secretRequests), turnSenders))
    shownMessagesRef.current = next
    return next
  }, [uiMessages, turnSenders, placePermissionRequests, secretRequests, secretRequestsElsewhere, secretCardsThere])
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
  const reportedTurnActive = usePane((state) => isThreadTurnActive(state, state.activeThreadId))
  const turnActive = reportedTurnActive || optimisticSubagentStarting
  const turnBusy = turnActive || promptOnTheWay
  // Stop also ends a turn that waits on an approval or an answer (it closes the request).
  const turnStoppable = isTurnStoppable(turnState)
  // Up in an empty composer brings back the last prompt sent in this thread: its text, without attachments.
  const lastPrompt = useCallback(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!
      if (message.role !== 'user') continue
      const text = parseUserMessageContent(message.content, Boolean(message.images?.length)).text
      if (text) return text
    }
    return undefined
  }, [messages])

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
  // Agent questions (not an approval request or a workflow's step, which only the card answers) take the composer's message as an answer.
  const questionsTakeMessage = showQuestions && !pendingQuestions?.approval && !pendingQuestions?.questions[0]?.workflow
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

  // A deleted thread's staged files and voice notes (a recovered queued edit's images among them) are let go.
  useEffect(() => pane.subscribe((state, previous) => {
    for (const threadId of deletedThreadIds(previous, state)) {
      const key = composerMediaKey(threadId)
      const held = media.getState()[key]
      if (!held || key === activeMediaKeyRef.current) continue
      releaseComposerMediaUrls(held)
      setComposerMedia(media, key)
    }
  }), [])

  useEffect(() => {
    if (sidePanel) return
    return () => {
      for (const held of Object.values(media.getState())) releaseComposerMediaUrls(held)
      media.setState({}, true)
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
    // Show the model as soon as settings arrive: the model list can take much longer (right after a start it waits for
    // every provider's first check), and skill discovery longer still. The list is kept when it answers.
    const optionsRequest = window.mousse.settings.getOptions()
    optionsRequest.catch(() => undefined)
    const settings = await window.mousse.settings.get()
    setReadDefaultMode({ profileId, mode: normalizePermissionMode(settings.permissions?.defaultMode) })
    // The thread's model, else the one the composer starts on; with neither yet, the shown model stays.
    // Only the newest read (and no pick since it began) sets the model shown: settings read before a pick are older than it.
    if (selectionRequest === selectionRequestRef.current) {
      const selectedModel = composerSelection({ threadModel: selectionThreadModel, profileDefault: settings.provider, providers: providersRef.current })
      setProfileDefault((current) =>
        current?.llmProvider === settings.provider.llmProvider &&
        current.instanceId === settings.provider.instanceId &&
        current.model === settings.provider.model &&
        current.effort === settings.provider.effort
          ? current
          : { ...settings.provider }
      )
      // The picker shows the other computer's model while a chat that runs there is open.
      if (!remoteNodeRef.current && selectedModel) {
        setSelectedLlmProvider(selectedModel.llmProvider)
        setSelectedInstanceId(selectedModel.instanceId)
        setSelectedModel(selectedModel)
      }
    }

    const options = await optionsRequest
    setCatalog((current) => keepCatalog(current, options.llmProviders))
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
  shownSelectionRef.current = selectionKey({ instanceId: selectedInstanceId, llmProvider: selectedLlmProvider, ...selectedModel })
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
  useEffect(() => {
    if (!remoteNode || !remoteOptions.loaded) return
    const own = remoteOwnModel
    const pick = remoteComposerSelection(own, remoteDefaultRef.current, providersRef.current)
    const context = `${remoteNode}\u0000${remoteDraft}\u0000${own ? JSON.stringify(own) : ''}`
    const applied = remoteAppliedRef.current
    if (applied?.context === context && applied.shown !== shownSelectionRef.current) return
    setSelectedLlmProvider(pick?.llmProvider ?? '')
    setSelectedInstanceId(pick?.instanceId)
    setSelectedModel(pick ?? { model: '' })
    remoteAppliedRef.current = {
      context,
      shown: pick ? selectionKey(pick) : selectionKey({ llmProvider: '', model: '' })
    }
  }, [remoteNode, remoteDraft, remoteOptions.loaded, remoteDefaultKey, remoteOwnModel, providers])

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
    const raw = buildComposerMessageContent(input, attachedFiles, voiceMessages, references)
    // An inline `@skill` token rides in the typed text: strip it, the skill
    // travels as the per-message mode override instead.
    return removeInlineSkillToken(raw, enabledSkills)
  }, [attachedFiles, enabledSkills, input, voiceMessages, references])

  useEffect(() => {
    if (unmade) return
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
    unmade,
    contextKey,
    contextVersion,
    measureContext,
    messages,
    input,
    attachedFiles,
    voiceMessages,
    selectedProviderId,
    selectedModel.model,
    selectedModel.effort,
    turnRunId,
    chatMode,
    reportedTurnActive,
    buildMessageContent
  ])

  // A long tool loop can compact native context without adding a presentation message at
  // that exact boundary. Poll lightly while active so the ring drops from a stale 100%
  // even when streaming updates keep resetting the normal message-change debounce.
  useEffect(() => {
    if (!reportedTurnActive) return
    const refresh = () => measureContext(activeThreadId, contextKey, contextVersion, buildMessageContent())
    const interval = window.setInterval(refresh, 5_000)
    return () => window.clearInterval(interval)
  }, [reportedTurnActive, activeThreadId, contextKey, contextVersion, measureContext, buildMessageContent])

  // Prefer the closed-over file list so a post-send `clearComposer(false)` +
  // success-path revoke still frees the object URLs that were staged for that send
  // (the per-thread map entry is already empty by then).
  const releaseComposerUrls = useCallback(() => {
    releaseComposerMediaUrls({ files: attachedFiles, voice: voiceMessages })
  }, [attachedFiles, voiceMessages])

  const clearComposer = useCallback((releaseUrls = true, left = false) => {
    flushComposerDraft()
    clearComposerDraft(activeThreadId)
    // Another thread is shown by now: only what this one's composer held goes.
    if (left) {
      clearComposerReferences(activeThreadId)
      setComposerWorkspaceDraft(activeThreadId)
      setComposerMedia(media, composerMediaKey(activeThreadId))
      if (releaseUrls) releaseComposerUrls()
      return
    }
    const currentThreadId = pane.getState().activeThreadId
    clearComposerDraft(currentThreadId)
    clearComposerReferences(currentThreadId)
    setComposerWorkspaceDraft(currentThreadId)
    // Clear the media bucket currently on screen (may still be `__blank__` while a
    // first-send thread is being created).
    const key = activeMediaKeyRef.current
    setComposerMedia(media, composerMediaKey(activeThreadId))
    setComposerWorkspaceDraft(activeThreadId)
    if (releaseUrls) releaseComposerUrls()
    setComposerMedia(media, key)
    // Drop a leftover blank bucket after blank → thread promotion so those
    // screenshots cannot reappear if the user opens a fresh blank composer.
    if (key !== '__blank__') {
      const blank = media.getState().__blank__
      if (blank) {
        if (releaseUrls) releaseComposerMediaUrls(blank)
        setComposerMedia(media, '__blank__')
      }
    }
    clearComposerReferences(activeThreadId)
  }, [releaseComposerUrls, activeThreadId, clearComposerDraft, clearComposerReferences, setComposerWorkspaceDraft, pane, flushComposerDraft])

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
      steer?: boolean,
      /** The copy of this message shown since the click (a new chat's first message): it is kept, not painted again. */
      firstPrompt?: ShownFirstPrompt,
      steerTarget?: { runId?: string; retry?: SteerRetry },
      /**
       * A message sent from a control, not the composer (Continue): why it did not go out is told here instead of the
       * notice above the composer (nothing when the person cancelled it), and its text is never put in the composer.
       */
      reportUnsent?: (reason: string) => void,
      /**
       * `onAdmitted`: called once the service has the message, which is sooner than this resolves for a message that
       * starts a turn (its send answers when that turn ends): its saved prompt shows, its queue row shows, or the send
       * answers.
       */
      options?: {
        spoken?: true
        /** The id a spoken message keeps until it is saved (`VoiceSendOptions.requestId`). */
        requestId?: string
        onAdmitted?: () => void
        preparingQueueId?: string
        /** A new side chat's first message: what waits in the queue was sent after it. */
        madeChat?: boolean
        /**
         * Files to a thread on another computer (`OrchestratorSendRequest.files`), each with the name it is sent by.
         * Until the saved copy arrives the message shows with those names (`withSentFileNames`).
         */
        routed?: { files: Array<{ name: string; data: string }> }
      }
    ) => {
      const routed = options?.routed?.files.length ? options.routed : undefined
      if (!content && !(images && images.length) && !routed) return

      const stillVisible = () => pane.getState().profileId === profileId && pane.getState().activeThreadId === targetThreadId
      // The notices above the composer are about the thread on screen, which may be another one by now.
      if (stillVisible()) {
        setConnectionFailed(false)
        setSendError(null)
      }
      /** Puts a message that did not go back in its own thread's composer, shown or not. */
      const giveBack = onUnsent ?? (() => {
        const draft = storedDraft(targetThreadId)
        if (!draft) setComposerDraft(targetThreadId, extractChatReferences(content).text)
      })
      const steerRunId = steerTarget?.runId
      const request = {
        content: content || (images?.length ? IMAGE_ONLY_TEXT : ''),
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
      const transcript = stillVisible() || !targetThreadId ? pane.getState().messages : peekCachedMessages(targetThreadId) ?? []
      const seenBefore = new Set(transcript.map((message) => message.id))
      // During a reply or a compaction the message goes to the queue, so it is painted there; so does one sent while
      // an earlier prompt is still on its way (its turn is not reported running yet), or while messages wait in the
      // queue (between two queued turns). Messages a Stop held wait for the person: a send starts its turn at once.
      const shownState = pane.getState()
      const onTheWay = shownState.pendingPromptSends[workspacePendingKey(profileId, targetThreadId)]
      // The queue read here is the shown thread's. For a thread left since, it is as it was at the click.
      const queueWaiting = !options?.madeChat && Boolean(targetThreadId) && targetThreadId === queue.threadId && (stillVisible()
        ? queueItemsRef.current.some((item) => item.id !== options?.preparingQueueId && !item.heldAfterStop)
        : Boolean(options?.preparingQueueId))
      const activeNow = isThreadTurnActive(shownState, targetThreadId) || (stillVisible() && optimisticSubagentStarting)
      const queuesNow = activeNow || compactionRunning || Boolean(onTheWay) || queueWaiting
      const steeringNow = Boolean(queuesNow && steer && targetThreadId && turnTakesSteer(shownState.turnStates[targetThreadId]))
      const optimisticMessageId = (!queuesNow || steeringNow) && targetThreadId
        ? firstPrompt?.id ?? `optimistic:${crypto.randomUUID()}`
        : null
      if (firstPrompt) {
        firstPrompt.taken = true
        // Shown since the click: it stays as it is (the same row, the same start), or goes to the queue with the send.
        if (optimisticMessageId !== firstPrompt.id) pane.getState().dropMessage(targetThreadId, firstPrompt.id)
      }
      const finishPrompt = queuesNow ? undefined : shownState.beginPromptSend(profileId, targetThreadId)
      if (optimisticMessageId) {
        pane.getState().addMessage({
          id: optimisticMessageId,
          role: 'user',
          content: shown,
          timestamp: optimisticMessageId === firstPrompt?.id ? firstPrompt.at : new Date().toISOString(),
          images,
          steered: steeringNow
        }, targetThreadId)
      }
      const optimisticQueueId = queuesNow && targetThreadId && !steeringNow
        ? options?.preparingQueueId ?? `optimistic:${crypto.randomUUID()}`
        : null
      if (optimisticQueueId && targetThreadId) {
        setOptimisticQueueItems((current) => [...current.filter((item) => item.id !== optimisticQueueId), {
          id: optimisticQueueId,
          threadId: targetThreadId,
          content: shown,
          mode,
          images,
          enqueuedAt: new Date().toISOString(),
          order: Number.MAX_SAFE_INTEGER,
          ...(request.steer ? { intent: 'steer' as const, state: 'steering' as const } : { intent: 'normal' as const, state: 'pending' as const }),
          source: 'gui',
          starter: 'local'
        }])
      } else if (options?.preparingQueueId) {
        setOptimisticQueueItems((current) => current.filter((item) => item.id !== options.preparingQueueId))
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
      let admitted = !options?.onAdmitted && !finishPrompt
      const admit = () => {
        if (admitted) return
        admitted = true
        stopWatchingAdmission?.()
        finishPrompt?.()
        options?.onAdmitted?.()
      }
      const stopWatchingAdmission = admitted ? undefined : pane.subscribe((state, previous) => {
        if (state.profileId !== profileId || state.activeThreadId !== targetThreadId || state.messages === previous.messages) return
        if (startedAsPrompt(state.messages, previous.messages, seenBefore, shown, optimisticMessageId)) admit()
      })
      // Promote drafts immediately and pin the thread to the top of its group
      // on user send. Agent streaming must not change sidebar order.
      if (targetThreadId) {
        const store = pane.getState()
        const current = useAppStore.getState().threads.find((t) => t.id === targetThreadId)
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
      let pendingQueue: { threadId: string; observed: boolean; onObserved: () => void; steerPreviewId: string | null } | undefined
      const node = parseQualifiedId(targetThreadId ?? '')?.node
      // A queued copy is never locked for as long as its computer stays silent: after a moment it says so, and the person
      // can remove it or take its text back. Its answer, when it comes, then changes nothing here.
      let letGo: 'removed' | 'back' | undefined
      const offerBack = () => {
        const leave = (how: typeof letGo) => () => {
          if (letGo) return
          letGo = how
          withdrawnSends.current.set(requestId, () => sendIds.current.settle(signature, requestId, 'refused'))
          // Its text sent again goes with the same id, so a computer that has it does not run it twice. After a Remove the
          // same words are a new message.
          if (how === 'back') sendIds.current.replied(requestId)
          else sendIds.current.settle(signature, requestId, 'refused')
          setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
          setSendError(null)
          if (how !== 'back') return
          if (onUnsent) onUnsent()
          else setInput((current) => current || extractChatReferences(content).text)
        }
        const unanswered = { computer: node ? computerName(node as NodeId) : 'Mousse', remove: leave('removed'), takeBack: leave('back') }
        setOptimisticQueueItems((current) => current.map((item) => (item.id === optimisticQueueId ? { ...item, unanswered } : item)))
      }
      let unansweredTimer: number | undefined
      // The service has the message, which is well before it is saved: it stops looking pending.
      const showTaken = () => {
        window.clearTimeout(unansweredTimer)
        if (targetThreadId && optimisticMessageId) pane.getState().markMessageTaken(targetThreadId, optimisticMessageId)
        if (optimisticQueueId) setOptimisticQueueItems((current) => current.map((item) => item.id === optimisticQueueId ? { ...item, taken: true, unanswered: undefined } : item))
      }
      let stopWatchingTaken: (() => void) | undefined
      try {
        // Keep retry identities across navigation without retaining message/image bodies. The message is sent even if
        // its thread was left meanwhile: it is already shown there.
        signature = steerTarget?.retry?.signature ?? await sendSignature(profileId, targetThreadId, content, mode, images, request.steer, routed?.files)
        let retry = steerTarget?.retry ?? sendIds.current.retry(signature) ??
          (options?.requestId ? { id: options.requestId, context: request.steerRunId } : undefined)
        // Its earlier copy is being taken out of that computer's queue: once it is out, this is a new message.
        const removal = retry && takingOut.current.get(retry.id)
        if (removal) {
          await removal.catch(() => undefined)
          retry = sendIds.current.retry(signature)
        }
        if (request.steer && retry) request.steerRunId = retry.context
        // The service's retry key: a send that may have arrived lends its id to the same message sent again.
        requestId = sendIds.current.begin(signature, request.steerRunId, retry)
        const sentId = requestId
        // While a send again after a reconnect is on its way: the service took it (`sendWhileReconnecting`).
        let admittedAgain: (() => void) | undefined
        pendingQueue = targetThreadId ? {
          threadId: targetThreadId, observed: false, onObserved: () => { admit(); admittedAgain?.() },
          steerPreviewId: steeringNow ? optimisticMessageId : null
        } : undefined
        if (pendingQueue) sendsAwaitingQueue.current.set(sentId, pendingQueue)
        withdrawnSends.current.delete(sentId)
        // The daemon's item carries the same id: whichever arrives first, the queue shows one. So does an earlier copy of
        // this send that was never answered.
        if (optimisticQueueId) {
          setOptimisticQueueItems((current) => current.flatMap((item) => item.id === optimisticQueueId ? [{ ...item, clientRequestId: sentId }] : item.clientRequestId === sentId ? [] : [item]))
          unansweredTimer = window.setTimeout(offerBack, SEND_UNANSWERED_MS)
        }
        if (targetThreadId && !await waitForThreadModelSave(profileId, targetThreadId)) {
          throw new Error("Couldn't save the selected model. Try sending again.")
        }
        if (pane.getState().profileId !== profileId) return false
        // Another computer answers a send as it accepts it; the service here answers when the turn ends.
        if (targetThreadId && !node) stopWatchingTaken = watchSendTaken(pane, targetThreadId, sentId, showTaken)
        // A send that never reached the service (the window was reconnecting) stays shown and waits, then goes again
        // with the same id once the window reconnects. One that may have arrived is answered below as before.
        const result = await sendWhileReconnecting(() => targetThreadId
          ? window.mousse.orchestrator.sendToThread(targetThreadId, { requestId: sentId, ...request })
          : window.mousse.orchestrator.send({ requestId: sentId, ...request }), {
          waiting: (cancel) => {
            setReconnectingSends((current) => [...current, { id: sentId, threadId: targetThreadId ?? null, cancel }])
            // Saved with the thread's draft meanwhile: a reload or a restart puts the message back in the composer.
            useAppStore.getState().holdSendAwaitingReconnect(sentId, profileId, targetThreadId ?? null, extractChatReferences(content).text)
          },
          done: () => {
            setReconnectingSends((current) => current.filter((entry) => entry.id !== sentId))
            useAppStore.getState().releaseSendAwaitingReconnect(sentId)
          },
          mayResend: () => !letGo && pane.getState().profileId === profileId,
          // Its saved prompt in the transcript, or its row in the queue.
          admitted: (onAdmitted) => {
            admittedAgain = onAdmitted
            const stop = pane.subscribe((state, previous) => {
              if (state.profileId !== profileId || state.activeThreadId !== targetThreadId || state.messages === previous.messages) return
              if (startedAsPrompt(state.messages, previous.messages, seenBefore, shown, optimisticMessageId)) onAdmitted()
            })
            return () => {
              stop()
              admittedAgain = undefined
            }
          }
        }).finally(() => sendIds.current.replied(sentId))
        // A queued message whose connection was lost shows nowhere yet: it is asked about, as one not confirmed.
        if (result.error && (result.requestAcknowledged === false || (optimisticQueueId && result.error.code === 'workspace_connection_lost'))) throw result.error
        admit()
        if (letGo) {
          if (result.queued && result.queueItem) takeOutThere(result.queueItem.threadId, result.queueItem.id, sentId).catch(() => undefined)
          return letGo === 'back' ? 'uncertain' : true
        }
        showTaken()
        sendIds.current.settle(signature, requestId, 'answered')
        if (pane.getState().profileId !== profileId) return
        // A computer whose Mousse takes no Steer with a send took the message alone, then was asked to send it now: said
        // when that was refused (it waits in the queue) or got no answer (the queue shows it if it still waits).
        if (stillVisible() && result.steerRefused) setSendError(STEER_QUEUED)
        else if (stillVisible() && result.steerUncertain) setSendError(STEER_SEND_NOW_UNCONFIRMED)
        // A queue push can replace the copy before the send answers. Reconcile it even after navigation.
        if (optimisticQueueId) setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
        // A queued message is shown in the queue. A replay of a delivered Steer already has its own transcript row.
        const leavesTranscript = optimisticMessageId && (result.queued || (request.steer && result.accepted && result.steerApplied))
        if (leavesTranscript) pane.getState().dropMessage(targetThreadId, optimisticMessageId)
        // No update has listed it, and none may come: the queue shows it until that computer says what became of it. The
        // pictures sent stay with it, as the answer may name them only.
        if ((optimisticQueueId || leavesTranscript) && result.queued && result.queueItem && !pendingQueue?.observed) {
          keepAnsweredItem(images?.length ? { ...result.queueItem, images } : result.queueItem)
        }
        if (!stillVisible()) return
        if (result.error) {
          // A failed turn shows its error in the transcript, with Retry. Only a lost connection to the service is a notice here.
          if (result.error.code === 'workspace_connection_lost') setSendError(sendErrorLine(result.error), result.error)
          // Admission succeeded: the prompt is already saved in the transcript.
          return true
        }
        return true
      } catch (error) {
        // A send the service refused ran nothing: the same text sent again is a new message. One with no
        // answer (a timeout, another computer that did not confirm) keeps its id, so sending it again replays it.
        const observed = pendingQueue?.observed
        const uncertain = isOutcomeUncertain(error) || errorCodeOf(error) === 'workspace_connection_lost'
        sendIds.current.settle(signature, requestId, observed ? 'arrived' : uncertain ? 'unknown' : 'refused')
        if (pane.getState().profileId !== profileId) return
        // A computer that could not be read is asked again until it answers, whatever thread is shown, so a message never
        // stays on its way for good. Only while this is still the send to settle, or one still to take out there.
        const unsettled = () => pane.getState().profileId === profileId &&
          (letGo ? withdrawnSends.current.has(requestId) : sendIds.current.retry(signature)?.id === requestId)
        const askWhatBecameOfIt = (thread: string) => settleUncertainSend({
          // Read again in view only: a thread the person left is never brought back to the screen.
          refresh: () => stillVisible() ? window.mousse.threads.select(thread) : Promise.resolve(),
          again: async (attempt) => {
            if (unsettled()) await nextChanceOn(node, attempt)
            return unsettled()
          },
          arrived: async () => {
            // A queued message still waits in the queue; the update that lists it may have been lost with the answer.
            if (optimisticQueueId) {
              const item = (await window.mousse.queue.list(thread)).find((entry) => entry.clientRequestId === requestId)
              if (item && letGo) await takeOutThere(thread, item.id, requestId)
              else if (item) keepAnsweredItem(images?.length ? { ...item, images } : item)
              if (item) return true
            }
            // Files are named by that computer, so a message with the same words says nothing of a send with files.
            if (!request.steer && !optimisticQueueId && !routed && stillVisible() && pane.getState().messages.some((message) =>
              message.role === 'user' && !message.id.startsWith('optimistic:') && !seenBefore.has(message.id) && sameSentMessage(shown, message.content))) return true
            // Not shown: a steer may be read already, a queued one may have started its turn, and the thread may not be
            // the one in view. Whether it was taken is asked by its request id.
            return sendAccepted(thread, requestId)
          },
          dropOptimistic: () => {
            if (optimisticQueueId) setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
            if (optimisticMessageId) pane.getState().dropMessage(thread, optimisticMessageId)
          }
        }).then((outcome) => {
          if (letGo) withdrawnSends.current.delete(requestId)
          return outcome
        })
        if (letGo && uncertain && targetThreadId) void askWhatBecameOfIt(targetThreadId)
        // Its files came back with its text.
        if (letGo) return letGo === 'back' ? 'uncertain' : true
        if (observed) return true
        // Cancelled while it waited for the window to reconnect, or stopped before its turn started: nothing ran, and nothing is said.
        const cancelled = isSendCancelled(error) || errorCodeOf(error) === 'thread_stopped'
        const refusal = boundSendRefusal(error, Boolean(expect)) ?? (targetThreadId ? unconfirmedLine(error) : undefined) ?? sendErrorLine(error)
        if (reportUnsent && !uncertain) reportUnsent(cancelled ? '' : refusal)
        // Said already: the thread's own notice has the reason and Retry (`SetupFailureNotice`).
        const known = ['folder_not_answering', THREAD_SETUP_FAILED].includes(errorCodeOf(error) ?? '')
        if (!stillVisible() && uncertain && !targetThreadId) return 'uncertain' as const
        if (!stillVisible() && !uncertain) {
          // Refused while another thread was open: it comes back in its own thread, and that is said here.
          if (!reportUnsent && !cancelled && !known) {
            if (reconnectGaveUp(error)) {
              const name = pane.getState().threads.find((thread) => thread.id === targetThreadId)?.name
              showToast({ tone: 'error', message: `Couldn’t reconnect to Mousse’s background service, so your message${name ? ` to “${name}”` : ''} wasn’t sent. It’s back in that thread’s composer.` })
            } else sayNotSentFrom(targetThreadId, refusal)
          }
          if (!onUnsent && !reportUnsent) giveBack()
          if (optimisticMessageId) pane.getState().dropMessage(targetThreadId, optimisticMessageId)
          if (optimisticQueueId) setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
          return false
        }
        if (!reportUnsent && !cancelled && !known && stillVisible()) setSendError(refusal, error)
        // Settings changed since they were shown: the composer shows what the thread really runs now, and for a thread of
        // another computer that computer's default mode too, which the thread may run in.
        const refusedCode = errorCodeOf(error)
        // A thread without a mode or model of its own runs on the profile's, which may have changed unheard too.
        if (refusedCode === 'thread_settings_changed') refreshSelection().catch(() => undefined)
        if ((refusedCode === 'thread_settings_changed' || refusedCode === 'first_send_unbound') && targetThreadId) {
          void window.mousse.threads.get(targetThreadId).then((thread) => { if (thread && stillVisible()) pane.getState().upsertThread(thread) }).catch(() => undefined)
          const node = pane.getState().threads.find((thread) => thread.id === targetThreadId)?.node
          if (node) void readComputerModels(node as NodeId).catch(() => undefined)
        }
        const changes = pendingChangesDetails(error)
        if (stillVisible()) setSendChanges(changes ? { line: sendErrorLine(error), message: errorText(error), details: changes } : null)
        if (uncertain && targetThreadId) {
          // No answer came (another computer did not confirm, or the reply timed out): the message may be there. Keep what is shown, read the thread again,
          // and only then say whether it arrived. Sending the same text again replays this request, so it cannot run twice.
          if (optimisticQueueId) offerBack()
          void askWhatBecameOfIt(targetThreadId).then((outcome) => {
            if (letGo) return
            // It arrived: the same text sent later is a new message, not a repeat of this one.
            sendIds.current.settle(signature, requestId, outcome === 'arrived' ? 'arrived' : 'unknown')
            // It did not arrive while the person was in another thread: its text and files wait in that thread's composer.
            // Only while it is still this send: a retry with the same id may be on its way and settle it instead.
            const stillThisSend = sendIds.current.retry(signature)?.id === requestId
            if (!stillVisible()) {
              if (outcome === 'missing' && stillThisSend && pane.getState().profileId === profileId) {
                if (reportUnsent) reportUnsent(notArrivedLine(error, 'It'))
                else {
                  sayNotSentFrom(targetThreadId, notArrivedLine(error, 'It'))
                  giveBack()
                }
              }
              return
            }
            if (outcome === 'missing' && sendIds.current.retry(signature)?.id === requestId && reportUnsent) {
              reportUnsent(notArrivedLine(error, 'It'))
            } else if (outcome === 'missing' && sendIds.current.retry(signature)?.id === requestId) {
              setSendError(`${notArrivedLine(error)} It’s back in the message box.`)
              giveBack()
            } else if (outcome === 'arrived') setSendError(null)
          })
          return 'uncertain' as const
        }
        if (!onUnsent && !reportUnsent) giveBack()
        if (optimisticQueueId) {
          setOptimisticQueueItems((current) => current.filter((item) => item.id !== optimisticQueueId))
        }
        if (optimisticMessageId) pane.getState().dropMessage(targetThreadId, optimisticMessageId)
        return false
      } finally {
        window.clearTimeout(unansweredTimer)
        // The same message sent again meanwhile has its own entry under this id.
        if (sendsAwaitingQueue.current.get(requestId) === pendingQueue) sendsAwaitingQueue.current.delete(requestId)
        finishPrompt?.()
        stopWatchingTaken?.()
        stopWatchingStart?.()
        stopWatchingAdmission?.()
      }
    },
    [activeThreadId, profileId, chatMode, optimisticSubagentStarting, compactionRunning, refreshSelection, queue.threadId, queue.items.length, queue.steer, keepAnsweredItem, pane, computerName, takeOutThere, sayNotSentFrom, storedDraft, setComposerDraft]
  )

  // The thread's subagents, and whether any still runs: the chat then shows "Waiting for subagents…".
  const threadSubagents = useSubagents(newChat || unmade ? null : activeThreadId)
  const subagentsRunning = threadSubagents.some(isRunningSubagent)
  // What else it runs in the background (monitors, commands, holds, the provider's own work).
  const backgroundWork = useBackgroundWork(newChat || unmade ? null : activeThreadId)
  const stoppingTurn = usePane((s) => Boolean(s.activeThreadId && s.stopRequests[s.activeThreadId]))
  const activityKey = JSON.stringify([profileId, activeThreadId])
  const stoppingActivity = useActivityStops((ids) => ids.includes(activityKey))
  const stopping = stoppingTurn || (!turnStoppable && stoppingActivity)
  const handleStop = useCallback(async () => {
    if (stopping) return
    if (!turnStoppable) useActivityStops.setState((ids) => [...ids, activityKey], true)
    try {
      // A thread waiting only for subagents stops them. With other work, Stop ends all of it.
      if (activeThreadId && !turnStoppable && !turnBusy && subagentsRunning && !hasStoppableWork(backgroundWork)) {
        await stopAllSubagents({ stopAll: window.mousse.subagents.stopAll, abort: window.mousse.orchestrator.abort }, activeThreadId, threadSubagents)
        return
      }
      if (activeThreadId) await stopThreadNow(activeThreadId)
      else await window.mousse.orchestrator.abort()
    } catch (error) {
      const reason = readableError(error, 'Couldn’t stop the thread. Try again.')
      showToast({ tone: failureTone(error), message: isComputerUnreached(error) ? `Couldn’t stop it. ${reason}` : reason })
    } finally {
      if (!turnStoppable) useActivityStops.setState((ids) => ids.filter((id) => id !== activityKey), true)
    }
  }, [stopping, activityKey, activeThreadId, turnStoppable, turnBusy, subagentsRunning, threadSubagents, backgroundWork])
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
  const resendBusy = turnBusy
  // An approval request waits (read at the click; set below once the requests are known).
  const approvalWaitingNow = useRef(false)
  const readOnlyThere = Boolean(cannotWrite)
  const watchOnly = isWatchOnlyThread(activeThread) || readOnlyThere
  // Direct reviews fork this thread after a finished turn: only a local agent thread of this window's own pane, not a
  // new chat, an incognito chat, a bot's thread or one only watched (`reviewEligible`).
  // A reply that is not the running turn's (any reply, with none running): `hasFinishedReply`.
  const hasFinishedTurn = useMemo(() => hasFinishedReply(messages, { busy: turnBusy, turnId: turnRunId }), [messages, turnBusy, turnRunId])
  const reviewOn = !sidePanel && reviewEligible({
    threadId: activeThreadId,
    newChat,
    remote: Boolean(remoteNode),
    watchOnly,
    incognito: Boolean(activeThread?.incognito),
    botOwned: Boolean(activeThread?.botOwned),
    hasFinishedTurn
  })
  const turnActions = useMemo<TurnActions | null>(() => {
    if (!activeThreadId) return null
    // A reply's quote of an older message of a long thread loads the pages before the loaded ones, one at a time.
    // The thread pane's store keeps no pages of its own.
    const reading: TurnActions = pane === useAppStore ? {
      loadEarlier: async () => {
        const state = useAppStore.getState()
        const earlier = state.activeThreadId === activeThreadId ? state.earlierByThread[activeThreadId] : undefined
        if (!earlier) return false
        await loadEarlierPage(activeThreadId, earlier.before)
        return true
      }
    } : {}
    // All else changes the thread where it is: on a computer that doesn't let this one, none of it is offered.
    if (readOnlyThere) return reading
    const actions = createTurnActions({
      // Read at use: depending on the transcript would rebuild this on every streamed token.
      prompt: (promptId) => {
        const message = pane.getState().messages.find((entry) => entry.id === promptId && entry.role === 'user')
        // A review's question goes again as the person wrote it, without the guidance Mousse put before it.
        return message && isPersonsReviewQuestion(message.content, message.origin) ? { ...message, content: agentMessageWords(message.content, message.origin) } : message
      },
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
        const unready = continueUnready(resendBusy, approvalWaitingNow.current)
        if (unready) return failed(unready)
        void sendMessage(content, chatMode, undefined, activeThreadId, undefined, undefined, undefined, undefined, undefined, undefined, failed)
      },
      // SPEC §16.4: a run a restart left uncertain continues as itself, with the tools the person confirmed acknowledged.
      continueRunOf: (runId, failed) => {
        const unready = continueUnready(resendBusy, approvalWaitingNow.current)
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
          showToast({ tone: failureTone(error), message: readableError(error, "This turn couldn't be forked. Try again.") })
        })
      },
      // An edited prompt: the conversation goes back to before that prompt on a new branch, made and switched to in
      // one step by the daemon; the files stay as they are. The edited text is sent there, naming that branch, with the
      // prompt's images and attached files. The original stays a version to switch back to.
      editPrompt: async (promptId, turnId, text) => {
        try {
          // Read before anything is awaited: another thread's transcript may be shown after it.
          const prompt = pane.getState().messages.find((message) => message.id === promptId && message.role === 'user')
          const history = await readThreadActionHistory(activeThreadId, true)
          const action = editablePrompt(history, turnId)
          if (!action) throw new Error("This message can't be edited now.")
          // The prompt's images and files go with the edit. They are read now, before the switch puts back the
          // conversation from before the prompt; an image known here by name only (another computer's thread) is
          // fetched first, and when one cannot be, nothing changes and the line names it. The editor shows only the
          // text, so the files are named again after it.
          const original = prompt?.images ?? []
          const files = attachedFilesIn(prompt?.content ?? '')
          const markers = files.length ? formatAttachedFilesMarker(files) : ''
          const content = markers ? [text.trim(), markers].filter(Boolean).join('\n\n') : text
          const { images, missing } = await withAllImageBytes(original, (index) => window.mousse.threads.messageImage(activeThreadId, promptId, index))
          if (missing.length) throw new Error(imagesNotSentLine(missing))
          const { branch } = await window.mousse.actions.fork({
            threadId: activeThreadId, actionId: action.id, at: 'start', activate: true, name: 'Edited', expectedJournalGeneration: history.journalGeneration
          }) as { branch: { id: string } }
          invalidateThreadActionHistory(activeThreadId)
          // The switch took the prompt off the screen, so an edit that does not go is kept in this thread's composer.
          const giveBack = () => {
            flushComposerDraft()
            onQueueDraftToComposer(activeThreadId, { text, markers, images })
          }
          const sent = await sendMessage(content, chatMode, images.length ? images : undefined, activeThreadId, giveBack, branch.id)
          if (sent === false && pane.getState().profileId === profileId) giveBack()
        } catch (error) {
          showToast({ tone: failureTone(error), message: readableError(error, "The edited message wasn't sent. Try again.") })
          throw error
        }
      }
    })
    return {
      ...reading,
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
      // Review with… on a finished reply: that model and account become the composer's review target, anchored at the
      // reply, and the composer takes focus for what to ask.
      ...(reviewOn ? {
        reviewWith: ({ messageId, text }, pick) => {
          pickComposerReviewTarget(activeThreadId, pick, { anchor: { messageId, text: replyOpening(text) || 'This reply' } })
          setReplyFocusKey((count) => count + 1)
        }
      } satisfies Pick<TurnActions, 'reviewWith'> : {}),
    }
  }, [activeThreadId, resendBusy, sendMessage, chatMode, rollback, watchOnly, readOnlyThere, reviewOn, pane, profileId, flushComposerDraft, onQueueDraftToComposer])

  // Compact now (the composer's chip, the context popover): it starts at once and runs while the person types.
  // Until the daemon's compaction row arrives, and while the request is out, the chip reads Compacting….
  // Never offered beside work in progress: a running turn, or working subagents whose results come back to this thread.
  const subagentsWorking = threadSubagents.some(isWorkingSubagent)
  // The composer works as the thread shows: while it is working or waiting (its subagents, a turn that started
  // elsewhere), it offers Queue and Steer and a send follows them, even when this window has no running turn.
  // A prompt sent here counts from the send: its turn may not be reported running for a moment yet.
  // Activity is a separate push and may still describe the turn we just stopped. A completed one leaves the thread
  // Waiting for a few seconds with nothing to wait for (`THREAD_DONE_DELAY_MS`): only its background work counts then.
  const activityWorking = turnPhase === 'stopped' || (turnPhase === 'completed' && activeThreadActivity === 'waiting')
    ? hasStoppableWork(backgroundWork)
    : isThreadActivityActive(activeThreadActivity)
  const composerWorking = turnBusy || activityWorking || subagentsRunning || reconnecting === activityKey
  const { sendNewestNow, sentSteer } = useSendNewestNow({ queue, messages, turn: turnState, working: composerWorking || turnStoppable || stopping })
  const [compactingThread, setCompactingThread] = useState<string | null>(null)
  const handleCompactNow = useCallback(() => {
    const threadId = activeThreadId
    if (!threadId || turnBusy || subagentsWorking) return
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
  }, [activeThreadId, turnBusy, subagentsWorking])

  // What composer commands act on: this thread (none yet on a blank chat) and whether a turn is running.
  const slashCommandEnv = (hasAttachments: boolean): SlashCommandEnv => ({
    threadId: newChat || unmade ? null : activeThreadId,
    turnActive: turnBusy,
    hasAttachments,
    openUsage: () => window.dispatchEvent(new Event('mousse:open-usage')),
    stop: handleStop,
    steer: (text) => window.mousse.orchestrator.steer(text, activeThreadId ?? undefined),
    // On the computer the chat runs on, as a new chat there.
    newThread: (title) => startAnotherChat(title, remoteNode),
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
    sideChat: async (threadId, question) => {
      if (!canStartSideChat(useAppStore.getState(), threadId)) throw Object.assign(new Error('Nothing to fork yet.'), { code: 'no_forkable_run' })
      newSideChat(threadId, question)
    },
    sideChatsShown: !sidePanel,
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
  // Nothing can answer: no model is chosen, none is offered, and no provider is ready or still to be checked.
  const noAi = selectionRead && !activeThread?.runsOn && !selectedModel.model && providers.length === 0 &&
    (remoteNode ? remoteOptions.loaded : Boolean(providerSnapshots) && !providerSnapshots!.some((entry) =>
      entry.enabled.effective && (describeStatus(entry).tone === 'ready' || awaitsFirstCheck(entry.instanceId, providerSnapshots))))
  const noAiRef = useRef(noAi)
  noAiRef.current = noAi
  const connectAi = () => {
    if (remoteNode) return openProvidersOf(remoteNode)
    openConnectAi(providerSnapshots)
  }
  useEffect(() => {
    if (sidePanel || !workspaceReady || !selectionRead) return
    if (pane.getState().takeWarmSend(activeThreadId) && !noAiRef.current) void handleSendRef.current?.()
  }, [workspaceReady, selectionRead, activeThreadId, sidePanel, pane])
  // A side chat just started here (`newSideChat`): its box takes focus at once, and the question `/sidechat` was given
  // goes as its first message, the draft it opened with, once it can send.
  const start = useSideChatsStore((state) => (sideThreadId ? state.starts[sideThreadId] : undefined))
  useEffect(() => { if (start) setReplyFocusKey((count) => count + 1) }, [start])
  useEffect(() => {
    if (!start || !sideThreadId || (start.send && !(workspaceReady && selectionRead))) return
    endSideChatStart(sideThreadId)
    if (start.send) void handleSendRef.current?.()
  }, [workspaceReady, selectionRead, sideThreadId, start])
  /**
   * Sends the composer's message. `text` sends those words in place of the draft (voice chat's spoken turn): the same
   * path, but words refused never come back to the composer. Resolves true once the message, an answer to the open
   * questions or a composer command was taken; anything else was refused or stopped and said so. `onThread` names the
   * thread a new chat's send made, just before the chat moves to it.
   */
  // Send with a review target: the draft's words go to a read-only forked subagent on exactly the chosen model and
  // account (`window.mousse.subagents.fork`), and no turn of this thread starts. A refusal stays on the target with what
  // can be done; nothing else is tried. The words leave the box with the click, as any message's do, so what is typed
  // while the review starts is the next message; they come back only when no review started.
  const handleReviewSend = async () => {
    const threadId = activeThreadId
    const target = composerReviewTargetFor(threadId)
    if (!threadId || !target) return
    const refuse = (message: string) =>
      updateComposerReviewTarget(threadId, (current) => ({ ...current, refusal: { code: 'not_sent', message, remedy: null } }))
    if (attachedFiles.length || voiceMessages.length || references.length) {
      refuse('A review takes text only. Remove the attachments, or remove the review to send them here.')
      return
    }
    const draft = storedDraft(threadId)
    // The review chip names who reviews; it is not part of what they are asked.
    const prompt = buildComposerMessageContent(stripReviewChips(draft), [], [])
    setComposerReviewTarget(threadId, null)
    clearComposerDraft(threadId)
    // An answer that got lost (a timeout, a dropped connection) may be of a review that did start: asked once more with
    // the same request id, which finds that review and never starts a second one.
    const fork = (request: SubagentForkRequest) => window.mousse.subagents.fork(request).catch(() => window.mousse.subagents.fork(request))
    const outcome = await sendComposerReview({ threadId, prompt, target, fork })
    if (outcome.started || pane.getState().profileId !== profileId) return
    // Back ahead of what was typed since. A draft names one model: the refused one, over any tagged meanwhile.
    const typed = stripReviewChips(storedDraft(threadId))
    setComposerDraft(threadId, [draft, typed].filter(Boolean).join('\n\n'))
    setComposerReviewTarget(threadId, outcome.target)
  }
  const handleReviewSendRef = useRef(handleReviewSend)
  handleReviewSendRef.current = handleReviewSend

  const handleSend = async (skillMode?: SkillChatMode, options?: { steer?: boolean; skipQuestions?: boolean; spoken?: true; requestId?: string; text?: string; onAdmitted?: () => void; onUnsent?: () => void; onThread?: (threadId: string) => void }): Promise<boolean | undefined> => {
    // Where this computer may not write nothing goes, also what voice chat heard as it ended: the words stay a draft.
    if (!pane.getState().workspaceReady || cannotWrite) return
    const sendKey = workspacePendingKey(profileId, activeThreadId)
    if (preparingSendsRef.current.has(sendKey)) return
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
    // Spoken words join the running turn, and leave an open question to the screen (`mayAnswerCard`).
    const steers = Boolean(options?.steer || options?.spoken)
    const answersCard = questionsTakeMessage && !options?.skipQuestions && mayAnswerCard(options)
    const draft = spokenText ?? storedDraft(activeThreadId)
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
    // A quick action may already be preparing this new chat; a second send would create another thread.
    if (firstSendShown || isWorkspacePending(pane.getState())) return
    // Held from the click, without a render: a quick action or a second Send for this chat is refused until it ends.
    const releaseHold = startingBlank ? holdNewChat(profileId, activeThreadId) : undefined
    if (startingBlank && !releaseHold) return
    // The draft stays in the composer while files or references are prepared. Another click would read the same draft.
    let preparingSend = !startingBlank
    if (preparingSend) {
      preparingSendsRef.current = new Set(preparingSendsRef.current).add(sendKey)
      setPreparingSends(preparingSendsRef.current)
    }
    const finishPreparingSend = () => {
      if (!preparingSend) return
      preparingSend = false
      const next = new Set(preparingSendsRef.current)
      next.delete(sendKey)
      preparingSendsRef.current = next
      setPreparingSends(next)
    }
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
      return store.profileId === profileId && store.activeThreadId === targetThreadId && (targetThreadId !== null || store.openingThreadId === null)
    }
    // A message to a thread that exists goes to it even when another one is opened meanwhile. A new chat that was left
    // makes no thread, and its message stays in its composer.
    const abandoned = () => startingBlank ? !stillVisible() : pane.getState().profileId !== profileId
    /** Why the message stays in the composer: above it, or in a toast when another thread is shown by now. */
    const sayNotSent = (message: string, cause?: unknown) => {
      if (stillVisible()) setSendError(message, cause)
      else if (!abandoned()) sayNotSentFrom(activeThreadId, message)
    }
    let finishMaking: (() => void) | undefined
    let pendingRow: PendingThreadRow | undefined
    // The message as shown in the transcript from the click, and the threads it was shown in (the chat at the click,
    // then the thread made for it).
    let firstPrompt: ShownFirstPrompt | undefined
    let preparingQueueId: string | undefined
    let queueHandedOff = false
    const firstPromptIn = new Set<string | null>([activeThreadId])
    // What was typed while the row's frame was drawn (the composer is not locked yet): kept when the send clears it.
    let typedMeanwhile = ''
    // On a thread already made, what was typed after the click while the send was still being prepared (references,
    // files, a command, the model it runs on): the clear keeps it as the start of the next message. Spoken words were
    // never the draft, so whatever the draft holds (text an applet added during voice chat) stays as it is.
    const typedSince = () => {
      const now = storedDraft(activeThreadId)
      return spokenText !== undefined ? now : startingBlank ? '' : typedAfterSend(draft, now)
    }
    let keptTyped = ''
    const clearSent = (releaseUrls?: boolean) => {
      keptTyped = typedSince()
      clearComposer(releaseUrls, !startingBlank && !stillVisible())
      if (keptTyped) setComposerDraft(targetThreadId, keptTyped)
      if (replySent && activeThreadId) clearSentReply(activeThreadId, replySent)
      finishPreparingSend()
    }
    // A composer command ran: its own composer is emptied, not that of a thread opened meanwhile (`/new` opens one).
    const clearCommand = () => {
      const now = typedSince()
      if (pane.getState().activeThreadId === activeThreadId) setInput(now)
      else if (!startingBlank) setComposerDraft(activeThreadId, now)
      // A new chat can have become a thread meanwhile, with the command in its draft.
      else for (const id of [activeThreadId, pane.getState().activeThreadId]) if (storedDraft(id) === draft) clearComposerDraft(id)
    }
    // A message that did not go comes back to the composer: ahead of what the clear kept, as the draft was; never over
    // a message typed since.
    const unsentText = (current: string, sent: string) =>
      spokenText !== undefined ? current : !current || current === sent ? draft : keptTyped && current === keptTyped ? draft + keptTyped : current
    try {
    const preview = withSentFileNames(
      removeInlineSkillToken(buildComposerMessageContent(draft, [], voiceMessages), enabledSkills).trim(),
      attachedFiles.map(attachedFileName)
    )
    if (!startingBlank && activeThreadId && preview && !draft.trimStart().startsWith('/') && !answersCard) {
      const snapshot = pane.getState()
      const steering = Boolean(steers && !skillMode && turnTakesSteer(snapshot.turnStates[activeThreadId]))
      const queues = isThreadTurnActive(snapshot, activeThreadId) || compactionRunning || optimisticSubagentStarting ||
        Boolean(snapshot.pendingPromptSends[sendKey]) || queueItemsRef.current.some((item) => !item.heldAfterStop)
      const id = `optimistic:${crypto.randomUUID()}`
      const at = new Date().toISOString()
      const content = replying ? withReplyQuote(preview, replying) : preview
      if (queues && !steering) {
        preparingQueueId = id
        setOptimisticQueueItems((current) => [...current, {
          id, threadId: activeThreadId, content, mode: skillMode ?? chatMode, enqueuedAt: at,
          order: Number.MAX_SAFE_INTEGER, intent: 'normal', state: 'pending', source: 'gui', starter: 'local'
        }])
      } else {
        firstPrompt = { id, at, taken: false }
        snapshot.addMessage({ id, role: 'user', content, timestamp: at, steered: steering })
      }
    }
    // The thread this send starts is listed now, before anything below awaits: the sidebar paints its row in the next
    // frame, named from the prompt and Working, and the thread's own row takes its place when the service lists it.
    pendingRow = startingBlank
      ? pendingThreadRow({
        profileId,
        text: draft,
        attached: attachedFiles.length > 0 || voiceMessages.length > 0 || references.length > 0,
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
      const shown = preview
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
      const typedNow = storedDraft(activeThreadId)
      lockWorkspace()
      typedMeanwhile = typedAfterSend(draft, typedNow)
    } else if (startingBlank) lockWorkspace()
    const resolvedReferences = await resolveChatReferences(references)
    if (abandoned()) return
    // Before anything is set up or uploaded: whether that computer's Mousse takes these files at all. A long paste to
    // one that takes none goes in the message as text, as before; any other file is refused with what to do.
    let inlinePastes: typeof attachedFiles = []
    const routedNow = remoteNode ? routedFiles(attachedFiles) : []
    if (remoteNode && routedNow.length) {
      const takes = await remoteThreadFiles(remoteNode)
      if (abandoned()) return
      const outdated = `Update Mousse on ${computerName(remoteNode)} to send it files.`
      if (takes && !takes.files) {
        if (!routedNow.every((attached) => attached.pastedText)) {
          sayNotSent(outdated)
          return
        }
        inlinePastes = routedNow
      } else if (takes && !takes.videos && threadFilesHaveVideo(routedNow.map((attached) => ({ name: routedFileName(attached) })))) {
        sayNotSent(outdated)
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
    // Files other than images go as paths: of the copies kept with the thread, once a new chat's thread is made (below).
    const filePaths = await composerFilePaths(pathFiles, startingBlank || unmade || remoteNode ? null : activeThreadId)
    const routedPayloads = routedAttachments.length ? await routedFilePayloads(routedAttachments) : []
    const pastedTexts = await Promise.all(inlinePastes.map(async (attached) => ({ name: attachedFileName(attached), text: await attached.file.text() })))
    if (abandoned()) return
    let text = removeInlineSkillToken(
      buildComposerMessageContent(draft, pathFiles, voiceMessages, resolvedReferences, filePaths, pastedTexts),
      enabledSkills
    )
    // The service refuses a longer message with a raw error; say what to do instead.
    if (text.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) {
      sayNotSent(pastedTexts.length ? REMOTE_PASTE_TOO_LONG : MESSAGE_TOO_LONG)
      return
    }
    const images = fitted.images
    if (abandoned()) return
    const trimmed = text.trim()

    // Composer commands run here before they can become an ordinary agent prompt
    // (`lib/slashCommands.ts`). The usage dialog intentionally contains every configured provider.
    const attached = images.length > 0 || attachedFiles.length > 0 || voiceMessages.length > 0 || resolvedReferences.length > 0
    const command = await runSlashCommand(trimmed, slashCommandEnv(attached))
    // A command's earlier answer (`/goal` alone) is about what was true then.
    if (command && stillVisible()) setCommandInfo(null)
    // A reply's quote opens an ordinary message, as a Markdown quote the sent bubble shows as its pill.
    if (!command && replying) {
      text = withReplyQuote(text, replying)
      if (text.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) {
        sayNotSent(pastedTexts.length ? REMOTE_PASTE_TOO_LONG : MESSAGE_TOO_LONG)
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
      if (abandoned()) return
      const retry = sendIds.current.retry(signature)
      if (retry) retrySteer = { signature, ...retry }
    }
    const restoreUnsent = () => {
      flushComposerDraft()
      options?.onUnsent?.()
      const state = pane.getState()
      if (state.profileId !== profileId) return
      const key = composerMediaKey(targetThreadId)
      const current = state.composerDrafts[key] ?? ''
      state.setComposerDraft(targetThreadId, spokenText === undefined && current && current !== text && current !== keptTyped ? [draft, current].filter(Boolean).join('\n\n') : unsentText(current, text))
      changeMedia(key, (held) => ({ files: [...attachedFiles, ...held.files], voice: [...voiceMessages, ...held.voice] }))
      resolvedReferences.forEach((reference) => state.addComposerReference(targetThreadId, reference))
      restoreReply()
    }
    let steerQueued = false
    // A steer the turn could not take yet, painted in the reply since the click: the send below keeps that row.
    // `/goal <text>` on a new chat: the text is the first message, and the goal of the thread the send makes.
    let goalToAdopt: string | undefined
    if (command) {
      if (command.kind === 'done') {
        clearCommand()
        return true
      }
      if (command.kind === 'info') {
        clearCommand()
        if (stillVisible()) setCommandInfo(command.message)
        return true
      }
      if (command.kind === 'keep') return
      if (command.kind === 'refused') {
        sayNotSent(command.message, command.cause)
        return
      }
      // A /steer no turn took: next-turn guidance, sent as an ordinary message.
      text = command.text
      if (command.adoptGoal) goalToAdopt = command.text
    } else if (retrySteer || (options?.spoken && activeThreadId && !startingBlank && !trimmed.startsWith('/')) ||
      (options?.steer && !skillMode && !trimmed.startsWith('/') && (
        unmade || images.length > 0 || routedPayloads.length > 0 || (activeThreadId &&
          (turnState?.phase === 'queued' || (promptOnTheWay && !replyTakesSteer)))
      ))) {
      // While the run starts, send the Steer with the message. The same send also carries images. Spoken words always go
      // this way: their send has an id, so words that may have arrived are never sent twice.
      steerQueued = true
    } else if (options?.steer && !skillMode && images.length === 0 && !routedPayloads.length && trimmed && !trimmed.startsWith('/')) {
      // Steer (Ctrl/Cmd+Enter) during a run: the text goes into the running turn instead of the queue. The composer
      // clears at once, as a send does: what is typed while this steer is on its way is the next message, and a clear
      // when the steer answers would wipe it.
      clearSent(false)
      const steerThread = activeThreadId
      const seenBefore = new Set(pane.getState().messages.map((message) => message.id))
      const optimisticId = firstPrompt?.id ?? `optimistic:${crypto.randomUUID()}`
      const dropSteer = () => pane.getState().dropMessage(steerThread, optimisticId)
      if (steerThread) {
        pane.getState().addMessage({
          id: optimisticId, role: 'user', content: sentTrimmed,
          timestamp: firstPrompt?.at ?? new Date().toISOString(), steered: true
        }, steerThread)
      }
      if (preparingQueueId) setOptimisticQueueItems((current) => current.filter((item) => item.id !== preparingQueueId))
      let steered: OrchestratorSteerResult
      try {
        steered = await window.mousse.orchestrator.steer(sentTrimmed, steerThread ?? undefined)
      } catch {
        // No answer: the steer may have reached the reply. It is not sent again (it would run twice); the thread is
        // read again, and the text comes back to the composer only if it did not arrive.
        steered = 'uncertain'
      }
      if (steered && typeof steered === 'object' && steered.refused) {
        dropSteer()
        restoreUnsent()
        sayNotSent(steered.message || STEER_NOT_ARRIVED)
        return
      }
      if (steered === 'uncertain') {
        if (stillVisible()) setSendError(STEER_UNCONFIRMED)
        if (steerThread) {
          void settleUncertainSend({
            // Read again in view only: a thread the person left is never brought back to the screen.
            refresh: () => stillVisible() ? window.mousse.threads.select(steerThread) : Promise.resolve(),
            again: async (attempt) => {
              await nextChanceOn(parseQualifiedId(steerThread)?.node, attempt)
              return pane.getState().profileId === profileId
            },
            arrived: async () =>
              (stillVisible() ? pane.getState().messages : await window.mousse.orchestrator.getMessages(steerThread)).some((message) => message.role === 'user' && !message.id.startsWith('optimistic:') && !seenBefore.has(message.id) && message.content.trim() === sentTrimmed) ||
              (await window.mousse.queue.list(steerThread)).some((item) => item.content.trim() === sentTrimmed),
            dropOptimistic: dropSteer
          }).then((outcome) => {
            if (outcome === 'missing') {
              restoreUnsent()
              sayNotSent(STEER_NOT_ARRIVED)
            } else if (outcome === 'arrived') {
              if (stillVisible()) setSendError(null)
              releaseComposerUrls()
            }
          })
        }
        if (firstPrompt) firstPrompt.taken = true
        // It may have arrived; it is not sent again.
        return true
      }
      if (steered === 'queued') {
        dropSteer()
        // Not steered: the running turn could not take it, so it waits at the end of the queue. Said, not hidden.
        if (stillVisible()) setSendError(STEER_QUEUED)
        releaseComposerUrls()
        return true
      }
      if (steered) {
        // The reply has it, though its row is saved only once it is read.
        if (steerThread) pane.getState().markMessageTaken(steerThread, optimisticId)
        if (firstPrompt) firstPrompt.taken = true
        releaseComposerUrls()
        return true
      }
      // The turn cannot take it yet (it is still being set up, or it was stopped): it is queued and sent now, so it
      // goes into the turn as soon as it runs, or first.
      dropSteer()
      steerQueued = true
    }

    if (!text && images.length === 0 && !routedPayloads.length) return

    // Questions open above the composer: the message, with its images and files, answers the question the card
    // shows, and the card moves on to the next unanswered one. Answering the last one submits all the answers, once,
    // each question with its own images. The card's "Skip questions and send" sends it as usual instead.
    const asked = answersCard && !retrySteer ? pendingQuestions : null
    const card = questionCardRef.current
    // The card on screen is another thread's by now: the answer waits in its own thread's composer.
    if (asked && !stillVisible()) {
      sayNotSent('Open the thread to answer its questions.')
      return
    }
    // An answer to another computer's question carries text and images only: its files would be lost.
    if (asked && card && routedPayloads.length) {
      sayNotSent(REMOTE_ANSWER_FILES)
      return
    }
    if (asked && card && (text || images.length > 0)) {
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
        sayNotSent(describeAnswerOutcome(outcome) ?? 'Couldn’t send your answer. Try again.')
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
        sayNotSent(refusal)
        return
      }
      // The questions closed before the answer arrived: the message goes to the thread as usual.
      if (abandoned()) return
    }

    // What the first turn of a new chat is bound to (`expect`): the daemon runs nothing on other settings.
    let bound: SendExpectation | undefined
    let autoModelRevision: number | undefined
    if (newChat && !retrySteer) {
      // What the composer shows at this click, read before anything below awaits.
      const wanted = selectedInstanceId && selectedModel.model
        ? { instanceId: selectedInstanceId, llmProvider: selectedLlmProvider, model: selectedModel.model, ...(selectedModel.effort ? { effort: selectedModel.effort } : {}) }
        : undefined
      const shownMode = shownPermissionMode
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
      // A new thread is made with the shown model and permission mode, so nothing is left to set.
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
        store.setComposerDraft(thread.id, spokenText === undefined ? draft : '')
        store.clearComposerDraft(activeThreadId)
        references.forEach((reference) => store.addComposerReference(thread.id, reference))
        store.clearComposerReferences(activeThreadId)
        store.setComposerWorkspaceDraft(activeThreadId)
        setComposerMedia(media, thread.id, { files: attachedFiles, voice: voiceMessages })
        setComposerMedia(media, composerMediaKey(activeThreadId))
        activeMediaKeyRef.current = thread.id
        targetThreadId = thread.id
        if (activeThreadId === null) madeFromBlank.current = thread.id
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
        shown: { ...(wanted ? { model: wanted } : {}), permissionMode: shownMode },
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
      // A thread made before this send (an empty one, or one made early on another computer) is given the shown model it
      // lacks, only on the revision this send last read; the message itself chooses the mode. Any refusal sends nothing,
      // drops the picks, and leaves the composer showing what the thread really has.
      if (wanted && !sameModel(base.modelOverride, wanted)) {
        const result = await window.mousse.threads.applyModel(id, wanted, revision)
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
      if (filePaths.size && !remoteNode) {
        text = withFilePaths(text, filePaths, await composerFilePaths(pathFiles, id))
        if (!stillVisible()) return
      }
    } else if (!retrySteer && autoModel && activeThreadId && !unmade) {
      // A thread without a model of its own would run on the unusable default: give it the shown one.
      const updated = await window.mousse.threads.setModel(activeThreadId, autoModel)
      if (abandoned()) return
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
      const shownModel = autoModel ?? (selectedInstanceId && selectedModel.model
        ? { instanceId: selectedInstanceId, llmProvider: selectedLlmProvider, model: selectedModel.model, ...(selectedModel.effort ? { effort: selectedModel.effort } : {}) }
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
    if (typedMeanwhile) setInput(typedMeanwhile)
    // A new side chat is made with this message, whose words left the box and show already; so did those of the message
    // before it, when that one is still on its way.
    if (sidePanel && activeThreadId && bound && (unmade || pane.getState().pendingPromptSends[sendKey])) {
      try {
        const ready = await readySideChat(pane, activeThreadId, bound, text)
        finishMaking = ready.finish
        if (!ready.first) bound = undefined
        if (unmade && filePaths.size && !remoteNode) text = withFilePaths(text, filePaths, await composerFilePaths(pathFiles, activeThreadId))
      } catch (error) {
        restoreUnsent()
        sayNotSent(nothingToForkLine(error) ?? sendErrorLine(error), error)
        return
      }
      if (abandoned()) return
    }
    // `/goal` on a new chat: the goal is set before its text is sent, so the first turn runs under it and its end decides.
    const goalThread = goalToAdopt ? targetThreadId : null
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
    queueHandedOff = true
    finishMaking?.()
    const sent = await sendMessage(text, skillMode ?? chatMode, images, targetThreadId, restoreUnsent, undefined, bound,
      steerQueued, firstPrompt, {
        runId: hasAdmittedTurn ? turnRunId ?? undefined : undefined,
        retry: retrySteer
      }, undefined, { ...options, preparingQueueId, madeChat: Boolean(finishMaking), ...(routed ? { routed } : {}) })
    // Refused: nothing runs, so the goal set for it goes too. (An unconfirmed send may have arrived; it keeps the goal.)
    if (goalThread && sent === false) void window.mousse.platformRequest.request('threads.goal', { threadId: goalThread, action: 'clear' }).catch(() => undefined)
    if (sent === false) {
      restoreUnsent()
      return
    } else if (sent !== 'uncertain') {
      // An unconfirmed send keeps its files: they come back with the text if it did not arrive.
      releaseComposerUrls()
    }
    return true
    } catch (error) {
      // Creation and image decoding happen before clearing the draft.
      sayNotSent(sendErrorLine(error), error)
    } finally {
      finishPreparingSend()
      finishMaking?.()
      if (preparingQueueId && !queueHandedOff) {
        setOptimisticQueueItems((current) => current.filter((item) => item.id !== preparingQueueId))
      }
      releaseWorkspacePending()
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
  const handleModelSelect = async (_providerId: string, modelId: string, instanceId?: string) => {
    // A read of the shown model that began before this pick must not put the previous model back.
    selectionRequestRef.current += 1
    if (!instanceId) return
    const provider = providers.find((entry) => entry.instanceId === instanceId)
    if (!provider) return
    const instance = { instanceId, llmProvider: provider.llmProvider }
    setSelectedLlmProvider(instance.llmProvider)
    setSelectedInstanceId(instance.instanceId)
    const pick = pickedSelection(modelId, provider.models)
    setSelectedModel(pick)
    // The next new chat on the computer this one runs on starts on it, while that computer offers it.
    pane.getState().rememberNewThreadPick(remoteNode, { model: { ...instance, ...pick } })

    // A chat whose thread is still to be made keeps the pick until a send stamps it on the new thread, which
    // also makes it what the project's next new thread starts with.
    if (createsThread || !activeThreadId || remoteDraft) {
      setComposerWorkspaceDraft(activeThreadId, { ...workspace, model: { ...instance, ...pick } })
      // Without a project it is the last-used default for new threads at once, as a send would make it. A chat for
      // another computer takes its model there; this computer's default stays as it is.
      if (!remoteDraft && !workspace.projectId) {
        // The new default wins over the automatic model at once, not after settings reply.
        setProfileDefault({ ...instance, ...pick })
        void window.mousse.settings.set({
          provider: { ...instance, model: pick.model, effort: pick.effort }
        })
      }
      return
    }

    const model = { ...instance, ...pick }
    if (unmade) return pickForSideChat(activeThreadId, { model })
    await saveThreadModel(activeThreadId, model, (error) => {
      // The model lacks the thread's mode: the way there is a fork, in the nearest mode it has.
      const mode = errorCodeOf(error) === 'permission_mode_unenforceable' ? modeOnModel(shownPermissionMode, provider) : shownPermissionMode
      if (mode === shownPermissionMode) return setSendError(sendErrorLine(error), error)
      showToast({
        key: `model-without-mode:${activeThreadId}`,
        tone: 'error',
        // Its first sentence: the button says the rest.
        message: sendErrorLine(error).split(/(?<=\.) /)[0]!,
        action: { label: `Fork in ${describePermissionMode(mode)}`, run: () => forkThread({ permissionMode: mode, model }) }
      })
    })
  }

  // The project menu lists every computer's projects, whichever one the chat runs on; a project on several is one row.
  const toolbarGroups = useMemo(() => groupProjects(projects), [projects])
  const selectedGroup = toolbarGroups.groups.find((group) => group.id === toolbarGroups.groupOf.get(workspace.projectId ?? ''))
  // The folders on the computer it runs on. The current one stays visible if it becomes unavailable, so the draft can
  // switch to an available sibling.
  const checkoutChoices = selectedGroup?.members.filter((checkout) => checkout.node === workspace.node &&
    (checkout.id === workspace.projectId || !cannotStartIn(checkout, runOnDevices)))

  const placeOfProject = (group: ProjectGroup) => newThreadPlace(group, pane.getState().threads, workspace)
  /** Picks the new chat's project: it stays on its computer when that one has the project, else moves to one that does. */
  const pickToolbarProject = (group: ProjectGroup | undefined) => {
    const place = group && placeOfProject(group)
    if (group && !place) return
    const next = group && place ? workspaceInProject(workspace, group, place, projects)
      : workspaceWithoutProject(workspace, placeWithoutProject(workspace, (node) => canMoveTo(runOnDevices, notSharing, node)), projects)
    if (next.node !== workspace.node) setSendError(null)
    pickDraftProject(next)
  }

  /** Remembers where a new chat was picked to run (its computer and project), so the next new thread opens there. */
  const rememberPlace = (next: Pick<ComposerWorkspace, 'node' | 'projectId'>) => {
    const state = pane.getState()
    state.setLastNewThreadProjectId(next.projectId ?? null)
    state.setLastNewThreadNode(next.node ?? null)
  }

  /** Sets the new chat's draft; the project picked is remembered for the next new thread. */
  const pickDraftProject = (next: ComposerWorkspace) => {
    setComposerWorkspaceDraft(activeThreadId, next)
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
    if (node === workspace.node) {
      // Picked by hand now: the chat stays here for the next project too.
      if (workspace.wantedNode === undefined) return
      setComposerWorkspaceDraft(activeThreadId, workspaceStaying(workspace))
      return
    }
    setSendError(null)
    const next = workspaceOnDevice(workspace, projects, node)
    if (!node || !next.projectId) {
      setComposerWorkspaceDraft(activeThreadId, next)
      rememberPlace(next)
      return
    }
    const destination = groupProjects(projects.filter((project) => project.node === node))
    const groupId = destination.groupOf.get(next.projectId)
    const group = destination.groups.find((entry) => entry.id === groupId)
    const checkout = group && newThreadCheckout(group, pane.getState().threads)
    const placed = checkout ? { ...next, projectId: checkout.id } : next
    setComposerWorkspaceDraft(activeThreadId, placed)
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
  // The computer the chat left because it does not have the project, while the project can be added there.
  const wantedTarget = places && workspace.wantedNode !== undefined
    ? addTargets(runOnDevices, places, notSharing, addHere).find((target) => target.node === workspace.wantedNode && !target.reason && !target.projects)
    : undefined
  // Offered only when it can be added there: a checkout of it that computer lists, or a repository to clone.
  const wantedSource = useProjectSource(wantedTarget ? draftProject?.id : undefined)
  const wantedPlan = wantedTarget && draftProject && wantedSource
    ? addPlan({
        there: projects.filter((project) => (project.node ?? HERE) === wantedTarget.node),
        node: wantedTarget.node,
        from: draftProject,
        source: { repository: wantedSource.repository ?? projects.find((project) => project.id === draftProject.id)?.repositories?.[0] }
      })
    : undefined
  // A repository that could not be read is still offered: the dialog says why, and reads it again.
  const canAddToWanted = Boolean(wantedSource?.failed || wantedPlan?.existing || wantedPlan?.clone)
  const unread = useMemo(() => unreadComputers(runOnDevices, computerLists), [runOnDevices, computerLists])
  const draftHere = draftLocalProject(workspace, projects)
  const privateBlocked = workspace.node && workspace.projectId && !draftHere
    ? `${draftProject?.name ?? 'This project'} is not on this computer, and a private thread runs only here`
    : undefined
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
    // What was chosen for the chat stays; a checkout picked by hand wins over the project's default.
    const choices = chatChoicesOf(draft)
    const worktreeEnabled = draft.worktreePicked ? draft.worktreeEnabled : project.threadDefaults?.worktreeEnabled ?? draft.worktreeEnabled
    if (node === HERE) {
      setComposerWorkspaceDraft(request.threadId, { ...choices, projectId: project.id, worktreeEnabled, ...(draft.localOnly ? { localOnly: true } : {}) })
      return
    }
    // The project here it was added from is remembered, so going back to this computer restores it.
    const local = isQualifiedId(request.projectId) ? {} : { localProjectId: request.projectId }
    setComposerWorkspaceDraft(request.threadId, { ...choices, ...workspaceOnOtherComputer(draft, node as NodeId, project.id), worktreeEnabled, ...local })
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
      setComposerWorkspaceDraft(activeThreadId, { projectId: id, worktreeEnabled: workspace.worktreeEnabled, node, ...(workspace.localProjectId ? { localProjectId: workspace.localProjectId } : {}) })
      rememberPlace({ projectId: id, node })
      return undefined
    } catch (error) {
      return remoteErrorMessage(error, pickedDeviceName)
    }
  }

  /** Forks the thread after its latest finished turn, in another mode or on another model, and opens the fork. */
  const forkThread = (options: ThreadForkOptions) => {
    if (!activeThreadId) return
    void window.mousse.threads.fork(activeThreadId, options).catch((error: unknown) => {
      showToast({ tone: failureTone(error), message: nothingToForkLine(error, turnActive) ?? readableError(error, "This thread couldn't be forked. Try again.") })
    })
  }
  // Its fork is of the thread it was shown for.
  useEffect(() => () => dismissToastByKey(`model-without-mode:${activeThreadId}`), [activeThreadId])
  const handlePermissionSelect = (mode: PermissionMode) => {
    if (modeSettled) return forkThread({ permissionMode: mode })
    // It waits with the draft until the first message is sent; the next new chat on the same computer starts in it.
    pane.getState().rememberNewThreadPick(remoteNode, { permissionMode: mode })
    setComposerWorkspaceDraft(activeThreadId, { ...workspace, permissionMode: mode })
  }

  // A thread of another computer runs in that computer's default mode unless it has its own, and never above what
  // that computer lets this device have: show that, not this computer's default.
  const remoteComputer = useComputer(remoteNode)
  const remoteProjectMode = remoteProjectDefaults?.permissionMode ?? undefined
  // A new chat there with no mode picked and none set for its project starts in the mode last picked for that computer.
  const rememberedRemoteMode = remoteNode && createsThread && !remoteProjectMode ? lastPickedMode : undefined
  // Until that computer's default is read the chip shows no mode, as for this computer's unread default (`modeUnread`),
  // and a first message waits for it.
  const remoteModeUnread = Boolean(remoteNode && !remoteOptions.loaded)
  const remoteMode = remoteNode
    ? remotePermissionMode(
        pickedMode ?? (createsThread ? (remoteModeUnread ? undefined : remoteProjectMode ?? rememberedRemoteMode) : activeThread?.permissionMode),
        remoteOptions.loaded ? remoteOptions.permission : undefined
      )
    : undefined
  // Before the first message, the mode is one the chosen model has: what is shown is what the thread gets.
  const modelListing = providers.find((entry) => listingServes(entry, { instanceId: selectedInstanceId, llmProvider: selectedLlmProvider }))
  const wantedMode = remoteMode ?? permissionMode
  const shownPermissionMode = modeSettled ? wantedMode : modeOnModel(wantedMode, modelListing)
  // While a first message starts, the chip shows the mode it was sent with, not the blank draft's.
  const chipPermissionMode = firstSendMode ?? shownPermissionMode
  // The mode shown would be this profile's default (the thread has no mode of its own; a new chat has none picked or
  // remembered) and that default is not read yet: the chip shows no mode rather than one the thread may not run in, and
  // a first message, which runs only in the mode shown, waits for it.
  const modeUnread = !remoteMode && !defaultModeKnown && !pickedMode && (createsThread ? !remembered?.permissionMode && !lastPickedMode : !activeThread?.permissionMode && !(ownEmptyThread && lastPickedMode))
  const sendingFirst = sendIsFirst(activeThread, turnState?.phase, activeThreadActivity)
  const firstSendWaits = (remoteModeUnread || modeUnread) && (newChat || sendingFirst)
  const permissionPickDisabled = firstSendShown || workspacePending || (composerWorking && sendingFirst)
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

  // A message sent while an approval waits waits for its answer, and never answers it; the composer says so.
  const approvalWaiting = permissionRequests.waiting || Boolean(pendingQuestions?.approval)
  approvalWaitingNow.current = approvalWaiting
  const composerHasContent = input.trim().length > 0 || attachedFiles.length > 0

  const retryConnection = () => {
    const retryProfile = profileId
    const retryThread = activeThreadId
    // The busy state and the notice belong to the shown thread: an answer for another one changes neither.
    const shown = () => pane.getState().profileId === retryProfile && pane.getState().activeThreadId === retryThread
    setConnectionFailed(false)
    setReconnecting(activityKey)
    void window.mousse.orchestrator
      .retryConnection(retryThread ?? undefined)
      .catch(() => { if (shown()) setConnectionFailed(true) })
      .finally(() => setReconnecting((current) => current === activityKey ? null : current))
  }

  // A thread whose transcript is still loading is not empty: it shows the plain chat (no headline, logo or glow) until it lands.
  // A subagent thread is never the new-chat empty screen either.
  const newChatAnimations = usePane((s) => s.newChatAnimations)
  // A native subagent's page over this chat (`NativeSubagentPage`), where the side panel could not show it.
  const nativeCovering = useNativeSubagentViewStore((state) => !sidePanel && Boolean(nativeSubagentOverChat(state.open, activeThreadId)))
  // The thread in view's sends that wait for the window to reconnect: one notice, whose Cancel takes them all back.
  const shownReconnectingSends = reconnectingSends.filter((entry) => entry.threadId === (activeThreadId ?? null))
  // A started thread of another computer with nothing to show (its computer offline) is that thread, not a new chat.
  // Neither is one with a message waiting in its queue (held by a Stop before the first reply, or sent by an agent): the
  // queue shows in the transcript. A started thread may have one until its queue is read; a new chat never does.
  const messageWaits = queue.items.length > 0 || queue.opening !== null || (!newChat && !queue.read)
  const emptyThread = !sidePanel && !isSubagent && !isOtherComputersThread(activeThreadId, activeThread) && shownMessages.length === 0 && !messageWaits && !transcriptPending && !openFailed && !turnBusy && !showQuestions && !sendError && !connectionFailed
  // A new thread's settings (project above the composer, where it runs and Private / Archive after below) leave once the first send starts.
  const newThreadSettings = newChat && !turnBusy && !firstSendShown
  // The first message shows in the transcript while its thread is made: the locked composer that still holds it (to
  // show it again if the send does not go ahead) looks empty meanwhile, so the message is not shown twice.
  const composerHeld = firstSendShown && workspacePending
  const composerSendBlocked = preparingSends.has(workspacePendingKey(profileId, activeThreadId))
    ? 'Preparing message…'
    : preparation.blocked ?? (firstSendWaits ? MODE_UNREAD_SEND_TITLE : null)
  // A file the message can't take is refused as it is attached, with a line naming it above the composer.
  const attachRules = useMemo(() => ({ remote: Boolean(remoteNode), onRefused: setSendError }), [remoteNode])
  const newThreadKey = `${profileId}:${activeThreadId ?? '__blank__'}`
  const addToMachine = () => { if (draftProject) setAddingToMachine({ projectId: draftProject.id, threadId: activeThreadId }) }
  const composerDevice: ComposerDeviceProps = {
    localName,
    devices: runOnDevices,
    notSharing,
    onRefresh: refreshRunOnDevices,
    onSelect: (node) => void selectRunOnDevice(node),
    onOpenRemoteProject: openProjectOnRunOnDevice,
    unread,
    onRetryProjects: (node) => void retryComputerProjects(node),
    ...(places ? { places } : {}),
    ...(canAddToMachine ? { onAddToMachine: addToMachine } : {}),
    ...(wantedTarget && draftProject && canAddToWanted ? { addToWanted: { name: wantedTarget.name, project: draftProject.name, onAdd: addToMachine } } : {})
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
  const voiceThreadId = !newChat && activeThreadId && !watchOnly ? activeThreadId : null
  // None where nothing can be sent: one going on ends with the composer that has its controls.
  const voiceKey = cannotWrite ? null : voiceFollows ? followed.key : voiceThreadId ? `thread:${voiceThreadId}` : newChat ? `new:${chatVisit}` : null
  const closedRef = useRef(false)
  useEffect(() => {
    closedRef.current = false
    return () => { closedRef.current = true }
  }, [])
  const voiceChatSource = useMemo(() => {
    if (!voiceKey) return undefined
    const voicePane = { getState: pane.getState, subscribe: pane.subscribe, closed: () => closedRef.current }
    const keepIn = (threadId: string | null, text: string, instead?: string) => {
      flushComposerDraft()
      keepUnsentWords(threadId, text, instead)
    }
    // The target's send options (`spoken`, which asks for a reply that reads well aloud) go into Send with the words.
    // It resolves once the thread has the message (saved or queued), not when the turn it starts ends: voice chat then
    // sends what is said next at once (voiceTarget.ts). Words that are not sent wait in the composer, once.
    const send = (text: string, options?: VoiceSendOptions, onThread?: (threadId: string) => void) => new Promise<void>((resolve, reject) => {
      let admitted = false
      let threadId = pane.getState().activeThreadId
      let kept = false
      const keep = () => {
        if (kept) return
        kept = true
        keepIn(threadId, text)
      }
      const admit = () => {
        admitted = true
        resolve()
      }
      const sent = handleSendRef.current?.(undefined, {
        ...(options?.spoken ? { spoken: true as const } : {}), ...(options?.requestId ? { requestId: options.requestId } : {}),
        text, onAdmitted: admit, onUnsent: keep,
        onThread: (made) => {
          threadId = made
          onThread?.(made)
        }
      })
      void Promise.resolve(sent).then((taken) => {
        if (taken) admit()
        else if (!admitted) {
          keep()
          reject(new Error('The spoken message was not sent.'))
        }
      }, (error: unknown) => {
        if (admitted) return
        keep()
        reject(error)
      })
    })
    const threadId = voiceThreadId
    if (threadId && voiceKey === `thread:${threadId}`) {
      return { key: voiceKey, keep: (text: string, instead?: string) => keepIn(threadId, text, instead), target: async () => (await import('../voice/threadVoiceTarget')).createThreadVoiceTarget(voicePane, threadId, send) }
    }
    let follow: { key: string; startedOn: string | null; threadId: string | null } | undefined
    return {
      key: voiceKey,
      keep: (text: string, instead?: string) => keepIn(follow?.threadId ?? follow?.startedOn ?? null, text, instead),
      target: async () => {
        const { createNewChatVoiceTarget } = await import('../voice/threadVoiceTarget')
        // Started again on the thread a new chat's voice chat made: it follows that thread, under the same key.
        // A chat already on an empty thread is followed there from the start: the first message uses that thread, and
        // `onThread` names one only when the send makes another.
        const held = voiceFollowRef.current
        const active = pane.getState().activeThreadId
        const now = held?.key === voiceKey && active === (held.threadId ?? held.startedOn) ? held : { key: voiceKey, startedOn: active, threadId: active }
        voiceFollowRef.current = follow = now
        return createNewChatVoiceTarget(voicePane, () => now.threadId, (text, options) =>
          send(text, options, (made) => { now.threadId = made }))
      }
    }
  }, [voiceKey, voiceThreadId, pane, flushComposerDraft])
  const voiceChat = useVoiceChat(voiceChatSource)

  return (
    <div ref={chatRef} data-mousse="chat" className={`chat${emptyThread ? ' chat--empty' : ''}`} data-new-chat-motion={emptyThread && !newChatAnimations ? 'off' : undefined} style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {/* While a native subagent's page covers the chat, what it covers is out of reach: its selection offers no
          actions over the page, and focus cannot land in it. */}
      <div style={{ display: 'contents' }} inert={nativeCovering || undefined}>
      {!sidePanel && <>
        <ChatWallpaper />
        {emptyThread && newChatAnimations && <AmbientGlow since={continuesWarmEmpty ? warmEmpty.since : undefined} />}
        <SubagentParentBar />
        <ThreadComputerBar />
        <ThreadOpeningView key={activeThreadId ?? 'no-thread'} working={chatStatus === 'streaming' || chatStatus === 'submitted'} />
        <ThreadStartedByBar />
        <ThreadModeBar />
        <EarlierMessagesBar />
      </>}
      <SecretRequestActionsContext.Provider value={secretActions}>
      <SecretCardsElsewhereContext.Provider value={secretCardsThere}>
      <SecretSharesContext.Provider value={secretShares}>
      <MousseAgentChatShell
        key={view.key}
        threadId={activeThreadId}
        busy={turnBusy}
        messages={shownMessages}
        status={chatStatus}
        toolRenderers={THREAD_TOOL_RENDERERS}
        onSend={() => void handleSend()}
        onStop={() => void handleStop()}
        quickActionApproval={quickActionApproval}
        permissionRequests={permissionRequests.controls}
        turnActions={turnActions}
        queue={queue}
        senders={turnSenders}
        beforeTurns={beforeTurns}
        startingSince={optimisticSubagentStarting ? ownSubagent?.subagent.createdAt : undefined}
        composer={(
      <div
        ref={inputAreaRef}
        className={`chat-input-area${showQuestions ? ' has-questions' : ''}`}
      >
        {emptyThread && <EmptyThreadHeading headline={emptyHeadline} animate={newChatAnimations} continued={continuesWarmEmpty} />}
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
        <ReconnectingSendNotice waiting={shownReconnectingSends.length > 0} onCancel={() => shownReconnectingSends.forEach((entry) => entry.cancel())} />
        <ApprovalNotice
          request={approvalRequest}
          from={approvalRequest?.runId ? turnSenders?.[approvalRequest.runId]?.device : undefined}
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
                onOpenTab={(tabId) => {
                  const threadId = questionAnswerThreadId(questionsSnapshot, activeThreadId)
                  if (threadId) void showBrowserTab(threadId, tabId)
                }}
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
                  // The card goes once the service has dismissed the questions: one still pending there and hidden here
                  // would keep every message waiting behind it.
                  const requestId = questionsSnapshot.requestId
                  void Promise.resolve()
                    .then(() => window.mousse.orchestrator.dismissQuestions(requestId, questionAnswerThreadId(questionsSnapshot, activeThreadId)))
                    .then(
                      () => setPendingQuestions((current) => (current?.requestId === requestId ? null : current)),
                      (error: unknown) => setSendError(readableError(error, "Couldn't dismiss the questions. Try again."))
                    )
                }}
                {...(composerHasContent ? { onSkipAndSend: () => {
                  // Skipping is the card's own answer: the questions are dismissed, then the message goes as usual. A
                  // message alone never answers them.
                  // A dismissal that does not reach the service keeps the card and the message: the message would only
                  // wait behind questions the card no longer shows.
                  void Promise.resolve()
                    .then(() => window.mousse.orchestrator.dismissQuestions(questionsSnapshot.requestId, questionAnswerThreadId(questionsSnapshot, activeThreadId)))
                    .then(() => {
                      setPendingQuestions((current) => (current?.requestId === questionsSnapshot.requestId ? null : current))
                      return handleSend(undefined, { skipQuestions: true })
                    }, (error: unknown) => setSendError(readableError(error, "Couldn't skip the questions. Try again.")))
                } } : {})}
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
            initialNode={workspace.wantedNode}
            notSharing={notSharing}
            onAdded={addedToMachine}
            onClose={() => setAddingToMachine(null)}
          />
        )}
        {newThreadSettings && (
          <ComposerProjectPicker
            key={`${newThreadKey}:project`}
            projects={projects}
            workspace={workspace}
            disabled={workspaceLocked}
            device={composerDevice}
            placeOf={placeOfProject}
            onPick={pickToolbarProject}
            onOpenProject={openProjectForDraft}
            onError={setSendError}
          />
        )}
            {cannotWrite && remoteNode ? <CannotWrite node={remoteNode} why={cannotWrite} /> : (
            <ChatComposer
              disabled={workspacePending || !workspaceReady || isWatchOnlyThread(activeThread)}
              input={composerHeld ? '' : input}
              onInputChange={takeComposerDraft}
              draftKey={activeThreadId ?? '__blank__'}
              {...(threadKeyHint ? { keyHint: threadKeyHint } : {})}
              draftFlushRef={composerDraftFlushRef}
              attachedFiles={composerHeld ? NO_ATTACHED_FILES : attachedFiles}
              onAttachedFilesChange={setAttachedFiles}
              attachmentStatus={preparation.statuses}
              sendBlocked={composerHeld ? null : composerSendBlocked}
              noAi={noAi && !composerHeld}
              attachRules={attachRules}
              messageLimit={MMS_PROTOCOL_MAX_TEXT_LENGTH}
              voiceMessages={composerHeld ? NO_VOICE_MESSAGES : voiceMessages}
              onVoiceMessagesChange={setVoiceMessages}
              references={composerHeld ? EMPTY_REFERENCES : references}
              onAddReference={addResolvedReference}
              onRemoveReference={(id) => removeComposerReference(activeThreadId, id)}
              onReferenceError={setSendError}
              pastedThreadRefusal={pastedThreadRefusal}
              threadTagRefusal={threadTagRefusal}
              mentionBots={mentionBots}
              enabledSkills={enabledSkills}
              skillsUnavailable={skillsUnavailable}
              // No page here sets up another computer's skills.
              onOpenSkillsSettings={remoteNode ? null : undefined}
              // A subagent on another computer shows the model it runs on there, once that computer said it, and never one of its own.
              run={activeThread?.runsOn && !activeThread.modelOverride ? undefined : {
                modelReadOnly: Boolean(activeThread?.runsOn),
                providers,
                selectedProviderId,
                selectedInstanceId,
                selectedModel,
                modelMenuOpen,
                onModelMenuOpenChange: setModelMenuOpen,
                onModelSelect: (providerId, modelId, instanceId) => void handleModelSelect(providerId, modelId, instanceId),
                // The models of a chat that runs on another computer are set up there, as is where it compacts.
                onOpenSettings: () => (remoteNode ? openProvidersOf(remoteNode) : openSettingsSection('providers')),
                ...(noAi ? { onConnectAi: connectAi } : {}),
                contextUsage,
                contextOpen,
                onContextOpenChange: setContextOpen,
                ...(!newChat && activeThreadId && !subagentsWorking ? { onCompactNow: handleCompactNow } : {}),
                workInProgress: turnBusy || turnStoppable || subagentsWorking,
                compacting: compactionRunning || (activeThreadId !== null && compactingThread === activeThreadId),
                ...(activeThread?.botOwned ? { contextHidden: true } : {})
              }}
              loading={composerWorking}
              stoppable={composerWorking || turnStoppable || stopping}
              stopping={stopping}
              placeholder={!workspaceReady ? ''
                : questionsTakeMessage ? QUESTION_COMPOSER_PLACEHOLDER
                  : approvalWaiting ? APPROVAL_COMPOSER_PLACEHOLDER : undefined}
              sendLabel={questionsTakeMessage
                ? questionComposerSendLabel(questionAnswerSubmits)
                : approvalWaiting ? SEND_AFTER_ANSWER_LABEL : undefined}
              onSend={(skillMode, options) => {
                if (options?.steer) sentSteer()
                void handleSend(skillMode, options)
              }}
              onSendNewestNow={() => {
                // A waiting approval or question is answered first: a steer would only wait for it.
                if (approvalWaiting || questionsTakeMessage) return false
                return sendNewestNow()
              }}
              onStop={() => void handleStop()}
              lastPrompt={lastPrompt}
              {...(voiceChatSource ? { voiceSession: voiceChat } : {})}
              banner={<>
                <RemoteSubagentNotice runsOn={activeThread?.runsOn} />
                <NativeHelperNotice thread={activeThread} />
                {!newChat && activeThreadId && <ComposerTakeaways threadId={activeThreadId} subagents={threadSubagents} />}
              </>}
              searchMentions={searchMentions}
              mentionScope={mentionScope}
              permission={(modeUnread || remoteModeUnread) && !firstSendMode ? undefined : { mode: chipPermissionMode, settled: modeSettled, disabled: permissionPickDisabled, onSelect: handlePermissionSelect }}
              sendModeThreadId={activeThreadId ?? undefined}
              replyFocusKey={replyFocusKey}
              reply={composerReply && activeThreadId && !composerHeld ? {
                text: composerReply.text,
                onCancel: () => setComposerReply(activeThreadId, null),
                onShow: () => showQuote({ threadId: activeThreadId, messageId: composerReply.messageId, text: composerReply.text })
              } : undefined}
              review={reviewOn && activeThreadId && !composerHeld ? {
                models: reviewModels,
                ...(composerReviewTarget ? { target: composerReviewTarget } : {}),
                onPick: (pick, anchor) => pickComposerReviewTarget(activeThreadId, pick, anchor),
                onRemove: () => setComposerReviewTarget(activeThreadId, null),
                onRemoveAnchor: () => updateComposerReviewTarget(activeThreadId, withoutAnchor),
                onRunWithoutReadOnly: () => {
                  updateComposerReviewTarget(activeThreadId, (current) => ({ ...withoutRefusal(current), readOnly: false }))
                  void handleReviewSendRef.current()
                },
                onSubmit: () => void handleReviewSendRef.current()
              } : undefined}
            />
            )}
        {newThreadSettings && (
          <ComposerThreadSettings
            key={`${newThreadKey}:settings`}
            workspace={workspace}
            disabled={workspaceLocked}
            device={composerDevice}
            checkouts={checkoutChoices}
            onChange={pickDraftProject}
            privateBlocked={privateBlocked}
            onPrivateChange={(localOnly) =>
              setComposerWorkspaceDraft(activeThreadId, workspaceWithPrivate(workspace.node && draftHere ? { ...workspace, localProjectId: draftHere.id } : workspace, localOnly, projects.filter((entry) => !entry.node), privateDefaultMs))}
            onExpiryChange={(ms, stopsRun) => setComposerWorkspaceDraft(activeThreadId, workspaceWithExpiry(workspace, ms, stopsRun))}
          />
        )}
        </ComposerNoticeProvider>
        {emptyThread && newChat && offersAddProject(projects.length) && (
          <EmptyThreadAddProject
            onOpenFolder={() => workspace.node
              ? setAddingRemoteProject(true)
              : void openProjectForDraft().catch((error) => setSendError(errorText(error)))}
            onCloneRepo={() => useAppStore.getState().setNewProjectOpen(true, 'clone')}
          />
        )}
        {addingRemoteProject && workspace.node && (
          <AddRemoteProjectDialog node={workspace.node} device={composerDevice} projects={projects} onClose={() => setAddingRemoteProject(false)} />
        )}
      </div>
        )}
      />
      </SecretSharesContext.Provider>
      </SecretCardsElsewhereContext.Provider>
      </SecretRequestActionsContext.Provider>
      </div>
      {/* A side column's thread is not the one a native subagent's page belongs over. */}
      {!sidePanel && <NativeSubagentPage threadId={activeThreadId} />}
    </div>
  )
}
