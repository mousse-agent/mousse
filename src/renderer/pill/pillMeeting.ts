import { create } from 'zustand'
import type { MeetingRecord, MeetingSource } from '../../mms/meetings/types'
import type { DictationSelection } from '../../shared/dictation'
import type { SystemAudioAvailability } from '../../shared/pill'
import type { MeetingRecorder, MeetingRecorderSnapshot } from '../meeting/meetingRecorder'
import type { MeetingSpeechPlace } from './pillMeetingRuntime'
import { MEETING_CARD_FALLBACK_HEIGHT } from './pillLayout'
import { usePillStore } from './pillStore'
import { closeQuickChat } from './quickChatStore'

/**
 * Meeting notes in the pill:
 * - `card`: the start card. Nothing records (rule 8).
 * - `starting`: Start was pressed; the recorder claims the microphone and opens its sources.
 * - `recording`, `paused`: the recording bar with the time, Pause or Resume, and Stop.
 * - `transcribing`: Stop was pressed; the rest is turned into text, then the notes thread is made.
 */
export type PillMeetingPhase = 'card' | 'starting' | 'recording' | 'paused' | 'transcribing'

export interface PillMeetingCard {
  /** The card's facts are still being read. */
  loading: boolean
  /** Where speech is turned into text; null when no dictation model is chosen. */
  speech: MeetingSpeechPlace | null
  computerAudio: SystemAudioAvailability | null
  /** Computer audio is to be recorded as well as the microphone. */
  includeComputerAudio: boolean
  /** Why the last Start failed, or why the card could not be read. */
  error: string | null
}

/** One notice beside the pill at a time. */
export type PillMeetingNotice =
  | { kind: 'error'; text: string }
  | { kind: 'ready'; threadId: string }
  /** A recording that stopped early: its transcript is kept, and notes can be made from it. */
  | { kind: 'interrupted'; profileId: string; meetingId: string; text?: string; busy?: boolean }

export interface PillMeetingState {
  phase: PillMeetingPhase | null
  card: PillMeetingCard | null
  /** Recorded time before the current stretch, and when the current stretch began (null while not recording). */
  elapsedMs: number
  runningSince: number | null
  progress: { completed: number; total: number }
  notice: PillMeetingNotice | null
}

const IDLE: Pick<PillMeetingState, 'phase' | 'card' | 'elapsedMs' | 'runningSince' | 'progress'> = {
  phase: null,
  card: null,
  elapsedMs: 0,
  runningSince: null,
  progress: { completed: 0, total: 0 }
}

export const usePillMeetingStore = create<PillMeetingState>()(() => ({ ...IDLE, notice: null }))

const get = () => usePillMeetingStore.getState()
const set = (patch: Partial<PillMeetingState>) => usePillMeetingStore.setState(patch)
const runtime = () => import('./pillMeetingRuntime')

let recorder: MeetingRecorder | null = null
/** Bumped when the card opens or closes and when a recording starts: late answers for an older one do nothing. */
let generation = 0
let profileId: string | null = null
let selection: DictationSelection | null = null
/** The last "computer audio stopped" reason shown, so each one shows once. */
let computerAudioReason: string | undefined

/** A recording is under way (from Start until its notes are made or it stops): the pill shows it and nothing else. */
export function meetingRecording(): boolean {
  const { phase } = get()
  return phase !== null && phase !== 'card'
}

/**
 * Quick chat and voice chat call this before they open. While a meeting records, the pill shows the recording and
 * nothing else (rule 8), and a second microphone use is refused (rule 7): the pill says so and nothing opens.
 */
export function meetingHoldsPill(what: string): boolean {
  if (!meetingRecording()) return false
  set({ notice: { kind: 'error', text: `Stop the meeting recording to use ${what}.` } })
  return true
}

/** Shows an error beside the pill until it is dismissed or replaced. */
export function showMeetingError(text: string): void {
  set({ notice: { kind: 'error', text } })
}

/**
 * Opens the start card (More › Meeting notes…, or its shortcut). It reads what will be recorded, where speech is
 * turned into text, and whether computer audio can be captured. It opens no microphone and starts nothing.
 */
