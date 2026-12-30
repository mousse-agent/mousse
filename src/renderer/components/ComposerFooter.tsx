import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowTurnForward, ArrowUp, AudioWave, Check, Layers, Loader2, Mic, MicOff, Paperclip, Square, User, X, Zap } from '../lib/icons'
import type { AudioLevels } from '../speech/audioLevels'
import { SpeechHistoryWave } from '../speech/SpeechHistoryWave'
import { SpeechWave } from '../speech/SpeechWave'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import type { VoiceSessionState } from '../voice/VoiceSession'
import { providerAccountName, providerInstanceBadges, showsContextGauge, type ProviderWithStatus } from '../lib/providerSnapshots'
import { listingKey, listingServes } from '../../shared/providerInstances'
import type { PermissionMode } from '../../shared/permissionMode'
import type { ContextUsageSnapshot } from '../../shared/types'
import { modelPickerRunSettings, PermissionChip, runFasterSpeed, runLevelText } from './ComposerEffortPicker'
import type { PermissionControl } from './ComposerPermissionPicker'
import { FloatingPortal, useFloatingPosition } from '../lib/floatingLayer'
import { motionScale, scaleMotionMs } from '../lib/motion'
import { getGroupedModelButtonParts, ModelFamilyMenu } from './ModelFamilyMenu'
import { modelIdWithEffort, type ModelPick } from '../../shared/modelSelection'
import { ProviderIcon } from '../lib/providerIcons'
import { ContextUsagePopover, ContextUsageRing, contextUsageKnown, type ContextCacheLine } from './ContextUsagePopover'
import { IdleCompactionChip } from './IdleCompactionChip'
import { useContextRingInComposer } from '../lib/contextRingSetting'
import { cacheGoneCold, historyTokens, idleCompactionChip, promptCacheState, promptCacheText, suggestsCompaction, uncachedCostText, useMinuteClock } from '../lib/promptCache'
import { formatBinding } from '../../shared/commands'
import { shortcutTitle, useCommandBindings } from '../commands/commandRegistry'
import { useAppStore } from '../stores/appStore'
import { Turning } from '../lib/turning'

import { STEER_BINDING, type SendMode } from '../lib/steerKey'

export { STEER_BINDING, isSteerKey } from '../lib/steerKey'

/** The thread's send mode while a reply runs, shown as one icon left of the send button; clicking it switches. */
export interface ComposerSendModeProps {
  mode: SendMode
  onSwitch: () => void
}

/** The model picker's fade-out, before the speed scale; matches its close animation in composer-run-controls.css. */
const MODEL_PICKER_EXIT_MS = 90

function useMenuScrollFade() {
  const scrollFadeTimerRef = useRef<number | null>(null)

  const handleMenuScroll = useCallback((event: React.UIEvent<HTMLElement>) => {
    const container = event.currentTarget
    container.classList.add('is-scrolling')
    if (scrollFadeTimerRef.current !== null) {
      window.clearTimeout(scrollFadeTimerRef.current)
    }
    scrollFadeTimerRef.current = window.setTimeout(() => {
      container.classList.remove('is-scrolling')
      scrollFadeTimerRef.current = null
    }, 900)
  }, [])

  useEffect(() => {
    return () => {
      if (scrollFadeTimerRef.current !== null) {
        window.clearTimeout(scrollFadeTimerRef.current)
      }
    }
  }, [])

  return handleMenuScroll
}

/**
 * A thread's run settings in the footer: the model picker (with the permission chip) and the context
 * ring. A bot's composer has none: a bot picks its own model.
 */
