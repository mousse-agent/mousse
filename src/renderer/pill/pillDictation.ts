import { create } from 'zustand'
import type { KeyFailure, PasteResult } from '../../shared/pillTextDelivery'
import type { LiveWords } from '../dictation/liveWords'
import { findWords, hearAgain, MissingSpeech } from '../dictation/missingSpeech'
import type { AudioLevels } from '../speech/audioLevels'
import type { DictationCapture } from './pillDictationRuntime'
import { meetingHoldsPill } from './pillMeeting'
import { usePillStore } from './pillStore'
import { onPillHidden, pillShown } from './pillVisibility'
import { closeQuickChat } from './quickChatStore'

/**
 * Dictation in the pill (`docs/plans/pill.md`, "Dictation into another app"): the shortcut, or the hover button,
 * records with the dictation engine and model the composer uses; Done or the shortcut again types the text into the
 * app in front. The pill never takes focus for it (rule 10).
 */

/**
 * - `starting`: the model is being read and the microphone claimed and opened.
 * - `recording`: the microphone is open; the recorder shows the red dot, the time and the wave (rule 8).
 * - `transcribing`: the recording is turning into text.
 * - `typing`: main is putting the text into the app in front. It cannot be called back from here.
 */
export type PillDictationPhase = 'starting' | 'recording' | 'transcribing' | 'typing'

/** What the toast beside the bead says once dictation ends. */
export type PillDictationToast =
  | { kind: 'typed'; text: string; undo: 'ready' | 'busy' | 'refused' }
  | { kind: 'copied'; text: string; reason: KeyFailure['reason']; openSettings: boolean }
  /** Neither typed nor on the clipboard: the text is in `kept` (rule 9). */
  | { kind: 'failed' }
  /** The pill was hidden or taken by another mode after Done: the text is in `kept`, not typed (rule 9). */
  | { kind: 'interrupted' }
  | { kind: 'nothing' }
  /** Dictation could not start or could not turn the recording into text. */
  | { kind: 'error'; text: string; openMousse?: boolean }

export interface PillDictationState {
  phase: PillDictationPhase | null
  /** When recording began, for the time. */
  startedAt: number
  levels: AudioLevels | null
  /** All the words of the latest recording so far, while a local model listens. */
  words: LiveWords | null
  toast: PillDictationToast | null
  /**
   * Dictated text that was neither typed nor copied. The toast shows it with Copy until × (rule 9): a later dictation
   * or another toast adds to it, never replaces it.
   */
  kept: string | null
  /** Recordings of dictation and voice chat with a part that could not be heard, until it is heard or ×. */
  missing: readonly MissingSpeech[]
  /** That part is being tried again. */
  hearing: boolean
}

const IDLE: PillDictationState = { phase: null, startedAt: 0, levels: null, words: null, toast: null, kept: null, missing: [], hearing: false }

export const usePillDictationStore = create<PillDictationState>()(() => IDLE)

/** Holds `text` with any text already kept, `instead` of part of it that is still there. */
function keep(text: string, instead?: string): void {
  const { kept } = usePillDictationStore.getState()
  const place = kept && findWords(kept, instead)
  set({ kept: place ? kept.slice(0, place.start) + text + kept.slice(place.end) : kept ? `${kept}\n\n${text}` : text })
}

/** Holds what was heard of a recording, and the rest of its sound for Retry. */
export function keepMissing(speech: MissingSpeech): void {
  if (speech.heard) keep(speech.heard)
  set({ missing: [...usePillDictationStore.getState().missing, speech] })
}

/** Retry: the whole text takes the place of what was heard before. */
export async function hearMissingPillDictation(): Promise<void> {
  const { missing, hearing } = usePillDictationStore.getState()
  if (hearing) return
  set({ hearing: true })
  for (const speech of missing) {
    const { text, still } = await hearAgain(speech)
    const { missing: now } = usePillDictationStore.getState()
    // × let it go meanwhile.
    if (!now.includes(speech)) continue
    if (text !== speech.heard) keep(text, speech.heard)
    set({ missing: now.flatMap((other) => other !== speech ? [other] : still ? [still] : []) })
  }
  set({ hearing: false })
}

export const NO_MODEL_TEXT = 'Dictation needs a dictation model. Choose one in Mousse under Settings › Speech.'

type Runtime = typeof import('./pillDictationRuntime')