export function openMeetingCard(): void {
  if (get().phase) return
  const mode = usePillStore.getState().mode
  const holder = mode === 'voice' ? 'Voice chat' : mode === 'dictation' ? 'Dictation' : null
  if (holder) {
    showMeetingError(`${holder} is using the microphone. End it to record a meeting.`)
    return
  }
  // The card takes the pill's place. An open Quick chat closes, which gives typing focus back to the app in front, as
  // dictation does; its conversation stays in its thread.
  if (mode === 'quickChat') closeQuickChat()
  const mine = ++generation
  set({
    ...IDLE,
    phase: 'card',
    card: { loading: true, speech: null, computerAudio: null, includeComputerAudio: false, error: null },
    notice: null
  })
  usePillStore.getState().setPanel({ cardHeight: MEETING_CARD_FALLBACK_HEIGHT })
  usePillStore.getState().setMode('meeting')
  void (async () => {
    try {
      const { readStartFacts, speechPlaceOf } = await runtime()
      const facts = await readStartFacts()
      if (mine !== generation) return
      profileId = facts.profileId
      selection = facts.selection
      set({
        card: {
          loading: false,
          speech: facts.selection ? speechPlaceOf(facts.selection) : null,
          computerAudio: facts.computerAudio,
          includeComputerAudio: facts.computerAudio.available && facts.wantsComputerAudio,
          error: null
        }
      })
    } catch (error) {
      console.error('The meeting start card could not be read:', error)
      if (mine === generation) patchCard({ loading: false, error: 'Meeting notes could not open. Try again.' })
    }
  })()
}

function patchCard(patch: Partial<PillMeetingCard>): void {
  const { card } = get()
  if (card) set({ card: { ...card, ...patch } })
}

/** Cancel, Esc, or another mode taking the pill's place. Nothing was recorded. */
export function closeMeetingCard(): void {
  if (get().phase !== 'card') return
  generation += 1
  set({ ...IDLE })
  if (usePillStore.getState().mode === 'meeting') usePillStore.getState().setMode('rest')
}

/** The card's switch: record computer audio too, or the microphone only. */
export function setMeetingComputerAudio(on: boolean): void {
  const { card } = get()
  if (card?.computerAudio?.available) patchCard({ includeComputerAudio: on })
}

/** Start: the only way a meeting begins recording (rule 8). */
export function startMeeting(): void {
  const { phase, card } = get()
  if (phase !== 'card' || !card || card.loading || !card.speech || !selection || !profileId) return
  const mine = ++generation
  const sources: MeetingSource[] = card.includeComputerAudio ? ['microphone', 'computerAudio'] : ['microphone']
  computerAudioReason = undefined
  set({ phase: 'starting', card: { ...card, error: null } })
  void (async () => {
    const loaded = await runtime()
    try {
      const started = await loaded.startRecorder({
        profileId: profileId!,
        selection: selection!,
        sources,
        onChange: (snapshot) => { if (mine === generation) onSnapshot(snapshot) }
      })
      if (mine !== generation) {
        void started.cancel()
        return
      }
      recorder = started
      onSnapshot(started.snapshot)
    } catch (error) {
      if (mine !== generation) return
      backToCard(card, loaded.startErrorText(error), sources.includes('computerAudio'))
    }
  })()
}

/**
 * Start failed: the card shows why and asks again. When computer audio was confirmed, it is checked again first, so
 * a source that went away is offered again as it now is.
 */
function backToCard(card: PillMeetingCard, error: string, recheckComputerAudio: boolean): void {
  recorder = null
  usePillStore.getState().setSigns({ recording: false })
  set({ ...IDLE, phase: 'card', card: { ...card, error, loading: recheckComputerAudio } })
  if (!usePillStore.getState().panel.cardHeight) usePillStore.getState().setPanel({ cardHeight: MEETING_CARD_FALLBACK_HEIGHT })
  if (usePillStore.getState().mode !== 'meeting') usePillStore.getState().setMode('meeting')
  if (!recheckComputerAudio) return
  const mine = generation
  void runtime().then((loaded) => loaded.readComputerAudio()).catch((): SystemAudioAvailability => (
    { available: false, reason: 'Could not check for a computer audio output.' }
  )).then((computerAudio) => {
    if (mine !== generation || get().phase !== 'card') return
    patchCard({ loading: false, computerAudio, includeComputerAudio: computerAudio.available && (get().card?.includeComputerAudio ?? false) })
  })
}