export interface ComposerRunProps {
  /** Picker entries; `caps` and `status` come from the instance snapshots. */
  providers: ProviderWithStatus[]
  selectedProviderId: string
  /** The selection's instance, when it names one: two accounts of one provider read apart. */
  selectedInstanceId?: string
  selectedModel: ModelPick
  modelMenuOpen: boolean
  onModelMenuOpenChange: (open: boolean) => void
  /** The instance names which account was picked when a provider has several (they share `providerId` on another computer). */
  onModelSelect: (providerId: string, modelId: string, instanceId?: string) => void
  modelReadOnly?: boolean
  onOpenSettings: () => void
  /** No AI is connected: the model button reads "Connect an AI" and does this. */
  onConnectAi?: () => void
  contextUsage: ContextUsageSnapshot
  contextOpen: boolean
  onContextOpenChange: (open: boolean) => void
  /** Compacts the thread's context now (`threads.compact`); absent where the composer cannot (a new chat). */
  onCompactNow?: () => void
  /** A compaction the person started is running: the chip reads "Compacting…". */
  compacting?: boolean
  /** Work is going on that Compact now must not run beside; absent: whatever Stop stops. Subagents paused on a usage limit keep Stop but are not work. */
  workInProgress?: boolean
  /** A bot's own thread: the bot keeps its context, so there is no ring, popover or Compact chip whatever the settings. */
  contextHidden?: boolean
}

/** The chat's permission mode, which shows beside the model button: picked before the first message, then fixed. */
export interface ComposerPermissionProps {
  mode: PermissionMode
  /** The thread has started: the menu forks it into another mode. */
  settled: boolean
  /** The first message is being admitted with the mode selected at Send. */
  disabled?: boolean
  onSelect: (mode: PermissionMode) => void
}

export interface ComposerFooterProps {
  /** The model picker and context ring; without it the footer has neither (a bot's composer). */
  run?: ComposerRunProps
  /** Without it there is no Attach button: the chat takes words only. */
  onAttachClick?: () => void
  loading?: boolean
  /** A run Stop can end, including one waiting on an approval or an answer; defaults to `loading`. */
  stoppable?: boolean
  stopping?: boolean
  disabled?: boolean
  canSend?: boolean
  isRecording?: boolean
  recordingPending?: boolean
  /** A recording is being turned into text; the microphone and send buttons wait. */
  transcribing?: boolean
  onSend?: () => void
  /** What the send button says it does, when not "Send message" / "Queue message": answering open questions, or that it waits while an approval does. */
  sendLabel?: string
  /** Why Send is held (an attachment still being prepared, or one that can't be sent): its tooltip, and the button stays in place, disabled. */
  sendBlocked?: string | null
  onStop?: () => void
  onStartRecording?: () => void
  /** Done: ends the recording and turns it into text. */
  onStopRecording?: () => void
  /** Cancel: ends the recording and throws it away. */
  onCancelRecording?: () => void
  /** Seconds recorded so far. */
  recordingDuration?: number
  /** Loudness of the recording, for its wave. */
  recordingLevels?: AudioLevels | null
  /**
   * Offers Voice chat in the send slot. The caller passes it only while the box is empty; it shows while there is
   * nothing to send and no run, where the disabled Send would be.
   */
  onStartVoiceChat?: () => void
  /** Voice chat is starting or running: the footer is the voice bar. */
  voiceBar?: ComposerVoiceBarProps
  /** When true, file attach stays enabled during an active turn (queued sends). */
  allowAttachWhileLoading?: boolean
  /** The thread's permission mode and how to change it; absent without it or `run`. */
  permission?: ComposerPermissionProps
  /**
   * The thread's send mode, while a reply runs and Enter can either queue or steer. Without it there is no mode
   * button and the send button queues (a bot's chat, an idle thread, a card that takes the message).
   */
  sendMode?: ComposerSendModeProps
  /** Buttons of the caller's own, left of Attach (a bot's chat: emoji). */
  extraActions?: ReactNode
  /**
   * The app is not connected to its service: the controls fade out and cannot be reached, keeping the row's height
   * (connecting-dots.css). `connectingNote` is said in their place.
   */
  connecting?: boolean
  connectingNote?: string | null
}

