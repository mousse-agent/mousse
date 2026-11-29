import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { UIMessage, ChatStatus } from 'ai'
import { isTurnActivePhase } from '../../../shared/types'
import { useAppStore } from '../../stores/appStore'
import { X } from '../../lib/icons'
import { PromptUndoProvider } from '../../components/PromptUndoControls'
import { useSubagentCardModels } from '../../hooks/useSubagentCards'
import { AgentChat } from './agent-elements/agent-chat'
import { watchComposerStackHeight } from './agent-elements/composer-stack-height'
import { WorkspaceRecoveryBanner } from './WorkspaceRecoveryBanner'
import { SubagentCardsContext, SubagentInheritedProviderContext } from './agent-elements/tools/subagent-cards-context'
import { useThreadProviderId } from '../../components/SubagentAvatar'
import type { CustomToolRendererProps } from './agent-elements/types'
import {
  QuickActionApprovalContext,
  type QuickActionApproval,
} from './agent-elements/tools/quick-action-approval'
import { PermissionRequestContext, type PermissionRequestControls } from './agent-elements/tools/permission-request'
import { TurnActionsContext, type TurnActions } from './agent-elements/turn-actions'
import { TurnProgressContext, type TurnProgressState } from './agent-elements/turn-progress'
import { HeldSteerContext, newestSteerMessageId, type HeldSteerState } from './agent-elements/steer-hold'
import { QueuedMessages } from '../../components/QueuedMessages'
import type { ThreadQueue } from '../../hooks/useThreadQueue'
import './agent-elements/agent-ui.css'

/**
 * Provider -> standardize -> render shell.
 *
 * - messages: already standardized via mousseToUIMessages() (ChatMessage -> UIMessage parts)
 * - scheme: shadcn-style AgentChatProps (messages/status/onSend/onStop/toolRenderers/slots)
 * - render: 21st.dev Agent Elements (MessageList + ToolRenderer dispatch inside AgentChat)
 *
 * The composer stays Mousse-owned (ChatComposer: model/mode/skills/voice/browser
 * pills/context ring/questions). It is injected via slots.InputBar so
 * AgentChat owns the MessageList + turn grouping + tool-card dispatch while
 * Mousse keeps every composer feature with zero rewrites.
 */

const MousseComposerContext = createContext<ReactNode>(null)
const NO_PERMISSION_REQUESTS: Readonly<Record<string, PermissionRequestControls>> = {}

// Stable component type — reading the composer from context avoids remounting
// (and losing textarea focus) on every parent render.
function MousseInputBarSlot() {
  const composer = useContext(MousseComposerContext)
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    const shell = el?.closest('.mousse-chat-shell')
    if (!el || !(shell instanceof HTMLElement)) return
    return watchComposerStackHeight(el, shell)
  }, [])
  return <div ref={ref} className="chat-composer-stack shrink-0">{composer}</div>
}

/**
 * The last turn of a stopped run; Continue picks the work up again. A run a restart left `uncertain` (SPEC §16.4) may
 * have run tools without a recorded result: Continue names them first, and only a confirm continues the run.
 * `failed`: why the last Continue did not go out; the notice says so in place of "Run interrupted" and offers Continue
 * again. `disabled`: another run is starting, so Continue waits.
 */
