import { create } from 'zustand'
import type { AudioLevels } from '../speech/audioLevels'
import type { VoiceSession, VoiceSessionSnapshot } from '../voice/VoiceSession'
import { meetingHoldsPill } from './pillMeeting'
import { usePillStore } from './pillStore'
import { endQuickChatVoice, startQuickChatVoice, useQuickChatStore } from './quickChatStore'

/** Why voice chat stopped or could not start, shown beside the bead until dismissed. */
export interface PillVoiceNotice {
  text: string
  /** The fix is in the main window (Settings › Speech): the notice offers Open Mousse. */
  openMousse?: boolean
}

export interface PillVoiceState {
  /** What the running voice chat shows; null when none runs. */
  snapshot: VoiceSessionSnapshot | null
  /** The loudness of the reply being spoken, for the read-aloud wave; null when none runs. */
  speakerLevels: AudioLevels | null
  notice: PillVoiceNotice | null
}

export const usePillVoiceStore = create<PillVoiceState>()(() => ({ snapshot: null, speakerLevels: null, notice: null }))

/** Resets voice chat, for tests. */
export function resetPillVoice(): void {
  endPillVoice()
  usePillVoiceStore.setState({ snapshot: null, speakerLevels: null, notice: null })
}

let session: VoiceSession | null = null
/** Stops following the read-aloud levels of the running voice chat. */
let stopSpeakerLevels: (() => void) | undefined
/** Bumped by every start and end: a start that finishes loading after an end, or after a newer start, does nothing. */
let generation = 0
let ending = false

const MISSING_MODEL_TEXT = {
  dictation: 'Voice chat needs a dictation model. Choose one in Mousse under Settings › Speech.',
  'read aloud': 'Voice chat needs a read aloud voice. Choose one in Mousse under Settings › Speech.'
} as const

/**
 * Starts voice chat in the pill (its hover button or the shortcut): the pill shows the voice bar, and what is said goes
 * to a Quick chat thread, made by the first spoken message. It never takes focus (rule 10): there is nothing to type.
 * The voice session's code and the speech models load now, not before (rule 11).
 */
export function startPillVoice(): void {
  if (usePillVoiceStore.getState().snapshot) return
  // A hidden pill could not show the microphone it opens (rule 8). Main shows the pill only for its own shortcut, so the
  // voice chat shortcut does nothing while the pill is hidden.
  if (document.visibilityState !== 'visible') return
  // One microphone use at a time (rule 7): a meeting recording says so, and voice chat does not start.
  if (meetingHoldsPill('voice chat')) return
  const mine = ++generation
  usePillVoiceStore.setState({ snapshot: { state: 'starting', partial: '', levels: null }, notice: null })
  startQuickChatVoice()
  usePillStore.getState().setMode('voice')
  void (async () => {
    let runtime: typeof import('./pillVoiceRuntime')
    let settings: Awaited<ReturnType<typeof window.mousse.settings.get>> | undefined
    try {
      ;[runtime, settings] = await Promise.all([
        import('./pillVoiceRuntime'),
        window.mousse.settings.get().catch(() => undefined)
      ])
    } catch {
      if (mine === generation) stopWith({ text: 'Voice chat could not start.' })
      return
    }
    try {
      if (mine !== generation) return
      await runtime.readBoundProfile()
      if (mine !== generation) return
      const missing = runtime.missingSpeechModel()
      if (missing) {
        stopWith({ text: MISSING_MODEL_TEXT[missing], openMousse: true })
        return
      }
      const created: VoiceSession = runtime.createPillVoiceSession(settings?.pill?.voice, (next) => {
        if (session !== created) return
        if (next.state !== 'ended') {
          usePillVoiceStore.setState({ snapshot: next })
          return
        }
        // The session ended itself: the microphone was refused or is held by another use, or capture failed.
        session = null
        stopWith(next.error ? { text: next.error } : null)
      })
      session = created
      stopSpeakerLevels = runtime.watchSpeakerLevels((speakerLevels) => usePillVoiceStore.setState({ speakerLevels }))
      await created.start()
    } catch (error) {
      if (mine === generation) stopWith({ text: runtime.errorText(error) || 'Voice chat could not start.' })
    }
  })()
}

/** Voice chat stopped by itself: the pill goes back to rest, saying why when there is a reason. */
function stopWith(notice: PillVoiceNotice | null): void {
  endPillVoice()
  usePillVoiceStore.setState({ notice })
}

/**
 * Ends voice chat (End, Esc, the shortcut again, the face, a hidden pill): the microphone is released and the pill goes
 * back to rest. Nothing is left but the conversation (rule 6).
 */
export function endPillVoice(): void {
  if (ending) return
  ending = true
  try {
    generation += 1
    const running = session
    session = null
    stopSpeakerLevels?.()
    stopSpeakerLevels = undefined
    usePillVoiceStore.setState({ snapshot: null, speakerLevels: null, notice: null })
    running?.end()
    endQuickChatVoice()
    if (usePillStore.getState().mode === 'voice') usePillStore.getState().setMode('rest')
  } finally {
    ending = false
  }
}

/** The voice chat shortcut: starts voice chat, or ends the one running. */
export function togglePillVoice(): void {
  if (usePillVoiceStore.getState().snapshot) endPillVoice()
  else startPillVoice()
}

export function mutePillVoice(muted: boolean): void {
  session?.setMuted(muted)
}

/** Sends what was heard now, without waiting for the pause. */
export function sendPillVoiceNow(): void {
  session?.sendNow()
}

/** Stops the spoken reply. The run goes on. */
export function interruptPillVoice(): void {
  session?.interrupt()
}

export function dismissPillVoiceNotice(): void {
  usePillVoiceStore.setState({ notice: null })
}

/**
 * Connects voice chat: the `voice-chat` action (the global shortcut and `mousse --pill=voice-chat`) starts or ends it.
 * It ends when the pill hides (the `toggle-pill` shortcut, or the window hidden), when Quick chat's composer opens or
 * the pill's bot changes, and when the pill stops. Returns a stop function.
 */
export function startPillVoiceChat(): () => void {
  const running = () => usePillVoiceStore.getState().snapshot !== null
  const onVisibility = () => {
    if (document.visibilityState === 'hidden' && running()) endPillVoice()
  }
  document.addEventListener('visibilitychange', onVisibility)
  const stops = [
    window.mousse.pill.onAction((action) => {
      if (action === 'voice-chat') togglePillVoice()
      else if (action === 'toggle-pill' && running()) endPillVoice()
    }),
    // Quick chat let go of voice chat: the composer opened, or the pill's bot changed.
    useQuickChatStore.subscribe((state, previous) => {
      if (previous.voice && !state.voice && running()) endPillVoice()
    }),
    usePillStore.subscribe((state, previous) => {
      if (previous.mode === 'voice' && state.mode !== 'voice' && running()) endPillVoice()
      // Another mode takes the place of a notice beside the bead.
      if (state.mode !== 'rest' && state.mode !== 'voice' && usePillVoiceStore.getState().notice) dismissPillVoiceNotice()
    }),
    () => document.removeEventListener('visibilitychange', onVisibility),
    () => endPillVoice()
  ]
  return () => {
    for (const stop of stops) stop()
  }
}