/** Voice chat's controls, which take the footer's place while it runs (pill plan 6.4). */
export interface ComposerVoiceBarProps {
  state: VoiceSessionState
  /** Loudness of the microphone, for the wave; null while muted. */
  levels: AudioLevels | null
  onMute: (muted: boolean) => void
  /** Starts or gives up a sample of the person's voice; absent when voices are not told apart. */
  onLearnVoice?: (on: boolean) => void
  /** Sends what was heard now, without waiting for the pause. */
  onSendNow: () => void
  onEnd: () => void
  /** Stops the spoken reply. The run goes on. */
  onInterrupt: () => void
}

const VOICE_STATE_TEXT: Record<VoiceSessionState, string> = {
  starting: 'Starting…',
  listening: 'Listening',
  hearing: 'Listening',
  thinking: 'Thinking…',
  speaking: 'Speaking',
  'needs-you': 'Needs you',
  learning: 'Say a few words…',
  muted: 'Muted',
  ended: 'Ended'
}

/** While the reply is spoken, the read-aloud wave in the accent; otherwise the microphone's wave. */
function VoiceBarWave({ state, levels }: { state: VoiceSessionState; levels: AudioLevels | null }) {
  const speakerLevels = useReadAloudStore((store) => (state === 'speaking' ? store.levels : null))
  return state === 'speaking'
    ? <SpeechWave levels={speakerLevels} className="composer-voice-speaking-wave" />
    : <SpeechHistoryWave levels={state === 'muted' ? null : levels} className="composer-recorder-wave" />
}

/** Wave, Mute, End and Send now. A click on the wave while the reply is spoken stops the voice, never the run. */
function ComposerVoiceBar({ bar, disabled }: { bar: ComposerVoiceBarProps; disabled: boolean }) {
  const { state } = bar
  const muted = state === 'muted'
  const status = (
    <>
      <span className="composer-recorder-label composer-voice-label">{VOICE_STATE_TEXT[state]}</span>
      <VoiceBarWave state={state} levels={bar.levels} />
    </>
  )
  return (
    <div className="composer-footer composer-recorder composer-voice-bar" data-voice-state={state}>
      {state === 'speaking' ? (
        <button
          type="button"
          className="composer-recorder-status composer-voice-status"
          title="Stop the voice"
          aria-label="Stop the voice"
          onMouseDown={(event) => event.preventDefault()}
          onClick={bar.onInterrupt}
        >
          {status}
        </button>
      ) : (
        <div className="composer-recorder-status composer-voice-status" role="status" aria-label={`Voice chat: ${VOICE_STATE_TEXT[state]}`}>
          {status}
        </div>
      )}
      <div className="composer-footer-right">
        <button
          type="button"
          className={`composer-icon-btn composer-voice-mute${muted ? ' active' : ''}`}
          title={muted ? 'Unmute' : 'Mute'}
          aria-label="Mute"
          aria-pressed={muted}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => bar.onMute(!muted)}
          disabled={disabled || state === 'starting'}
        >
          {muted ? <MicOff size={16} strokeWidth={2} /> : <Mic size={16} strokeWidth={2} />}
        </button>
        {bar.onLearnVoice && (
          <button
            type="button"
            className={`composer-icon-btn${state === 'learning' ? ' active' : ''}`}
            title={state === 'learning' ? 'Keep the voice from before' : 'Use my voice'}
            aria-label="Use my voice"
            aria-pressed={state === 'learning'}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => bar.onLearnVoice?.(state !== 'learning')}
            disabled={disabled || state === 'starting' || muted}
          >
            <User size={16} strokeWidth={2} />
          </button>
        )}
        <button
          type="button"
          className="composer-icon-btn composer-voice-end"
          title="End voice chat · Esc"
          aria-label="End voice chat"
          onMouseDown={(event) => event.preventDefault()}
          onClick={bar.onEnd}
        >
          <X size={16} strokeWidth={2} />
        </button>
        <button
          type="button"
          className={`composer-action-btn${state === 'hearing' ? ' composer-action-btn-active' : ''}`}
          title="Send now"
          aria-label="Send now"
          onMouseDown={(event) => event.preventDefault()}
          onClick={bar.onSendNow}
          disabled={disabled || state !== 'hearing'}
        >
          <ArrowUp size={16} strokeWidth={2} />
        </button>
      </div>
    </div>
  )
}