export function RunInterruptedNotice({ onContinue, uncertain, onContinueUncertain, failed, disabled = false }: {
  onContinue?: () => void
  uncertain?: { runId: string; tools: string[] }
  onContinueUncertain?: (runId: string) => void
  failed?: string
  disabled?: boolean
}) {
  const [confirming, setConfirming] = useState(false)
  // Focus follows the row: Continue anyway when it opens, Continue… again when it is cancelled.
  const confirmRef = useRef<HTMLButtonElement>(null)
  const askRef = useRef<HTMLButtonElement>(null)
  const opened = useRef(false)
  useEffect(() => {
    if (confirming) {
      opened.current = true
      confirmRef.current?.focus()
    } else if (opened.current) askRef.current?.focus()
  }, [confirming])
  const tools = uncertain?.tools.length ? uncertain.tools.join(', ') : 'unknown tools'
  const detail = `May have run without a result: ${tools}. Check before continuing.`
  return <div className="chat-run-interrupted" role="status">
    <span className="chat-run-interrupted-label">
      <X size={12} strokeWidth={1.8} aria-hidden="true" />
      {uncertain && confirming
        ? <>
            <span title={detail}>May have run: {tools}</span>
            {onContinueUncertain && <button ref={confirmRef} type="button" className="chat-run-interrupted-action" disabled={disabled} onClick={() => { opened.current = false; setConfirming(false); onContinueUncertain(uncertain.runId) }}>Continue anyway</button>}
            <button type="button" className="chat-run-interrupted-action" onClick={() => setConfirming(false)}>Cancel</button>
          </>
        : <>
            {failed ? <span className="chat-run-interrupted-failed">Couldn't continue: {failed}</span> : <span>Run interrupted</span>}
            {uncertain
              ? onContinueUncertain && <button ref={askRef} type="button" className="chat-run-interrupted-action" title={detail} disabled={disabled} onClick={() => setConfirming(true)}>Continue…</button>
              : onContinue && <button type="button" className="chat-run-interrupted-action" disabled={disabled} onClick={onContinue}>Continue</button>}
          </>}
    </span>
  </div>
}

/**
 * What the line under a running turn's Working reads: the turn's phase and step, and a Stop on its way. They change
 * all through a reply, so only this provider follows them: the chat it wraps stays as it is, and only what reads the
 * context (the progress line, the turn's end mark) renders.
 */
function TurnProgressProvider({ threadId, startingSince, children }: { threadId?: string | null; startingSince?: string; children: ReactNode }) {
  const turnPhase = useAppStore(state => (threadId ? state.turnStates[threadId]?.phase : undefined))
  const turnStep = useAppStore(state => (threadId ? state.turnStates[threadId]?.step : undefined))
  const stopping = useAppStore(state => Boolean(threadId && state.stopRequests[threadId]))
  const turnStartedAt = useAppStore(state => (threadId ? state.turnStates[threadId]?.startedAt : undefined))
  const turnUpdatedAt = useAppStore(state => (threadId ? state.turnStates[threadId]?.updatedAt : undefined))
  // A steer waits for the running tool, or (strict release, nothing of the turn running) for the turn's end: the line's
  // tooltip says when it goes in.
  const steerHeld = useAppStore((state): boolean | 'turn_end' => {
    const held = threadId ? state.turnStates[threadId]?.heldSteer : undefined
    return held?.untilTurnEnd ? 'turn_end' : Boolean(held)
  })
  const startedAt = turnStartedAt ?? startingSince
  const turnProgress = useMemo<TurnProgressState>(
    () => ({ phase: turnPhase, step: turnStep, stopping, threadId, startedAt, updatedAt: turnUpdatedAt, steerHeld }),
    [turnPhase, turnStep, stopping, threadId, startedAt, turnUpdatedAt, steerHeld]
  )
  return <TurnProgressContext.Provider value={turnProgress}>{children}</TurnProgressContext.Provider>
}

/** The Steer block's wait line and Send now (`SteerHoldLine`): only what reads it renders when the hold changes. */
function HeldSteerProvider({ threadId, messages, children }: { threadId?: string | null; messages: UIMessage[]; children: ReactNode }) {
  const held = useAppStore(state => (threadId ? state.turnStates[threadId]?.heldSteer : undefined))
  // A held steer with no queue item (a device's limited steer, a run-bound steer) is shown on the newest Steer block.
  const newestSteerId = useMemo(() => (held && held.itemIds.length === 0 ? newestSteerMessageId(messages) : undefined), [held, messages])
  const value = useMemo<HeldSteerState>(() => ({ threadId, held, ...(newestSteerId ? { newestSteerId } : {}) }), [threadId, held, newestSteerId])
  return <HeldSteerContext.Provider value={value}>{children}</HeldSteerContext.Provider>
}

interface MousseAgentChatShellProps {
  threadId?: string | null
  busy?: boolean
  /** A message sent here is on its way (the thread reports its turn later): "Run interrupted" gives way to it. */
  starting?: boolean
  messages: UIMessage[]
  status: ChatStatus
  onSend: (message: { role: 'user'; content: string }) => void
  onStop: () => void
  error?: Error
  toolRenderers?: Record<string, React.ComponentType<CustomToolRendererProps>>
  /** Mousse composer block (ChatComposer + notices/modals/pills). */
  composer: ReactNode
  /** Inline quick-action approval bridged to the matching card. Null = generic question UI. */
  quickActionApproval?: QuickActionApproval | null
  /** Waiting permission requests this window can answer inline, by request id. */
  permissionRequests?: Readonly<Record<string, PermissionRequestControls>>
  /** Retry after an error and Continue after a stopped run, on the last turn. */
  turnActions?: TurnActions | null
  /** The thread's queued messages, drawn after the last turn. */
  queue?: ThreadQueue
  /** Drawn above the first turn (a side chat's fork line). */
  beforeTurns?: ReactNode
  /** When an optimistically starting turn began (e.g. a subagent's `createdAt`), before the daemon reports a turn state. */
  startingSince?: string
  /** Ctrl/Cmd+F finds in this transcript; off for a second chat on screen (a side chat), so the main one keeps it. */
  enableFind?: boolean
}

export function MousseAgentChatShell({
  threadId,
  busy = false,
  starting = false,
  messages,
  status,
  onSend,
  onStop,
  error,
  toolRenderers,
  composer,
  quickActionApproval,
  permissionRequests,
  turnActions,
  queue,
  beforeTurns,
  startingSince,
  enableFind = true,
}: MousseAgentChatShellProps) {
  const profileId = useAppStore(state => state.profileId)
  // Primitive selectors so step / updatedAt churn during streaming never re-renders the shell or list.
  const openingRunId = useAppStore(state => {
    const turn = threadId ? state.turnStates[threadId] : undefined
    return turn && isTurnActivePhase(turn.phase) && turn.opensTurn && turn.turnId ? turn.turnId : null
  })
  const openingStartedAt = useAppStore(state => {
    const turn = threadId ? state.turnStates[threadId] : undefined
    return turn && isTurnActivePhase(turn.phase) && turn.opensTurn && turn.turnId ? turn.startedAt : undefined
  })
  const openingTurn = useMemo(
    () => (openingRunId ? { runId: openingRunId, ...(openingStartedAt ? { startedAt: openingStartedAt } : {}) } : null),
    [openingRunId, openingStartedAt]
  )
  // The stopped turn this thread shows, as one key: a Continue belongs to that interruption only.
  const stoppedTurn = useAppStore(state => {
    const turn = threadId ? state.turnStates[threadId] : undefined
    return turn?.phase === 'stopped' ? `${threadId}:${turn.turnId ?? turn.startedAt ?? ''}` : null
  })
  const uncertain = useAppStore(state => (threadId ? state.turnStates[threadId]?.uncertain : undefined))
  const slots = useMemo(
    () => ({ InputBar: MousseInputBarSlot as never }),
    []
  )
  const subagentCards = useSubagentCardModels(threadId, messages)
  const threadProvider = useThreadProviderId(threadId)
  const queued = useMemo(() => (queue ? <QueuedMessages queue={queue} /> : null), [queue])
  // Continue of the stopped turn: sent once (the notice gives way while its run starts), or refused with the reason.
  const [continued, setContinued] = useState<{ turn: string; failed?: string } | null>(null)
  const continuedHere = continued && continued.turn === stoppedTurn ? continued : null
  const failed = continuedHere?.failed
  // The notice goes once a run starts: this Continue's, or any message sent here (the thread's turn reports it later).
  // A refused Continue keeps it, saying why, with Continue off until the window's send has settled.
  const runStarting = busy || starting
  const interrupted = stoppedTurn !== null && (failed !== undefined || (!continuedHere && !runStarting))
  // The interruption a Continue is on its way or sent for, read at the click: a second click sends nothing.
  const sentFor = useRef<string | null>(null)
  const continueWith = useCallback((send: (failed: (reason: string) => void) => void) => {
    const turn = stoppedTurn
    if (!turn || sentFor.current === turn) return
    sentFor.current = turn
    setContinued({ turn })
    send((reason) => {
      if (sentFor.current === turn) sentFor.current = null
      setContinued((now) => (now?.turn === turn ? { turn, failed: reason } : now))
    })
  }, [stoppedTurn])
  const continueRunAction = turnActions?.continueRun
  const continueUncertainAction = turnActions?.continueUncertain
  // The same element while nothing in it changes, so the last turn does not render again with every delta.
  const continueRun = useMemo(() => continueRunAction && (() => continueWith(continueRunAction)), [continueRunAction, continueWith])
  const continueUncertain = useMemo(() => continueUncertainAction && ((runId: string) => continueWith((report) => continueUncertainAction(runId, report))), [continueUncertainAction, continueWith])
  const lastTurnNotice = useMemo(() => <>
    <WorkspaceRecoveryBanner threadId={threadId} />
    {interrupted ? <RunInterruptedNotice onContinue={continueRun} uncertain={uncertain} onContinueUncertain={continueUncertain} failed={failed} disabled={runStarting} /> : undefined}
  </>, [threadId, interrupted, continueRun, uncertain, continueUncertain, failed, runStarting])
  const onSendRef = useRef(onSend)
  onSendRef.current = onSend
  const onStopRef = useRef(onStop)
  onStopRef.current = onStop
  const stableOnSend = useCallback((message: { role: 'user'; content: string }) => onSendRef.current(message), [])
  const stableOnStop = useCallback(() => onStopRef.current(), [])
  return (
    <MousseComposerContext.Provider value={composer}>
      {/* A thread's undo starts over in another profile. Without a thread (the warm start's chat) there is none, and the
          window learning its profile does not mount the transcript again (which would scroll it back to its end). */}
      <PromptUndoProvider key={threadId ? `${profileId}:${threadId}` : ""} threadId={threadId} busy={busy} revision={messages}>
      <QuickActionApprovalContext.Provider value={quickActionApproval ?? null}>
      <PermissionRequestContext.Provider value={permissionRequests ?? NO_PERMISSION_REQUESTS}>
      <SubagentCardsContext.Provider value={subagentCards}>
      <SubagentInheritedProviderContext.Provider value={threadProvider}>
      <TurnActionsContext.Provider value={turnActions ?? null}>
      <TurnProgressProvider threadId={threadId} startingSince={startingSince}>
      <HeldSteerProvider threadId={threadId} messages={messages}>
        <AgentChat
          className="mousse-chat-shell"
          messages={messages}
          status={status}
          openingTurn={openingTurn}
          startingSince={startingSince}
          onSend={stableOnSend}
          onStop={stableOnStop}
          error={error}
          toolRenderers={toolRenderers}
          slots={slots}
          lastTurnNotice={lastTurnNotice}
          afterTurns={queued}
          beforeTurns={beforeTurns}
          showCopyToolbar
          enableImagePreview
          enableFind={enableFind}
          threadId={threadId}
        />
      </HeldSteerProvider>
      </TurnProgressProvider>
      </TurnActionsContext.Provider>
      </SubagentInheritedProviderContext.Provider>
      </SubagentCardsContext.Provider>
      </PermissionRequestContext.Provider>
      </QuickActionApprovalContext.Provider>
      </PromptUndoProvider>
    </MousseComposerContext.Provider>
  )
}