/** Follows the recorder: the bar's state, the time, the progress after Stop, and a recording that stopped by itself. */
function onSnapshot(snapshot: MeetingRecorderSnapshot): void {
  const { phase, elapsedMs, runningSince } = get()
  const reason = snapshot.computerAudioUnavailableReason
  if (reason && reason !== computerAudioReason) showMeetingError(reason)
  computerAudioReason = reason
  switch (snapshot.record.state) {
    case 'recording':
      if (phase !== 'recording') set({ phase: 'recording', card: null, runningSince: Date.now() })
      usePillStore.getState().setSigns({ recording: true })
      break
    case 'paused':
      if (phase !== 'paused') {
        set({ phase: 'paused', card: null, elapsedMs: elapsedMs + (runningSince === null ? 0 : Date.now() - runningSince), runningSince: null })
      }
      usePillStore.getState().setSigns({ recording: false })
      break
    case 'transcribing':
      set({ phase: 'transcribing', card: null, progress: snapshot.progress })
      usePillStore.getState().setSigns({ recording: false })
      break
    case 'interrupted':
      // Start and Stop say how they failed themselves; this is a recording that stopped while it ran.
      if (recorder && (phase === 'recording' || phase === 'paused')) endInterrupted(snapshot.record, snapshot.error)
      break
    default:
      break
  }
}

/**
 * Back to rest. The transcript so far is kept by the daemon; notes are offered from it only when it has words, as at
 * start. With nothing heard, the pill says why the recording stopped.
 */
function endInterrupted(record: MeetingRecord, error: string | undefined): void {
  recorder = null
  const mine = ++generation
  const owner = profileId ?? ''
  set({ ...IDLE, notice: null })
  usePillStore.getState().setSigns({ recording: false })
  if (usePillStore.getState().mode === 'meeting') usePillStore.getState().setMode('rest')
  const stoppedEmpty = error ?? 'The meeting recording stopped before anything was heard.'
  // When the transcript cannot be read, the offer stands: Make notes says why if it fails.
  void hasWords(owner, record.id).catch(() => true).then((words) => {
    if (mine !== generation || get().phase) return
    set({ notice: words ? { kind: 'interrupted', profileId: owner, meetingId: record.id, text: error } : { kind: 'error', text: stoppedEmpty } })
  })
}

export function pauseMeeting(): void {
  if (get().phase === 'recording') void recorder?.pause().catch(() => undefined)
}

export function resumeMeeting(): void {
  if (get().phase === 'paused') void recorder?.resume().catch(() => undefined)
}

/**
 * Stop: the pill shows the progress while the rest is transcribed, then "Notes ready" with Open in Mousse. If the
 * notes cannot be made, the transcript is kept and the pill offers to make them from it.
 */
export function stopMeeting(): void {
  const { phase, elapsedMs, runningSince } = get()
  const running = recorder
  if (!running || (phase !== 'recording' && phase !== 'paused')) return
  const mine = generation
  set({
    phase: 'transcribing',
    elapsedMs: elapsedMs + (runningSince === null ? 0 : Date.now() - runningSince),
    runningSince: null,
    // The count before Stop leaves out the last piece, which Stop queues: the share would step back once it is added.
    // The recorder's own count comes with its "transcribing" state.
    progress: { completed: 0, total: 0 }
  })
  usePillStore.getState().setSigns({ recording: false })
  running.stop().then((record) => {
    if (mine !== generation) return
    recorder = null
    generation += 1
    set({
      ...IDLE,
      notice: record.notesThreadId ? { kind: 'ready', threadId: record.notesThreadId } : { kind: 'error', text: 'The notes could not be made.' }
    })
    if (usePillStore.getState().mode === 'meeting') usePillStore.getState().setMode('rest')
  }, (error: unknown) => {
    if (mine !== generation) return
    console.error('The meeting could not be finished:', error)
    endInterrupted(running.snapshot.record, running.snapshot.error)
  })
}