/** The permission chip and the model button with its picker. */
function ComposerRunControls({ run, permission }: { run: ComposerRunProps; permission?: ComposerPermissionProps }) {
  const {
    providers,
    selectedProviderId,
    selectedInstanceId,
    selectedModel,
    modelMenuOpen,
    onModelMenuOpenChange,
    onModelSelect,
    modelReadOnly = false,
    onOpenSettings,
    onConnectAi
  } = run
  const modelPickerRef = useRef<HTMLDivElement>(null)
  const modelButtonRef = useRef<HTMLButtonElement>(null)
  const modelMenuContentRef = useRef<HTMLDivElement>(null)
  // After closing, the picker stays a moment to fade out (none with motion off). Set while rendering, so
  // it never unmounts for a frame in between.
  const [modelMenuLeaving, setModelMenuLeaving] = useState(false)
  const [modelMenuWasOpen, setModelMenuWasOpen] = useState(modelMenuOpen)
  if (modelMenuWasOpen !== modelMenuOpen) {
    setModelMenuWasOpen(modelMenuOpen)
    setModelMenuLeaving(!modelMenuOpen && motionScale() > 0)
  }
  useEffect(() => {
    if (!modelMenuLeaving) return
    const timer = window.setTimeout(() => setModelMenuLeaving(false), scaleMotionMs(MODEL_PICKER_EXIT_MS))
    return () => window.clearTimeout(timer)
  }, [modelMenuLeaving])
  const handleMenuScroll = useMenuScrollFade()
  const namedParts = getGroupedModelButtonParts(selectedProviderId, selectedModel, providers, false, selectedInstanceId)
  const selectedModelId = modelIdWithEffort(selectedModel)
  const selectedProvider = providers.find((entry) => listingServes(entry, { instanceId: selectedInstanceId, llmProvider: selectedProviderId }))
  const selectedBadge = selectedProvider ? providerInstanceBadges(providers).get(listingKey(selectedProvider)) : undefined
  // With two accounts of the selected provider listed, the button names the one picked ("Antigravity 2").
  const selectedAccount = selectedProvider ? providerAccountName(selectedProvider, providers) : undefined
  const providerModels = selectedProvider?.models ?? []
  // A selected instance that needs a step (signed out, not found) says so on the model button.
  const providerAttention = selectedProvider?.status && selectedProvider.status.tone !== 'ready' ? selectedProvider.status : null
  // The permission mode belongs to the thread; what it can be depends on the agent serving the model.
  const permissionFor = (listing: ProviderWithStatus | undefined): PermissionControl | undefined =>
    permission && { ...permission, agent: listing?.label ?? 'The agent', caps: listing?.caps, limits: listing?.permissionLimits }
  const permissionControl = permissionFor(selectedProvider)
  const selection = { providerId: selectedProviderId, modelId: selectedModelId, models: providerModels }
  const levelText = runLevelText(selection)
  // A Fast (or faster) thread shows a lightning icon after the model name, in place of the name's "(fast)";
  // the label says the word.
  const fasterSpeed = runFasterSpeed(selection)
  const modelButtonParts = fasterSpeed ? [namedParts[0]!.replace(/\s*\((?:ultra)?fast\)$/i, ''), ...namedParts.slice(1)] : namedParts
  const modelButtonLabel = modelButtonParts.join(' · ')
  const buttonText = [modelButtonLabel, fasterSpeed, levelText].filter(Boolean).join(' ')
  const buttonLabelBase = `${modelReadOnly ? 'Assigned model' : 'Model'}: ${buttonText}`
  const buttonLabel = selectedAccount ? `${buttonLabelBase} · ${selectedAccount}` : buttonLabelBase
  const modelButtonTitle = providerAttention ? `${buttonLabelBase} · ${selectedProvider?.label}: ${providerAttention.headline}` : buttonLabel
  // An assigned model (a subagent's) cannot change: the button only names it.
  const pickerDisabled = modelReadOnly
  const closePicker = () => {
    onModelMenuOpenChange(false)
    modelButtonRef.current?.focus()
  }

  // The picker's run settings: the selected model's level and speed. A model click keeps the picker open for its
  // level; a level or speed closes it. The permission mode has its own chip beside the model button, so the
  // picker's footer holds only the speed.
  const runSettings = modelPickerRunSettings({ providers, onSelect: onModelSelect, onClose: closePicker })
  const emptyModelMenuOpen = !modelReadOnly && modelMenuOpen && providers.length === 0
  const addProviderRef = useRef<HTMLButtonElement>(null)
  const emptyModelMenuStyle = useFloatingPosition({
    open: emptyModelMenuOpen,
    anchorRef: modelButtonRef,
    contentRef: modelMenuContentRef,
    placement: 'above-start'
  })
  useLayoutEffect(() => {
    if (emptyModelMenuOpen && emptyModelMenuStyle.visibility === 'visible') {
      addProviderRef.current?.focus({ preventScroll: true })
    }
  }, [emptyModelMenuOpen, emptyModelMenuStyle.visibility])

  useEffect(() => {
    if (!modelMenuOpen) return
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (
        modelPickerRef.current?.contains(target) ||
        modelMenuContentRef.current?.contains(target)
      ) {
        return
      }
      onModelMenuOpenChange(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      onModelMenuOpenChange(false)
      modelButtonRef.current?.focus()
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [modelMenuOpen, onModelMenuOpenChange])

  const handleModelMenuToggle = () => {
    onModelMenuOpenChange(!modelMenuOpen)
  }

  return (
    <div className="composer-run-controls">
      {permissionControl ? <PermissionChip control={permissionControl} disabled={permission?.disabled} /> : null}
      {onConnectAi && !modelReadOnly ? (
        <button type="button" className="composer-model-btn" onClick={onConnectAi}>
          <span className="composer-model-btn-label"><span className="composer-model-btn-name">Connect an AI</span></span>
        </button>
      ) : <div className="composer-model-picker" ref={modelPickerRef}>
        {!modelReadOnly && (modelMenuOpen || modelMenuLeaving) && (
          <>
            {providers.length === 0 ? (modelMenuOpen &&
              <FloatingPortal>
                <div
                  ref={modelMenuContentRef}
                  className="composer-model-picker-shell composer-model-picker-shell-empty composer-model-picker-shell-floating"
                  role="dialog"
                  aria-label="Select model"
                  style={emptyModelMenuStyle}
                >
                  <div className="composer-model-menu scrollbar-ultra-thin">
                    <div className="composer-model-menu-empty">
                      <p>No providers connected.</p>
                      <button
                        ref={addProviderRef}
                        type="button"
                        className="composer-model-menu-settings"
                        onClick={() => {
                          onModelMenuOpenChange(false)
                          onOpenSettings()
                        }}
                      >
                        Add provider
                      </button>
                    </div>
                  </div>
                </div>
              </FloatingPortal>
            ) : (
              <ModelFamilyMenu
                providers={providers}
                selectedProviderId={selectedProviderId}
                selectedInstanceId={selectedInstanceId}
                selectedModelId={selectedModelId}
                onSelect={onModelSelect}
                onMenuScroll={handleMenuScroll}
                anchorRef={modelButtonRef}
                contentRef={modelMenuContentRef}
                closing={!modelMenuOpen}
                runSettings={runSettings}
              />
            )}
          </>
        )}
        <button
          ref={modelButtonRef}
          type="button"
          className={`composer-model-btn${modelMenuOpen ? ' open' : ''}`}
          aria-expanded={pickerDisabled ? undefined : modelMenuOpen}
          aria-haspopup={pickerDisabled ? undefined : providers.length === 0 ? 'dialog' : 'listbox'}
          aria-label={buttonLabel}
          title={modelButtonTitle}
          disabled={pickerDisabled}
          onClick={pickerDisabled ? undefined : handleModelMenuToggle}
        >
          {selectedProviderId ? (
            <ProviderIcon providerId={selectedProviderId} size={14} badge={selectedBadge} />
          ) : null}
          <span className="composer-model-btn-label">
            <span className="composer-model-btn-name">{modelButtonParts[0]}</span>
            {modelButtonParts.length > 1 ? ` · ${modelButtonParts.slice(1).join(' · ')}` : null}
            {fasterSpeed ? <Zap size={12} aria-hidden="true" className="composer-model-btn-speed" /> : null}
            {levelText ? <span className="composer-model-btn-level">{levelText}</span> : null}
            {selectedAccount ? <span className="composer-model-btn-account">{` · ${selectedAccount}`}</span> : null}
          </span>
          {providerAttention && (providerAttention.tone === 'warning' || providerAttention.tone === 'error') ? (
            <span className={`composer-model-btn-dot is-${providerAttention.tone}`} aria-label={providerAttention.headline} />
          ) : null}
        </button>
      </div>}
    </div>
  )
}

/**
 * The context ring and its popover, while the context's fill is known and the ring is turned on (Settings ›
 * Appearance › Composer), and left of it the Full/Compact chip once the prompt cache has gone cold. The chip
 * shows with the ring off too, and on a runtime that reports no context (an ACP agent, Cursor), sized by
 * Mousse's estimate of the history.
 */
function ComposerContextRing({ run, runActive }: { run: ComposerRunProps; runActive: boolean }) {
  const ringOn = useContextRingInComposer()
  const { providers, selectedProviderId, selectedInstanceId, contextUsage, contextOpen, onContextOpenChange, onCompactNow, compacting = false } = run
  const cache = contextUsage.promptCache
  const now = useMinuteClock(Boolean(cache), cache?.lastRequestAt)
  const contextBtnRef = useRef<HTMLButtonElement>(null)
  const selectedProvider = providers.find((entry) => listingServes(entry, { instanceId: selectedInstanceId, llmProvider: selectedProviderId }))
  // No ring while the context's fill is unknown: a new chat, a provider that reports none, no capacity.
  const contextShown = showsContextGauge(selectedProvider) && contextUsageKnown(contextUsage)
  // The popover goes with the ring, so it does not reopen by itself when the ring comes back.
  useEffect(() => {
    if (!(contextShown && ringOn) && contextOpen) onContextOpenChange(false)
  }, [contextShown, ringOn, contextOpen, onContextOpenChange])
  // The idle chip can use an estimate even when the runtime reports only total context occupancy.
  const estimatedHistory = contextUsage.historyEstimate !== undefined
  if (!contextShown && !estimatedHistory) return null
  const cacheState = cache ? promptCacheState(cache, now) : undefined
  const canCompact = Boolean(onCompactNow) && contextUsage.canCompact === true
  const chip = idleCompactionChip({ usage: contextUsage, now, canCompact, runActive, compacting })
  const history = historyTokens(contextUsage)
  const cacheLine: ContextCacheLine | undefined = cacheState && {
    text: promptCacheText(cacheState),
    tone: cacheState.kind === 'warm' ? 'warm' : cacheGoneCold(cacheState) ? 'cold' : 'unknown',
    ...(canCompact && !runActive && !compacting && suggestsCompaction(contextUsage, now) ? { onCompactNow } : {})
  }
  return (<>
    {chip && cache && cacheLine ? (
      <IdleCompactionChip
        state={chip}
        historyTokens={history}
        estimated={estimatedHistory}
        cacheText={cacheLine.text}
        costText={uncachedCostText(cache, history)}
        onCompact={() => onCompactNow?.()}
      />
    ) : null}
    {ringOn && contextShown ? (
      <div className="composer-context-anchor">
        <ContextUsageRing
          usage={contextUsage}
          onClick={() => onContextOpenChange(!contextOpen)}
          active={contextOpen}
          ref={contextBtnRef}
        />
        <ContextUsagePopover
          open={contextOpen}
          onClose={() => onContextOpenChange(false)}
          usage={contextUsage}
          providerId={selectedProviderId}
          anchorRef={contextBtnRef}
          cache={cacheLine}
        />
      </div>
    ) : null}
  </>)
}

export function ComposerFooter({
  run,
  onAttachClick,
  loading = false,
  stoppable = loading,
  stopping = false,
  disabled = false,
  canSend = false,
  isRecording = false,
  recordingPending = false,
  transcribing = false,
  onSend,
  onStop,
  onStartRecording,
  onStopRecording,
  onCancelRecording,
  recordingDuration = 0,
  recordingLevels = null,
  onStartVoiceChat,
  voiceBar,
  allowAttachWhileLoading = false,
  permission,
  sendLabel,
  sendBlocked = null,
  extraActions,
  sendMode,
  connecting = false,
  connectingNote = null
}: ComposerFooterProps) {
  const bindings = useCommandBindings()
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''
  const stopBinding = bindings['run.stop']
  const stopTitle = stopBinding ? `Stop · ${formatBinding(stopBinding, platform)}` : 'Stop'
  const enterKey = formatBinding('Enter', platform)
  const steerKey = formatBinding(STEER_BINDING, platform)
  // In Steer mode the send button steers, as Enter does.
  const steers = sendMode?.mode === 'steer'
  const runningTitle = steers ? `Send now, into this reply · ${enterKey}\nSend after this reply · ${steerKey}` : `Send after this reply · ${enterKey}\nSend now, into this reply · ${steerKey}`
  const switchBinding = bindings['composer.switchSendMode']
  const dictateBinding = bindings['composer.dictate']
  const modeTitle = [
    steers ? 'Steer: messages go into this reply now' : 'Queue: messages wait for this reply to end',
    `${steerKey} does the other`,
    ...(switchBinding ? [`${formatBinding(switchBinding, platform)} switches`] : [])
  ].join(' · ')

  const handleActionClick = () => {
    if (canSend) onSend?.()
  }
  // The send slot is Send, Queue, Stop or Stop recording. While a run goes and the box has text, Stop
  // sits left of it, so Queue and Stop are both one click and the slot never moves.
  const stopInSlot = stoppable && !canSend && !sendBlocked
  // With nothing to send and no run, Voice chat takes the disabled Send's place. Typing brings Send back.
  const voiceInSlot = Boolean(onStartVoiceChat) && !canSend && !loading && !stoppable && !sendBlocked
  const stopButton = (className: string) => (
    <button
      type="button"
      className={className}
      title={stopping ? 'Stopping…' : stopTitle}
      aria-label={stopping ? 'Stopping run' : 'Stop run'}
      aria-busy={stopping}
      onClick={onStop}
      disabled={disabled || stopping}
    >
      <Square size={14} strokeWidth={2} fill="currentColor" />
      {stopping && <Turning className="composer-stop-ring icon-spin" />}
    </button>
  )

  if (voiceBar) return <ComposerVoiceBar bar={voiceBar} disabled={disabled} />

  // While recording, the footer is the recorder: the time and the wave, then Cancel and Done. While the
  // recording turns into text it says so in the same place, so the box above never moves.
  if (isRecording || transcribing) {
    return (
      <div className="composer-footer composer-recorder">
        {isRecording ? (
          <div className="composer-recorder-status" role="group" aria-label="Recording">
            <span className="composer-recorder-dot" aria-hidden="true" />
            <span className="composer-recorder-time">{formatRecordingTime(recordingDuration)}</span>
            <SpeechHistoryWave levels={recordingLevels} className="composer-recorder-wave" />
          </div>
        ) : (
          <div className="composer-recorder-status" role="status">
            <Loader2 size={14} strokeWidth={2} className="composer-transcribing-spin" />
            <span className="composer-recorder-label">Transcribing…</span>
          </div>
        )}
        <div className="composer-footer-right">
          <button
            type="button"
            className="composer-icon-btn composer-recorder-cancel"
            title="Cancel · discard the recording"
            aria-label="Cancel recording"
            // The box keeps focus and its selection, where Done puts the text.
            onMouseDown={(event) => event.preventDefault()}
            onClick={onCancelRecording}
            disabled={!isRecording || !onCancelRecording}
          >
            <X size={16} strokeWidth={2} />
          </button>
          <button
            type="button"
            className="composer-action-btn composer-recorder-done"
            title={shortcutTitle('Done · insert the text', dictateBinding, platform)}
            aria-label="Finish recording"
            onMouseDown={(event) => event.preventDefault()}
            onClick={onStopRecording}
            disabled={!isRecording}
          >
            <Check size={16} strokeWidth={2.2} />
          </button>
        </div>
      </div>
    )
  }

  // While connecting the controls stay laid out, so the row keeps its height, but are hidden and out of reach.
  const away = connecting ? { inert: true, 'aria-hidden': true } as const : {}
  return (
    <div className="composer-footer" data-connecting={connecting ? '' : undefined}>
      {connecting && connectingNote ? <span className="composer-connecting-note" role="status">{connectingNote}</span> : null}
      <div className="composer-footer-left" {...away}>
        {run ? <ComposerRunControls run={run} permission={permission} /> : null}
      </div>

      <div className="composer-footer-right" {...away}>
        {run && !run.contextHidden ? <ComposerContextRing run={run} runActive={run.workInProgress ?? stoppable} /> : null}

        {extraActions}

        {onAttachClick && <button
          type="button"
          className="composer-icon-btn"
          title="Attach files"
          aria-label="Attach files"
          onClick={onAttachClick}
          disabled={disabled || (loading && !allowAttachWhileLoading)}
        >
          <Paperclip size={16} strokeWidth={2} />
        </button>}

        {/* Offered while a run goes too, so a message to steer or queue can be dictated. */}
        {onStartRecording ? (
          <button
            type="button"
            className="composer-icon-btn composer-dictate-btn"
            title={shortcutTitle('Dictate', dictateBinding, platform)}
            aria-label="Dictate"
            aria-busy={recordingPending}
            // The box keeps focus, so its selection stays highlighted while recording.
            onMouseDown={(event) => event.preventDefault()}
            onClick={onStartRecording}
            disabled={disabled || recordingPending}
          >
            <Mic size={16} strokeWidth={2} />
          </button>
        ) : null}

        {stoppable && canSend ? stopButton('composer-icon-btn composer-stop-btn') : null}

        {sendMode ? (
          <button
            type="button"
            className={`composer-icon-btn composer-send-mode-btn${steers ? ' is-steer' : ''}`}
            title={modeTitle}
            aria-label={steers ? 'Send mode: Steer' : 'Send mode: Queue'}
            // Switching keeps the caret in the box, so the next Enter sends from there. It never sends.
            onMouseDown={(event) => event.preventDefault()}
            onClick={sendMode.onSwitch}
            disabled={disabled}
          >
            {steers ? <ArrowTurnForward size={16} strokeWidth={2} /> : <Layers size={16} strokeWidth={2} />}
          </button>
        ) : null}

        {stopInSlot ? (
          stopButton('composer-action-btn composer-action-btn-stop')
        ) : voiceInSlot ? (
          <button
            type="button"
            className="composer-action-btn composer-voice-btn"
            title="Voice chat"
            aria-label="Voice chat"
            onClick={onStartVoiceChat}
            disabled={disabled}
          >
            <AudioWave size={16} strokeWidth={2} />
          </button>
        ) : (
          <button
            type="button"
            className={`composer-action-btn${canSend ? ' composer-action-btn-active' : ''}`}
            title={sendBlocked ?? sendLabel ?? (loading ? runningTitle : 'Send')}
            aria-label={sendLabel ?? (loading ? (steers ? 'Steer message' : 'Queue message') : 'Send message')}
            onClick={handleActionClick}
            disabled={disabled || !canSend}
          >
            <ArrowUp size={16} strokeWidth={2} />
          </button>
        )}
      </div>
    </div>
  )
}

/** 0:07, 1:23, 12:05: minutes and seconds of a recording. */
export function formatRecordingTime(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}
