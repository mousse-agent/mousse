import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { UIMessage } from 'ai'
import type { Thread } from '../../../shared/types'
import { isTurnActivePhase, isTurnStoppable, type TurnPhase } from '../../../shared/types'
import { DEFAULT_PERMISSION_MODE, normalizePermissionMode, type PermissionMode } from '../../../shared/permissionMode'
import { pickedSelection, pickerModelId } from '../../../shared/modelSelection'
import type { LlmProviderOption } from '../../../shared/settings'
import { parseQualifiedId } from '../../../shared/threadRef'
import type { NodeId } from '../../../shared/net'
import { MMS_PROTOCOL_MAX_TEXT_LENGTH } from '../../../mms/protocol/types'
import { useAppStore } from '../../stores/appStore'
import { useBotsStore } from '../../stores/botsStore'
import { dropSentPrompt, loadSideChat, showSentPrompt, sideChatMessages, useSideChatsStore, watchSideChats } from '../../stores/sideChatsStore'
import { ArrowUpRight, X } from '../../lib/icons'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { sendErrorLine } from '../../lib/errorText'
import { stopThreadNow } from '../../lib/stopThread'
import { setThreadHidden } from '../../lib/threadActions'
import { readUnlistedThread } from '../../lib/unlistedThreads'
import { composerFilePaths, fileAttachments, prestageImages, REMOTE_FILES_REFUSAL, REMOTE_PASTE_TOO_LONG } from '../../lib/composerFilePaths'
import { remotePermissionCeiling, remotePermissionView } from '../../lib/remoteComputers'
import { UNKNOWN_COMPUTER_NAME, useComputer, useSelfNode } from '../../lib/computers'
import { threadTaggableBots } from '../../lib/composerBotChips'
import { useComputerComposerOptions } from '../../lib/computerModels'
import { preparedSend } from '../../lib/attachmentPreparation'
import { QUEUE_DRAFT_MOVED_NOTICE, useThreadQueue, type RecoveredQueueDraft } from '../../hooks/useThreadQueue'
import { lostImagesLine, restoreQueuedDraft } from '../../lib/queuedDraftRecovery'
import { turnTakesSteer, withSteersOnTheWay } from '../../lib/steersOnTheWay'
import { useAttachmentPreparation } from '../../hooks/useAttachmentPreparation'
import { pickerIdFor, pickerProviders, projectScope, useProviderSnapshots } from '../../lib/providerSnapshots'
import { MousseAgentChatShell } from '../../chat/components/MousseAgentChatShell'
import { chatStatusFromTurn, mousseToUIMessages, reuseUIMessages } from '../../chat/adapters/mousseToUI'
import { usePermissionRequests } from '../../hooks/usePermissionRequests'
import { usePendingQuestions } from '../../hooks/usePendingQuestions'
import { ChatComposer, attachedFileName, buildComposerMessageContent, type AttachedFile, type VoiceMessage } from '../ChatComposer'
import { ComposerQuestionModal, describeAnswerOutcome } from '../ComposerQuestionModal'
import { ComposerNoticeProvider, ComposerNoticeSlot, ComposerNoticeSource } from '../ComposerNotice'
import { ComputerBadgeView } from '../ComputerBadge'
import { ComputerNotice, composerFailure, type ComposerFailure } from '../ComputerNotice'
import { CHAT_TOOL_RENDERERS } from '../automations/inbox/ChatDraftCard'
import './sideChats.css'

const NO_VOICE: VoiceMessage[] = []
const NO_SKILLS: never[] = []
const NO_CONTEXT = { percent: 0, used: 0, limit: 0, modelName: null, source: 'estimated' as const, categories: [] }

export type SideThreadKind = 'sideChat' | 'subagent' | 'botThread'

export interface SideThreadColumnProps {
  threadId: string
  thread?: Thread
  kind: SideThreadKind
  /** Title shown before the thread row is listed in the store. */
  fallbackTitle?: string
  /** Optional quiet subtitle beside or under the title (such as the project or parent name). */
  subtitle?: string
  /** Pop out to the full main thread view. */
  onOpenFull?: () => void
  /** Close this side thread panel/tab. */
  onClose?: () => void
}