/** "Make notes from what was recorded": finishes a meeting that stopped early (`meetings.finish`). */
export async function makeMeetingNotes(): Promise<void> {
  const notice = get().notice
  if (notice?.kind !== 'interrupted' || notice.busy) return
  set({ notice: { ...notice, busy: true, text: undefined } })
  try {
    const record = await window.mousse.meetings.finish(notice.profileId, notice.meetingId)
    forgetOffer(notice.meetingId)
    set({ notice: record.notesThreadId ? { kind: 'ready', threadId: record.notesThreadId } : { kind: 'error', text: 'The notes could not be made.' } })
  } catch (error) {
    const { startErrorText } = await runtime()
    if (get().notice?.kind === 'interrupted') set({ notice: { ...notice, busy: false, text: startErrorText(error) } })
  }
}

/** Open in Mousse on "Notes ready": the main window shows the notes thread. */
export function openMeetingNotes(): void {
  const notice = get().notice
  if (notice?.kind !== 'ready') return
  set({ notice: null })
  void window.mousse.pill.openThread(notice.threadId).catch((error: unknown) => console.error('The pill could not open the notes:', error))
}

/** × on a notice. A dismissed offer of notes is not made again on this computer. */
export function dismissMeetingNotice(): void {
  const notice = get().notice
  if (notice?.kind === 'interrupted') forgetOffer(notice.meetingId)
  set({ notice: null })
}

const DISMISSED_KEY = 'mousse.pill.meetingNotesDismissed'

function dismissedOffers(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function forgetOffer(meetingId: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissedOffers().filter((id) => id !== meetingId), meetingId].slice(-20)))
  } catch { /* private mode or full storage: the offer comes back next time */ }
}

/**
 * When the pill opens: a meeting that stopped early (Mousse quit or crashed while it recorded) and has words in its
 * transcript is offered as "Make notes from what was recorded". One read at start; nothing runs after it (rule 11).
 */
/** A meeting's transcript has words: only then are notes offered from it. */
async function hasWords(owner: string, meetingId: string): Promise<boolean> {
  return (await window.mousse.meetings.get(owner, meetingId)).segments.length > 0
}

async function offerInterruptedMeeting(): Promise<void> {
  const meetings = window.mousse.meetings
  if (!meetings || !window.mousse.profiles) return
  try {
    const bound = (await window.mousse.profiles.status()).binding?.profileId
    if (!bound) return
    const dismissed = new Set(dismissedOffers())
    const stopped = (await meetings.list(bound))
      .filter((record) => record.state === 'interrupted' && !record.notesThreadId && !dismissed.has(record.id))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    // Newest first, the first one with words: a Start that failed leaves an empty record that must not hide it.
    for (const record of stopped) {
      if (!(await hasWords(bound, record.id))) continue
      if (get().phase || get().notice) return
      set({ notice: { kind: 'interrupted', profileId: bound, meetingId: record.id } })
      return
    }
  } catch (error) {
    console.error('Meetings that stopped early could not be read:', error)
  }
}

/** Ends a sentence with a full stop when it has none. */
const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`)

/**
 * Connects meeting notes: the `meeting-notes` action (its shortcut and `mousse --pill=meeting-notes`) opens the start
 * card, a hide main refused while a meeting records says why, another mode taking the pill closes the card, and a
 * meeting that stopped early is offered once at start. Returns a stop function.
 */
export function connectPillMeeting(): () => void {
  const stops = [
    window.mousse.pill.onAction((action) => {
      if (action === 'meeting-notes') openMeetingCard()
    }),
    window.mousse.pill.onHideRefused?.((message) => showMeetingError(sentence(message))) ?? (() => undefined),
    usePillStore.subscribe((state, previous) => {
      if (previous.mode === 'meeting' && state.mode !== 'meeting' && get().phase === 'card') closeMeetingCard()
    })
  ]
  void offerInterruptedMeeting()
  return () => {
    for (const stop of stops) stop()
    resetPillMeeting()
  }
}

/** Stops what runs and forgets everything, for the pill's stop and for tests. */
export function resetPillMeeting(): void {
  generation += 1
  const running = recorder
  recorder = null
  profileId = null
  selection = null
  computerAudioReason = undefined
  void running?.cancel()
  set({ ...IDLE, notice: null })
}