let runtime: Runtime | null = null
let capture: DictationCapture | null = null
/** Bumped by every start and cancel: a start that finishes after either does nothing. */
let generation = 0

/**
 * A recording past Done. Only an explicit Cancel drops its text (`cancelled`). Anything else that ends dictation while
 * it is transcribing lets it finish (`interrupted`): its text is kept for Copy instead of typed, because the app the
 * person meant may no longer be in front (rule 9).
 */
interface Finishing {
  cancelled: boolean
  interrupted: boolean
  /** The recording, still open through the tail after the stop; a Cancel stops it and releases the microphone at once. */
  capture: DictationCapture
}

let finishing: Finishing | null = null

const set = (patch: Partial<PillDictationState>) => usePillDictationStore.setState(patch)
const phase = () => usePillDictationStore.getState().phase

/** Back to rest, saying how it ended. Whatever is still open is let go. */
function endWith(toast: PillDictationToast | null): void {
  const open = capture
  capture = null
  open?.cancel()
  set({ phase: null, levels: null, toast })
  if (usePillStore.getState().mode === 'dictation') usePillStore.getState().setMode('rest')
}

/**
 * Starts dictation. A hidden pill never records: it could not show the microphone it opens (rule 8). The engine, the
 * model and the microphone load now, not before (rule 11). Another use holding the microphone is named (rule 7).
 */
export function startPillDictation(): void {
  if (phase() !== null) return
  if (!pillShown()) return
  // A meeting recording keeps the pill and the microphone until it stops (rules 7 and 8): the pill says so.
  if (meetingHoldsPill('dictation')) return
  const mine = ++generation
  set({ phase: 'starting', levels: null, words: null, toast: null })
  void (async () => {
    try {
      runtime ??= await import('./pillDictationRuntime')
    } catch {
      if (mine === generation) endWith({ kind: 'error', text: 'Dictation could not start.' })
      return
    }
    const loaded = runtime
    let release: (() => void) | undefined
    try {
      await loaded.readBoundProfile()
      if (mine !== generation) return
      const selection = loaded.dictationModel()
      if (!selection) {
        endWith({ kind: 'error', text: NO_MODEL_TEXT, openMousse: true })
        return
      }
      release = await loaded.claimDictationMicrophone()
      if (mine !== generation) {
        release()
        return
      }
      // The recorder takes the pill's place. An open Quick chat closes, which gives focus back to the app in front.
      if (usePillStore.getState().mode === 'quickChat') closeQuickChat()
      usePillStore.getState().setMode('dictation')
      const owned = release
      release = undefined
      const opened = await loaded.openDictationCapture(selection, owned, (words) => {
        if (mine === generation) set({ words })
      })
      if (mine !== generation) {
        opened.cancel()
        return
      }
      capture = opened
      set({ phase: 'recording', startedAt: Date.now(), levels: opened.levels })
    } catch (error) {
      release?.()
      if (mine === generation) endWith({ kind: 'error', text: loaded.microphoneErrorText(error) })
    }
  })()
}

/** Done, or the shortcut again: the recording turns into text, which goes to the app in front. */
export function finishPillDictation(): void {
  const running = capture
  if (!running || phase() !== 'recording' || !runtime) return
  const loaded = runtime
  capture = null
  const job: Finishing = { cancelled: false, interrupted: false, capture: running }
  finishing = job
  set({ phase: 'transcribing', levels: null })
  void (async () => {
    let text: string
    try {
      text = (await running.finish()).trim()
    } catch (error) {
      if (finishing === job) finishing = null
      if (job.cancelled) return
      const missing = error instanceof MissingSpeech
      if (missing) keepMissing(error)
      if (!job.interrupted) endWith(missing ? null : { kind: 'error', text: loaded.transcriptionErrorText(error) })
      return
    }
    if (finishing === job) finishing = null
    if (job.cancelled) return
    if (job.interrupted) {
      if (text) {
        keep(text)
        set({ toast: { kind: 'interrupted' } })
      }
      return
    }
    if (!text) {
      endWith({ kind: 'nothing' })
      return
    }
    set({ phase: 'typing' })
    let result: PasteResult
    try {
      result = await window.mousse.pill.deliverText(text)
    } catch (error) {
      console.error('The pill could not type the dictated text:', error)
      result = { status: 'failed', reason: 'clipboard-write-failed', text }
    }
    if (result.status === 'failed') keep(result.text || text)
    endWith(toastOf(result))
  })()
}