/** Where a forked side chat starts: the time it was made. */
function forkLine(thread: Thread | undefined): string {
  if (!thread) return 'Forked from this thread'
  const at = new Date(thread.createdAt)
  return Number.isFinite(at.getTime())
    ? `Forked from this thread at ${at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
    : 'Forked from this thread'
}

function chatTurnPhase(phase: TurnPhase | undefined): TurnPhase | undefined {
  return phase === 'thinking' || phase === 'tool_running' || phase === 'finalizing' ? 'streaming' : phase
}

/**
 * Full interactive thread column (transcript + composer) rendered inside a side panel beside a bot chat or
 * parent agent thread, without changing `appStore.activeThreadId`. Shared by forked side chats, subagents
 * opened beside their parent thread, and bot-started threads opened beside a bot chat.
 */
export function SideThreadColumn({ threadId, thread: providedThread, kind, fallbackTitle, subtitle, onOpenFull, onClose }: SideThreadColumnProps) {
  useEffect(() => watchSideChats(), [])

  const listedThread = useAppStore((state) => state.threads.find((entry) => entry.id === threadId))
  const thread = providedThread ?? listedThread
  // A thread on another computer may be opened by qualified id before its row arrives in the store.
  const remoteNode = (thread?.node ?? parseQualifiedId(threadId)?.node) as NodeId | undefined
  const bots = useBotsStore((state) => state.bots)
  const selfNode = useSelfNode(Boolean(remoteNode))
  const mentionBots = useMemo(() => threadTaggableBots(bots, remoteNode, selfNode), [bots, remoteNode, selfNode])

  // Resolve an unlisted thread (e.g., archived or remote link) so its title, project, and model metadata show.
  useEffect(() => {
    if (thread) return
    let active = true
    void readUnlistedThread(threadId).then((found) => {
      if (!active || !found) return
      const current = useAppStore.getState()
      if (!current.threads.some((entry) => entry.id === found.id)) current.upsertThread(found)
    }).catch(() => undefined)
    return () => { active = false }
  }, [threadId, thread])

  const transcript = useSideChatsStore((state) => state.transcripts[threadId])
  const loaded = useSideChatsStore((state) => state.loaded[threadId] === true)
  const loadError = useSideChatsStore((state) => state.loadErrors[threadId])

  useEffect(() => {
    if (!remoteNode) {
      void loadSideChat(threadId)
      return
    }
    // A thread on another computer streams to this one only while a window holds it, as the selected thread does:
    // held before it is read, so nothing said in between is missed, and let go when the column closes.
    let shown = true
    void window.mousse.threads.focus(threadId, true).catch(() => undefined).then(() => (shown ? loadSideChat(threadId) : undefined)).catch(() => undefined)
    return () => {
      shown = false
      void window.mousse.threads.focus(threadId, false).catch(() => undefined)
    }
  }, [threadId, remoteNode])

  const messages = useMemo(
    () => (kind === 'sideChat' ? sideChatMessages(transcript ?? []) : [...(transcript ?? [])]),
    [kind, transcript]
  )

  const turnPhase = useAppStore((state) => chatTurnPhase(state.turnStates[threadId]?.phase))
  const turnRunId = useAppStore((state) => state.turnStates[threadId]?.turnId)
  const turnState = useMemo(() => (turnPhase === undefined ? undefined : { phase: turnPhase, turnId: turnRunId ?? null }), [turnPhase, turnRunId])
  const [sending, setSending] = useState(false)
  const busy = sending || isTurnActivePhase(turnState?.phase ?? 'idle')
  const [failure, setFailure] = useState<ComposerFailure | null>(null)
  /** Sets what the composer says went wrong; `cause`, the failure it came from, names a computer to update. */
  const setError = useCallback((message: string | null, cause?: unknown) => setFailure(message === null ? null : composerFailure(message, cause)), [])

  const permissionRequests = usePermissionRequests(threadId, setError, describeAnswerOutcome)
  const [question, setQuestion] = usePendingQuestions(threadId)
  let lastPrompt: (typeof messages)[number] | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role !== 'user') continue
    lastPrompt = messages[index]
    break
  }
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([])
  const replyOpen = useAppStore((state) => turnTakesSteer(state.turnStates[threadId]))
  const onQueueDraftToComposer = useCallback((id: string, recovered: RecoveredQueueDraft) => {
    void restoreQueuedDraft(id, recovered, (_id, files) => setAttachedFiles((current) => [...current, ...files]),
      (count) => setError(lostImagesLine(count)))
  }, [setError])
  const queue = useThreadQueue({
    threadId,
    sidePanel: true,
    replyOpen,
    turnActive: isTurnStoppable(turnState),
    turnSettingUp: turnPhase === 'queued',
    lastPromptId: lastPrompt?.id ?? null,
    lastPromptQueueItemId: lastPrompt?.queueItemId ?? null,
    onDraftToComposer: onQueueDraftToComposer
  })
  const uiMessages = useMemo(
    () => mousseToUIMessages(withSteersOnTheWay(messages, queue.steersOnTheWay, threadId)),
    [messages, queue.steersOnTheWay, threadId]
  )
  const shownRef = useRef<UIMessage[]>([])
  const shown = useMemo(() => {
    const next = reuseUIMessages(shownRef.current, permissionRequests.place(uiMessages))
    shownRef.current = next
    return next
  }, [uiMessages, permissionRequests])
  const status = useMemo(() => chatStatusFromTurn(turnState), [turnState])

  const input = useAppStore((state) => state.composerDrafts[threadId] ?? '')
  const setInput = useCallback((value: string | ((current: string) => string)) => {
    const state = useAppStore.getState()
    const current = state.composerDrafts[threadId] ?? ''
    state.setComposerDraft(threadId, typeof value === 'function' ? value(current) : value)
  }, [threadId])
  // Images are made ready as they are attached; Send uses what was prepared.
  const preparation = useAttachmentPreparation(attachedFiles, Boolean(remoteNode))
  // Every inline image also goes as its file: a pasted one is written now, so the send does not wait for it. A file
  // here is no use to an agent on another computer.
  useEffect(() => { if (!remoteNode) prestageImages(attachedFiles, threadId) }, [attachedFiles, threadId, remoteNode])
  const attachRules = useMemo(() => ({ remote: Boolean(remoteNode), onRefused: (line: string) => setError(line) }), [remoteNode, setError])

  // The model and mode this thread runs on; on another computer, models and modes are that computer's.
  const [catalog, setCatalog] = useState<LlmProviderOption[]>([])
  const [defaultMode, setDefaultMode] = useState<PermissionMode>(DEFAULT_PERMISSION_MODE)
  useEffect(() => {
    let current = true
    void window.mousse.settings.getOptions().then((options) => { if (current) setCatalog(options.llmProviders) }).catch(() => undefined)
    void window.mousse.settings.get().then((settings) => { if (current) setDefaultMode(normalizePermissionMode(settings.permissions?.defaultMode)) }).catch(() => undefined)
    return () => { current = false }
  }, [])
  const remoteOptions = useComputerComposerOptions(remoteNode)
  const remoteComputer = useComputer(remoteNode)
  const { snapshots } = useProviderSnapshots(projectScope(remoteNode ? undefined : thread?.projectId))
  const providers = useMemo(
    () => (remoteNode ? pickerProviders(undefined, remoteOptions.providers) : pickerProviders(snapshots, catalog)),
    [remoteNode, remoteOptions.providers, snapshots, catalog]
  )
  const remoteMode = remoteNode
    ? remotePermissionView({ threadMode: thread?.permissionMode, permission: remoteOptions.loaded ? remoteOptions.permission : undefined })
    : undefined
  const permission = remoteMode
    ? { mode: remoteMode.mode, ...remotePermissionCeiling(undefined, remoteMode.limit, remoteComputer?.name ?? UNKNOWN_COMPUTER_NAME) }
    : { mode: normalizePermissionMode(thread?.permissionMode ?? defaultMode) }
  const model = thread?.modelOverride
  const selectedProviderId = model ? pickerIdFor({ instanceId: model.instanceId, llmProvider: model.llmProvider }, providers) : ''
  const [modelMenuOpen, setModelMenuOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [showingInSidebar, setShowingInSidebar] = useState(false)

  // The picker stays open on a model click; a level or speed in it closes it (`modelPickerRunSettings`).
  const selectModel = async (providerId: string, modelId: string) => {
    const provider = providers.find((entry) => entry.id === providerId)
    const instance = provider ? { ...(provider.instanceId ? { instanceId: provider.instanceId } : {}), llmProvider: provider.llmProvider } : { llmProvider: providerId }
    try {
      const updated = await window.mousse.threads.setModel(threadId, { ...instance, ...pickedSelection(modelId) })
      if (updated) useAppStore.getState().upsertThread(updated)
    } catch (caught) {
      setError(sendErrorLine(caught), caught)
    }
  }
  const selectMode = async (mode: PermissionMode) => {
    try {
      const updated = await window.mousse.threads.setPermissionMode(threadId, mode)
      if (updated) useAppStore.getState().upsertThread(updated)
    } catch (caught) {
      setError(sendErrorLine(caught), caught)
    }
  }

  const send = async () => {
    const inlinePastes = remoteNode ? attachedFiles.filter((attached) => attached.pastedText && !attached.path) : []
    const asFiles = inlinePastes.length ? attachedFiles.filter((attached) => !inlinePastes.includes(attached)) : attachedFiles
    if (remoteNode && fileAttachments(asFiles).length) {
      setError(REMOTE_FILES_REFUSAL)
      return
    }
    const prepared = preparedSend(asFiles, preparation.snapshot)
    if (!prepared) return
    const { files, images } = prepared
    let filePaths: Map<string, string>
    let pastedTexts: Array<{ name: string; text: string }>
    try {
      filePaths = await composerFilePaths(files, threadId)
      pastedTexts = await Promise.all(inlinePastes.map(async (attached) => ({ name: attachedFileName(attached), text: await attached.file.text() })))
    } catch (caught) {
      setError(sendErrorLine(caught), caught)
      return
    }
    const content = buildComposerMessageContent(input, files, NO_VOICE, [], [], filePaths, pastedTexts).trim()
    if (!content && images.length === 0) return
    if (content.length > MMS_PROTOCOL_MAX_TEXT_LENGTH) {
      setError(pastedTexts.length ? REMOTE_PASTE_TOO_LONG : 'This message is too long. Attach it as a file instead.')
      return
    }
    const text = content || '[Image attachment]'
    setError(null)
    const sentFiles = attachedFiles
    const restoreUnsent = () => {
      setInput((current) => current || content)
      setAttachedFiles((current) => [...sentFiles, ...current])
    }
    setInput('')
    setAttachedFiles([])
    const shownId = busy ? null : showSentPrompt(threadId, text)
    setSending(true)
    try {
      const result = await window.mousse.orchestrator.sendToThread(threadId, {
        requestId: crypto.randomUUID(),
        content: text,
        mode: useAppStore.getState().chatMode,
        ...(images.length ? { images } : {})
      })
      if (result.error) {
        if (shownId) dropSentPrompt(threadId, shownId)
        if (result.requestAcknowledged === false) restoreUnsent()
        setError(sendErrorLine(result.error), result.error)
      } else if (result.queued && shownId) {
        dropSentPrompt(threadId, shownId)
      }
    } catch (caught) {
      if (shownId) dropSentPrompt(threadId, shownId)
      restoreUnsent()
      setError(sendErrorLine(caught), caught)
    } finally {
      setSending(false)
    }
  }
  const stop = () => { void stopThreadNow(threadId) }

  const title = thread?.name.trim() || fallbackTitle?.trim() || (kind === 'subagent' ? 'Subagent' : 'Untitled thread')
  const placeholder = kind === 'sideChat' ? 'Ask in this side chat' : kind === 'subagent' ? 'Message this subagent' : 'Message this thread'
  const showHeader = kind !== 'sideChat'

  return (
    <div className="chat side-chat" data-side-chat data-side-thread-kind={kind} data-side-thread-id={threadId}>
      {showHeader && (
        <header className="side-thread-header">
          <div className="side-thread-heading">
            <span className="side-thread-title" title={title}>{title}</span>
            {(subtitle || remoteNode || thread?.hidden) && (
              <span className="side-thread-meta">
                {subtitle && <span>{subtitle}</span>}
                {remoteNode && (
                  <ComputerBadgeView
                    name={remoteComputer?.name ?? UNKNOWN_COMPUTER_NAME}
                    state={remoteComputer?.online ? 'online' : 'offline'}
                    offline="Offline"
                    withName
                    className="side-thread-computer"
                  />
                )}
                {thread?.hidden && (
                  <button
                    type="button"
                    className="side-thread-show-sidebar"
                    disabled={showingInSidebar}
                    title="Not in your sidebar. Show it there."
                    onClick={() => {
                      setShowingInSidebar(true)
                      void setThreadHidden(threadId, false).finally(() => setShowingInSidebar(false))
                    }}
                  >
                    Show in sidebar
                  </button>
                )}
              </span>
            )}
          </div>
          <div className="side-thread-actions">
            {onOpenFull && (
              <button type="button" className="side-thread-action" aria-label="Open in main view" title="Open in main view" onClick={onOpenFull}>
                <ArrowUpRight size={14} aria-hidden />
              </button>
            )}
            {onClose && (
              <button type="button" className="side-thread-action" aria-label="Close thread panel" title="Close" onClick={onClose}>
                <X size={14} aria-hidden />
              </button>
            )}
          </div>
        </header>
      )}
      {loadError && messages.length === 0 ? (
        <div className="side-thread-state" role="status">
          <p>{loadError}</p>
          <button type="button" className="settings-btn" onClick={() => void loadSideChat(threadId)}>Retry</button>
        </div>
      ) : (
        <MousseAgentChatShell
          threadId={threadId}
          busy={busy}
          messages={shown}
          status={status}
          toolRenderers={CHAT_TOOL_RENDERERS}
          onSend={() => void send()}
          onStop={stop}
          permissionRequests={permissionRequests.controls}
          queue={queue}
          enableFind={false}
          beforeTurns={kind === 'sideChat'
            ? <p className="side-chat-fork">{forkLine(thread)}</p>
            : !loaded && messages.length === 0
              ? <p className="side-chat-fork" role="status">Loading messages…</p>
              : undefined}
          composer={(
            <div className="chat-input-area">
              <ComposerNoticeProvider>
                {failure && <ComputerNotice failure={failure} onDismiss={() => setError(null)} />}
                {question && (
                  <ComposerQuestionModal
                    key={question.requestId}
                    pending={question}
                    onSubmit={(answers, attachments) => {
                      const requestId = question.requestId
                      void window.mousse.orchestrator.answerQuestionsDetailed(requestId, answers, threadId, attachments).then((outcome) => {
                        setQuestion((current) => (current?.requestId === requestId ? null : current))
                        const refusal = describeAnswerOutcome(outcome)
                        if (refusal) setError(refusal)
                      })
                    }}
                    onDismiss={() => {
                      void window.mousse.orchestrator.dismissQuestions(question.requestId, threadId)
                      setQuestion(null)
                    }}
                  />
                )}
                <ComposerNoticeSource notice={queue.error ? { tone: 'error', title: queue.error, onDismiss: queue.clearError } : null} />
                <ComposerNoticeSource notice={queue.draftMoved ? { tone: 'info', title: QUEUE_DRAFT_MOVED_NOTICE, onDismiss: queue.dismissDraftMoved } : null} />
                <ComposerNoticeSource notice={queue.notice ? { tone: 'info', title: queue.notice, onDismiss: queue.clearNotice } : null} />
                <ComposerNoticeSlot />
                <ChatComposer
                  input={input}
                  mentionBots={mentionBots}
                  onInputChange={setInput}
                  attachedFiles={attachedFiles}
                  onAttachedFilesChange={setAttachedFiles}
                  attachmentStatus={preparation.statuses}
                  sendBlocked={preparation.blocked}
                  attachRules={attachRules}
                  messageLimit={MMS_PROTOCOL_MAX_TEXT_LENGTH}
                  voiceMessages={NO_VOICE}
                  onVoiceMessagesChange={() => undefined}
                  enabledSkills={NO_SKILLS}
                  disableSkillsPicker
                  slashCommands={false}
                  placeholder={placeholder}
                  loading={busy}
                  stoppable={busy || isTurnStoppable(turnState)}
                  onSend={() => void send()}
                  onStop={stop}
                  run={{
                    providers,
                    selectedProviderId,
                    ...(model?.instanceId ? { selectedInstanceId: model.instanceId } : {}),
                    selectedModelId: model ? pickerModelId(model) : '',
                    modelMenuOpen,
                    onModelMenuOpenChange: setModelMenuOpen,
                    onModelSelect: (providerId, modelId) => void selectModel(providerId, modelId),
                    onOpenSettings: () => openSettingsSection('providers'),
                    contextUsage: NO_CONTEXT,
                    contextOpen,
                    onContextOpenChange: setContextOpen,
                    contextHidden: true
                  }}
                  permission={{ ...permission, onSelect: (mode) => void selectMode(mode) }}
                />
              </ComposerNoticeProvider>
            </div>
          )}
        />
      )}
    </div>
  )
}