/** What the toast says for a delivery. Text that was neither typed nor copied is kept beside it (rule 9). */
export function toastOf(result: PasteResult): PillDictationToast {
  switch (result.status) {
    case 'empty':
      return { kind: 'nothing' }
    case 'sent':
      return { kind: 'typed', text: result.text, undo: 'ready' }
    case 'copied':
      return { kind: 'copied', text: result.text, reason: result.reason, openSettings: result.reason === 'accessibility' && Boolean(result.openSettings) }
    case 'failed':
      return { kind: 'failed' }
  }
}

/** Cancel: nothing is typed and the microphone is let go. Text already on its way to the app cannot be called back. */
export function cancelPillDictation(): void {
  const current = phase()
  if (current === null || current === 'typing') return
  generation += 1
  if (finishing) {
    finishing.cancelled = true
    finishing.capture.cancel()
  }
  finishing = null
  endWith(null)
}

/**
 * Dictation ends without being asked to (the pill hidden, another mode, the page going away). A recording not yet done
 * is dropped as by Cancel; one past Done goes on transcribing and its text is kept for Copy, not typed.
 */
function interruptPillDictation(): void {
  if (phase() !== 'transcribing' || !finishing) {
    cancelPillDictation()
    return
  }
  finishing.interrupted = true
  finishing = null
  endWith(null)
}

/** The dictation shortcut: starts dictation, finishes the recording, or cancels one still starting. */
export function togglePillDictation(): void {
  const current = phase()
  if (current === null) startPillDictation()
  else if (current === 'recording') finishPillDictation()
  else if (current === 'starting') cancelPillDictation()
}

/** Undo in the "Typed" toast: main presses Undo in the app the text went to. */
export async function undoPillDictation(): Promise<void> {
  const toast = usePillDictationStore.getState().toast
  if (toast?.kind !== 'typed' || toast.undo !== 'ready') return
  set({ toast: { ...toast, undo: 'busy' } })
  let undone = false
  try {
    undone = (await window.mousse.pill.undoDelivery()).status === 'sent'
  } catch (error) {
    console.error('The pill could not undo the dictated text:', error)
  }
  if (usePillDictationStore.getState().toast?.kind !== 'typed') return
  set({ toast: undone ? null : { ...toast, undo: 'refused' } })
}

/** × on the toast: it goes, with any text and sound it kept. */
export function dismissPillDictationToast(): void {
  set({ toast: null, kept: null, missing: [] })
}

/** The toast's own line goes (it timed out, or another mode took the pill); kept text stays until ×. */
export function clearPillDictationToast(): void {
  set({ toast: null })
}

/** Resets dictation, for tests. */
export function resetPillDictation(): void {
  generation += 1
  if (finishing) {
    finishing.cancelled = true
    finishing.capture.cancel()
  }
  finishing = null
  capture?.cancel()
  capture = null
  usePillDictationStore.setState(IDLE)
}

/**
 * Connects dictation: the `dictate` action (the global shortcut and `mousse --pill=dictate`) starts or finishes it.
 * Hiding the pill (its shortcut, or the window hidden), another mode taking the pill's place, the page going away and
 * the pill stopping each end it, which lets the microphone go; past Done, the text is kept for Copy. Returns a stop
 * function.
 */
export function connectPillDictation(): () => void {
  const running = () => phase() !== null
  // Not for the blink of Quick chat giving focus back as dictation starts from its composer.
  const stopHidden = onPillHidden(interruptPillDictation, running)
  const onPageHide = () => interruptPillDictation()
  window.addEventListener('pagehide', onPageHide)
  const stops = [
    window.mousse.pill.onAction((action) => {
      if (action === 'dictate') togglePillDictation()
      else if (action === 'toggle-pill' && running()) interruptPillDictation()
    }),
    usePillStore.subscribe((state, previous) => {
      if (previous.mode === 'dictation' && state.mode !== 'dictation' && running()) interruptPillDictation()
      // Another mode takes the pill, or ends: what the toast said is over, and Undo with it. Kept text stays (rule 9).
      const handover = state.mode !== previous.mode && state.mode !== 'dictation' && previous.mode !== 'dictation'
      if (handover && usePillDictationStore.getState().toast) clearPillDictationToast()
    }),
    stopHidden,
    () => window.removeEventListener('pagehide', onPageHide),
    () => interruptPillDictation()
  ]
  return () => {
    for (const stop of stops) stop()
  }
}
