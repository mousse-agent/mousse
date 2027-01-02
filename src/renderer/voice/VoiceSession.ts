import { withoutChatOnly } from '../../shared/chatOnly'
import type { VoiceConversation } from '../../shared/microphone'
import { normalizeSpeechSettings } from '../../shared/settings'
import { voiceAskOf, type VoiceAsk, type VoiceValues } from '../../shared/voiceAsk'
import { DEFAULT_PILL_SETTINGS, type PillSettings } from '../../shared/pill'
import { useDictationStore } from '../dictation/dictationStore'
import type { LiveWords } from '../dictation/liveWords'
import { MissingSpeech } from '../dictation/missingSpeech'
import { openMicrophone, type Microphone } from '../dictation/microphone'
import { holdLocalEngine } from '../readAloud/localEngine'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { hasSpeechAttachments, markdownToSpeechSentences, unmentionedAttachmentReferences, type SpeechAttachments } from '../readAloud/speechText'
import type { AudioLevels } from '../speech/audioLevels'
import { FirstVoice } from '../speech/firstVoice'
import { claimVoiceChatMicrophone, type VoiceChatMicrophone } from '../speech/microphoneClaim'
import { currentSpeechPreferences, takeSettingsSpeed, voiceFor } from '../speech/speechPreferences'
import { speechRoute } from '../speech/speechRoute'
import { useAppStore } from '../stores/appStore'
import { ipcErrorMessage, normalizeVoiceError } from '../utils/voiceErrors'
import { answerVoiceAsk } from './noteHeard'
import { startStreamingSpeaker, type StreamingSpeaker } from './streamingSpeaker'
import { heardNote } from './unheard'
import { startVoiceInput, type SaidTurn, type SpeechEvent, type VoiceInput } from './voiceInput'
import { writeVoiceNames, writeVoiceWords } from './voiceNames'
import type { VoiceReply, VoiceStall, VoiceTarget, VoiceTargetStatus } from './voiceTarget'
import { VoiceTurn } from './voiceTurn'
import { playWaitingSound } from './waitingSound'

/** What is shown of the session (`VoiceTurn` is where it stands). `needs-you`: a question or an approval waits on screen. */
export type VoiceSessionState = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'needs-you' | 'muted' | 'ended'

export interface VoiceSessionSnapshot {
  state: VoiceSessionState
  /** All the words of the turn being said, null for none. */
  words: LiveWords | null
  levels: AudioLevels | null
  error?: string
}

export interface VoiceSessionOptions {
  target: VoiceTarget
  settings?: PillSettings['voice']
  onChange: (snapshot: VoiceSessionSnapshot) => void
  /** Voice chat has ended, and the last words said could not be sent. */
  onUnsentAfterEnd?: (error: string) => void
  /** Part of what was said could not be heard, so none of it is sent. Also comes after the end. */
  onMissing?: (missing: MissingSpeech) => void
  /** Brief grace period when a closing turn settles with no audio yet, in case a late short reply row is still arriving. */
  endGraceMs?: number
}

const END_LATE_REPLY_GRACE_MS = 400
/** Words wait at most this long for the note of what was not heard: a computer that does not answer never holds them. */
const NOTE_HEARD_WAIT_MS = 1_500
/**
 * A reply waits at most this long for speech to text to say what was heard over it. A busy service can take minutes. Words
 * that come later still stop the reply and are sent.
 */
const HELD_UNDECIDED_MS = 10_000
/**
 * A line that ends a sentence and that nobody has added to for this long is whole, and its last sentence is said. Nothing
 * else tells: a tool, the next line or the turn's end can come minutes later, while the agent thinks or waits for a command.
 * A message written to its end needs no wait (`finishRow`).
 */
const LINE_WHOLE_MS = 1_000
/** A reply with no sound for this long is no longer being said: its next words are still written or made into speech. */
const SILENT_MS = 500

/** Said aloud, once each time, when an answer cannot come by itself. */
const CARD_NOTICE = "There's a question waiting on your screen."
const STALL_NOTICES: Record<VoiceStall, string> = {
  paused: "This is paused by a usage limit. I'll read the answer when it comes.",
  queued: "That's waiting in the queue. I'll read the answer when it comes.",
  offline: "It's offline right now. I'll read the answer when it's back."
}

interface Reply {
  turnId: string
  rows: Map<string, string>
  suppressed: boolean
  /** Some of it came out of the speakers. */
  sounded?: true
  speaker?: StreamingSpeaker
  /** The speech stretches started this turn: a tool call ends one, and the text after it starts the next. */
  stretches: StreamingSpeaker[]
  /** Last non-empty prose row text spoken this turn, for deduplicating end-of-turn attachments. */
  lastProse: string
  /** Row ID and highlight key currently attached to `speaker` (independent of `rows`, which may store empty strings). */
  activeRowId?: string
  /** What the voice was given of each row, as it reads now. */
  given: Map<string, string>
  /** What it was given of the active row before `speaker` began. */
  givenBefore: string
  activeHighlightKey?: string
}

/** Words that stop the reply on their own; said alone, they are not sent as a message. */
const STOP_PHRASE = /\b(?:stop|wait|hold on|pause|quiet|cancel|shut up|never ?mind)\b/
const BARE_STOP = /^(?:(?:ok(?:ay)?|please|no|hey) )?(?:stop|wait|hold on|pause|quiet|cancel|shut up|never ?mind)(?: (?:please|now|it|that))?$/
/** Sounds of someone listening. Said over a reply, or while one is awaited, they let it carry on. */
const LISTENING_SOUND = /^(?:(?:ok(?:ay)?|okey|m+|m+h+m+|h+m+|uh ?huh|uh|um|ah|oh|aha|huh) ?)+$/

function normalizedWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim()
}

/** Nothing to act on: no words, a sound the transcriber wrote as one ("[music]"), or only an "okay" or "mhm". */
export function isListeningSound(text: string): boolean {
  const words = normalizedWords(text.replace(/\[[^\]]*\]|\([^)]*\)/g, ' '))
  return !words || LISTENING_SOUND.test(words)
}

/** Unfinished words that already stop the reply they are said over: a stop phrase, or at least two real words. */
export function interruptsReply(text: string): boolean {
  const words = normalizedWords(text)
  return !isListeningSound(text) && (STOP_PHRASE.test(words) || words.split(' ').length >= 2)
}

/** Speech that only asks the reply to stop, with nothing for the agent. */
export function isBareStop(text: string): boolean {
  return BARE_STOP.test(normalizedWords(text))
}

/** Settles with `work`, or after `ms`. */
async function atMost(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })])
  clearTimeout(timer)
}

/** One voice chat. Its owner calls end on Esc, the shortcut or when its conversation is left. */
export class VoiceSession {
  private readonly lifetime = new AbortController()
  private readonly target: VoiceTarget
  /** The pause that ends a turn and the waiting sound; they follow the settings while the session runs. */
  private voice: Pick<VoiceValues, 'processingCues' | 'endOfTurnMs'> = DEFAULT_PILL_SETTINGS.voice
  private readonly endGraceMs: number
  private readonly onChange: VoiceSessionOptions['onChange']
  private readonly onUnsentAfterEnd: VoiceSessionOptions['onUnsentAfterEnd']
  private readonly onMissing: VoiceSessionOptions['onMissing']
  private readonly unsubscribers: Array<() => void> = []
  private microphone: Microphone | undefined
  private microphoneHold: VoiceChatMicrophone | undefined
  /** Keeps a local voice loaded and warm while this session runs, so replies do not wait for it. */
  private voiceHold: (() => void) | undefined
  /** The conversation main was last told this voice chat talks in. */
  private toldConversation: string | undefined
  private input: VoiceInput | undefined
  /** Knows the voice of the first person whose words were sent: only they are listened to until voice chat ends. */
  private voices: FirstVoice | undefined
  private reply: Reply | undefined
  /** The voices that have something to say or still say it, in the order they are heard, with their replies. */
  private readonly draining = new Map<StreamingSpeaker, Reply | undefined>()
  /** The replies with no sound yet that words were sent over: they stop once the words are taken, and are read if they are refused. */
  private untilSent: Reply[] = []
  /** The voice that was ready to be heard while words were on their way: it waits for them. */
  private early: StreamingSpeaker | undefined
  private lineTimer: ReturnType<typeof setTimeout> | undefined
  private heldTimer: ReturnType<typeof setTimeout> | undefined
  private silentTimer: ReturnType<typeof setTimeout> | undefined
  /** When the last utterance ended. */
  private saidAt = 0
  /** The replies given to the voice whose hearing is not settled: heard to the end, or the agent told (`settleHeard`). */
  private spoken: Reply[] = []
  /** The agent is told that the reply it writes now is not read aloud, whatever it still adds. */
  private toldRest = false
  /** The last utterance said before the latest wait for a note was over: that wait and its note were for it too. */
  private waitedFor = 0
  /** The words that waited were refused, and their note had told the agent that the reply it writes is not read aloud. */
  private toldBeforeRefusal = false
  private audible: StreamingSpeaker | undefined
  private readonly paused = new WeakSet<StreamingSpeaker>()
  /** Where the conversation stands. Every change goes through its table (`VOICE_TURN_TABLE`). */
  private readonly turn = new VoiceTurn()
  /** What is being heard is said over a reply, so a bare stop phrase in it only stops the reply. */
  private overReply = false
  private utteranceCount = 0
  /** The target's status as last taken over. */
  private status: VoiceTargetStatus = { card: false, awaiting: false }
  /** Lines still to be said once it is quiet. */
  private notices: string[] = []
  private notice: StreamingSpeaker | null = null
  private noticeAudible = false
  /** The words said last are with the agent, and no sound of their answer has come yet. */
  private unanswered = false
  /** What the waiting sound comes out of, from the first wait on. */
  private waitContext: AudioContext | undefined
  /** Stops the waiting sound, while there is one. */
  private stopWaitingSound: (() => void) | undefined
  private interruptCandidate = false
  /** The turn being captured began while a reply or notice was playing, so it can only be an interruption. */
  private turnBeganWhilePlaying = false
  /** Playback was already under way at the last input sync. */
  private playbackBegun = false
  private muted = false
  /** Send now is waiting for the microphone to let out the end of the turn; the turn must not be discarded meanwhile. */
  private cutting = 0
  private started = false
  /** End was asked: the microphone and the voice are off, and only what was already said is still being sent. */
  private closed = false
  private toldEnd = false
  private sends = Promise.resolve()
  private words: LiveWords | null = null
  private error: string | undefined
  /** The agent was asked to close (`voice_chat_end`): stop listening and close once the reply finishes speaking. */
  private endAfterReply = false
  /** Audio started or was already draining after `requestEnd`, so `end` runs as soon as playback finishes. */
  private spokeDuringEnd = false
  private endGraceTimer: ReturnType<typeof setTimeout> | undefined

  constructor({ target, settings, onChange, onUnsentAfterEnd, onMissing, endGraceMs }: VoiceSessionOptions) {
    this.target = target
    this.onUnsentAfterEnd = onUnsentAfterEnd
    this.onMissing = onMissing
    this.onChange = onChange
    this.takeVoice(settings)
    this.endGraceMs = endGraceMs ?? END_LATE_REPLY_GRACE_MS
  }

  get snapshot(): VoiceSessionSnapshot {
    const { state: turn } = this.turn
    const state = this.closed ? 'ended'
      : !this.input ? 'starting'
      : this.muted ? 'muted'
      : this.turn.hearing && !this.playing ? 'hearing'
      : turn === 'needs-you' ? 'needs-you'
      : this.playing ? 'speaking'
      : turn !== 'listening' || this.draining.size || this.endAfterReply ? 'thinking'
      : 'listening'
    return { state, words: this.words, levels: this.muted ? null : this.microphone?.levels ?? null, error: this.error }
  }

  /** Opens the existing picker if a model is needed. The caller can start a new session after selection. */
  async start(): Promise<boolean> {
    const { signal } = this.lifetime
    if (this.started || this.closed) return false
    this.started = true
    // Followed from the first moment, so a change made while the microphone opens counts too.
    const unfollowSettings = window.mousse?.settings?.onChanged?.(({ pill }) => this.takeVoice(pill?.voice))
    if (unfollowSettings) this.unsubscribers.push(unfollowSettings)
    this.publish()
    const dictation = useDictationStore.getState()
    const readAloud = useReadAloudStore.getState()
    const { profileId } = useAppStore.getState()
    dictation.syncProfile(profileId)
    readAloud.syncProfile(profileId)
    const preferences = currentSpeechPreferences()
    // A computer chosen to run speech needs no model here: only open a picker when neither is chosen.
    const selection = speechRoute('dictation', preferences, useDictationStore.getState().selection)
    if (!selection) {
      dictation.openPicker()
      this.end()
      return false
    }
    const voice = speechRoute('readAloud', preferences, useReadAloudStore.getState().selection)
    if (!voice) {
      readAloud.openPicker()
      this.end()
      return false
    }
    // Load the voice while the microphone and speech recognition start.
    if (voice.source === 'local') this.voiceHold = holdLocalEngine(voice.modelId, voiceFor(preferences, voice))

    let hold: VoiceChatMicrophone | undefined
    try {
      try {
        hold = await claimVoiceChatMicrophone()
        signal.throwIfAborted()
        const device = await openMicrophone({
          reduceNoise: preferences.reduceNoise,
          isolateVoice: preferences.isolateVoice,
          // The bot's voice plays while the microphone is open: echo cancellation keeps it out of the recording.
          browserProcessing: true,
          onLost: (error) => {
            if (this.closed) return
            this.error = normalizeVoiceError(error).message
            this.end()
          }
        })
        if (this.closed) {
          device.stop()
          return false
        }
        this.microphone = device
        this.microphoneHold = hold
        hold = undefined
        // Its replies are spoken, so main keeps their turn-finished alerts quiet while this session runs.
        this.tellConversation()
        if (this.muted) device.setEnabled(false)
      } catch (error) {
        if (!this.closed) this.error = normalizeVoiceError(error).message
        this.end()
        return false
      }
      this.publish()
      if (preferences.isolateVoice) this.voices = new FirstVoice()
      const input = await startVoiceInput({
        selection,
        ...(this.voices ? { voice: this.voices } : {}),
        stream: this.microphone.stream,
        endOfTurnMs: () => this.voice.endOfTurnMs,
        signal,
        onSpeech: (event) => this.onSpeech(event),
        onWords: (heard) => {
          if (!this.turn.hearing || this.closed) return
          // Somebody else's words are as good as none. While nobody can say yet whose they are, the reply stays paused: said
          // over the first person, it would spoil the rest of what they say.
          const words = this.voices?.othersTalk() ? null : heard
          // Noise that passes for speech can go on for as long as a television does: with no words in it, it holds up no reply.
          this.turn.apply({ type: words && !isListeningSound(words.settled + words.open) ? 'some-words' : 'no-words' })
          this.syncHeld()
          this.syncInput()
          // The reply stops as soon as the words are settled; what they are is decided at the pause. One with no sound yet has
          // nothing to stop. Whose words they are is only sure at the pause: until then the reply stays paused.
          if (!this.voices && this.turn.held && this.audible && this.draining.get(this.audible)?.sounded && words && interruptsReply(words.settled)) this.dropReply()
          this.words = words && writeVoiceWords(words)
          this.publish()
        },
        onError: (error) => {
          if (this.closed) return
          this.error = error.message
          this.end()
        }
      })
      if (this.closed) {
        input.close()
        return false
      }
      this.input = input
      this.syncInput()
      this.unsubscribers.push(this.target.onStatus(() => this.followStatus()))
      this.unsubscribers.push(useReadAloudStore.subscribe((now, before) => { if (now.status !== before.status) this.syncWait() }))
      this.unsubscribers.push(this.target.onReply((reply) => this.receiveReply(reply)))
      const offFinal = this.target.onRowFinal?.((rowId, final) => this.finishRow(rowId, final))
      if (offFinal) this.unsubscribers.push(offFinal)
      this.unsubscribers.push(this.target.onTurnEnd((turnId, error, attachments) => this.finishReply(turnId, error, attachments)))
      const unsubscribeAsk = window.mousse?.speech?.onVoiceAsk?.((value) => {
        const ask = voiceAskOf(value)
        // Not done, or not told: the agent hears that nothing was confirmed (`VoiceAsks`).
        if (ask && this.matchesConversation(ask)) void this.takeAsk(ask).catch((error: unknown) => console.warn('[voice] An agent\'s voice request was not done:', error))
      })
      if (unsubscribeAsk) this.unsubscribers.push(unsubscribeAsk)
      this.followStatus()
      this.publish()
      return !this.closed
    } catch (error) {
      if (!this.closed) this.error = ipcErrorMessage(error) || 'Voice chat could not start'
      this.end()
      return false
    } finally {
      hold?.release()
    }
  }

  private takeVoice(voice: PillSettings['voice']): void {
    this.voice = { ...DEFAULT_PILL_SETTINGS.voice, ...voice }
    this.syncWait()
  }

  /** Does what an agent's voice tool asks of this voice chat, saved here as Settings saves it, and answers with how it is set now. */
  private async takeAsk(ask: VoiceAsk): Promise<void> {
    if (ask.set) {
      const { speed, ...voice } = ask.set
      const saved = await window.mousse.settings.set({
        ...(speed !== undefined ? { speech: { speed } } : {}),
        ...(Object.keys(voice).length ? { pill: { voice } } : {})
      })
      takeSettingsSpeed(saved)
      this.takeVoice(saved.pill?.voice)
    }
    if (ask.end) this.requestEnd()
    const { processingCues, endOfTurnMs } = this.voice
    const { speed } = normalizeSpeechSettings({ speed: currentSpeechPreferences().speed as VoiceValues['speed'] })
    await answerVoiceAsk(ask, { speed, processingCues, endOfTurnMs })
  }

  /** Mute works in any state. What was already said is finished and sent first. */
  setMuted(muted: boolean): void {
    if (this.closed || this.muted === muted) return
    if (muted) this.finishSaying()
    this.muted = muted
    this.syncInput()
    this.publish()
  }

  /**
   * Finishes heard speech immediately, including a word too short to have been confirmed as speech yet.
   * With no speech in progress, or only a sound during playback, it acts as tap to interrupt.
   */
  sendNow(): void {
    if (this.closed) return
    if (this.turn.held || (this.turn.hearing && this.playing)) this.dropReply()
    if (this.turn.hearing || (!this.playing && this.input?.capturing())) this.sendTurn('now')
    else this.interrupt()
  }

  /** Stops this reply's audio. The target's run continues and keeps its transcript. */
  interrupt(): void {
    if (this.closed) return
    if (this.noticeAudible) this.cutNotice()
    else this.dropReply()
    this.syncInput()
    this.publish()
  }

  /**
   * Closes this voice chat once the current reply finishes speaking (`voice_chat_end`).
   * Stops listening right away so stray noise cannot interrupt the closing words or start another turn. What was
   * already said is still sent, and answered before it closes.
   */
  requestEnd(): void {
    if (this.closed || this.endAfterReply) return
    this.finishSaying()
    this.endAfterReply = true
    this.notices = []
    this.syncInput()
    this.publish()
    if (this.draining.size > 0) this.spokeDuringEnd = true
    this.maybeFinishRequestedEnd()
  }

  /** End works in any state. The microphone and the voice stop at once; what was already said is still sent. */
  end(): void {
    if (this.closed) return
    this.finishSaying()
    this.closed = true
    this.clearEndGrace()
    this.notices = []
    this.notice?.abort()
    clearTimeout(this.lineTimer)
    clearTimeout(this.silentTimer)
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    for (const speaker of this.draining.keys()) speaker.abort()
    this.draining.clear()
    void this.noteUnheard()
    this.reply = undefined
    this.audible = undefined
    this.microphone?.stop()
    this.microphone = undefined
    this.microphoneHold?.release()
    this.microphoneHold = undefined
    this.voiceHold?.()
    this.voiceHold = undefined
    this.words = null
    const { input } = this
    this.input = undefined
    const close = (): void => {
      this.lifetime.abort()
      input?.close()
    }
    // Speech to text works until the last words are decided and sent.
    if (this.turn.undecided) {
      input?.setEnabled(false)
      void this.sends.finally(close)
    } else close()
    this.publish()
    void this.waitContext?.close()
  }

  private matchesConversation(conversation: VoiceConversation | null | undefined): boolean {
    const mine = this.target.conversation()
    if (!mine || !conversation) return false
    if ('threadId' in mine && 'threadId' in conversation) return mine.threadId === conversation.threadId
    if ('botId' in mine && 'botId' in conversation) return mine.botId === conversation.botId
    return false
  }

  private clearEndGrace(): void {
    if (this.endGraceTimer !== undefined) {
      clearTimeout(this.endGraceTimer)
      this.endGraceTimer = undefined
    }
  }

  private maybeFinishRequestedEnd(): void {
    if (!this.endAfterReply || this.closed) return
    if (this.answerComing) return
    if (this.spokeDuringEnd) {
      this.end()
      return
    }
    if (this.endGraceTimer !== undefined) return
    this.endGraceTimer = setTimeout(() => {
      this.endGraceTimer = undefined
      if (this.endAfterReply && !this.answerComing) this.end()
    }, this.endGraceMs)
  }

  /** Something said is still to be sent or answered, or an answer still to be heard. */
  private get answerComing(): boolean {
    return this.turn.undecided || this.turn.waiting || Boolean(this.reply) || this.draining.size > 0
  }

  /** Tells main the conversation this voice chat talks in, when it is known and changed. */
  private tellConversation(): void {
    const conversation = this.target.conversation()
    const key = conversation ? JSON.stringify(conversation) : undefined
    if (!conversation || key === this.toldConversation) return
    this.toldConversation = key
    this.microphoneHold?.talkingIn(conversation)
  }

  private publish(): void {
    if (this.closed) {
      if (this.toldEnd) return
      this.toldEnd = true
    }
    this.syncWait()
    this.syncNotices()
    this.syncLate()
    this.onChange(this.snapshot)
  }

  /** A reply that waits for speech to text, also one that began after the words did, waits until `HELD_UNDECIDED_MS` after them. */
  private syncLate(): void {
    clearTimeout(this.heldTimer)
    if (this.closed || !this.turn.held || this.turn.hearing) return
    this.heldTimer = setTimeout(() => {
      if (!this.turn.apply({ type: 'late' })) return
      this.syncHeld()
      this.syncInput()
      this.publish()
    }, Math.max(0, this.saidAt + HELD_UNDECIDED_MS - Date.now()))
  }

  /** Whether a reply or a notice is coming out of the speakers. */
  private get playing(): boolean {
    return Boolean(this.audible && !this.turn.held) || this.noticeAudible
  }

  /** Pauses or resumes the reply as the turn says: it is held from the first sound over it until that is decided. */
  private syncHeld(): void {
    for (const speaker of this.draining.keys()) {
      const held = this.turn.held || speaker === this.early
      if (this.paused.has(speaker) === held) continue
      if (held) this.paused.add(speaker)
      else this.paused.delete(speaker)
      speaker.setPaused(held)
    }
    const reply = this.audible && !this.turn.held ? this.draining.get(this.audible) : undefined
    if (reply) reply.sounded = true
  }

  private cutNotice(): void {
    this.notice?.abort()
    this.noticeAudible = false
  }

  /** The reply being said stops for good: nothing more of it is heard, while its run goes on. */
  private dropReply(): void {
    if (this.reply) this.reply.suppressed = true
    this.turn.apply({ type: 'stop' })
    this.silence()
    void this.noteUnheard()
  }

  /**
   * Tells the agent what was not heard of the replies that stopped now, once for each. `next`: words are about to be
   * sent. Whatever the reply still writes before the agent reads them is not read aloud either, even if nothing of it
   * is known here, or its turn just ended and its words are still on their way (`unanswered`). `waited`: they were said while earlier words waited for their note, which told all but a reply that
   * came since. Returns the note on its way, if there was anything to tell.
   */
  private noteUnheard(next = false, waited = false): Promise<void> | undefined {
    const replies = this.spoken
    this.spoken = []
    // Nothing sounds while words are undecided: a reply let go by a refusal is still one the note said was not heard.
    if (waited && (!replies.length || this.toldBeforeRefusal)) return undefined
    const writing = this.reply !== undefined && replies.includes(this.reply)
    const rest = !this.toldRest && (writing || (next && (this.target.status().awaiting || this.unanswered)))
    if (rest) this.toldRest = true
    return this.tellHeard(replies, rest)
  }

  /** A reply that is over by itself: nothing to tell when it was heard to its end. */
  private settleHeard(): void {
    const over = (reply: Reply): boolean => reply !== this.reply && !reply.stretches.some((speaker) => this.draining.has(speaker))
    const ended = this.spoken.filter(over)
    if (!ended.length) return
    this.spoken = this.spoken.filter((reply) => !over(reply))
    void this.tellHeard(ended)
  }

  private tellHeard(replies: readonly Reply[], more = false): Promise<void> | undefined {
    const parts = heardNote(replies.map((reply) => reply.stretches.flatMap((speaker) => speaker.heard())), more)
    if (!parts.length) return undefined
    // A note that does not arrive costs only itself: the words go without it.
    return this.target.noteHeard(parts).catch((error: unknown) => {
      console.warn('[voice chat] what was heard of the reply could not be told', error)
    })
  }

  /** Ends every reply's sound, but for `kept` ones. */
  private silence(kept: readonly Reply[] = []): void {
    this.audible = undefined
    for (const [speaker, reply] of this.draining) {
      if (reply && kept.includes(reply)) continue
      speaker.abort()
      this.draining.delete(speaker)
    }
    this.syncInput()
    this.publish()
  }

  /** The person began to speak: a reply pauses until the words are decided, a notice stops at once. */
  private hear(): void {
    if (this.noticeAudible) this.cutNotice()
    this.turn.apply({ type: 'hear' })
    this.overReply = this.turn.held
    this.syncHeld()
    this.syncInput()
    this.publish()
  }

  /** The sound was no speech, or was cut off before it could be: a paused reply plays on. */
  private unhear(): void {
    if (!this.turn.apply({ type: 'unhear' })) return
    this.syncHeld()
    this.publish()
  }

  /** Mute, End and `voice_chat_end` cut what is being said here, so it is still transcribed and sent. */
  private finishSaying(): void {
    this.interruptCandidate = false
    this.words = null
    // A sound during playback that was not confirmed as speech is noise.
    if (this.turn.hearing || (!this.playing && this.input?.capturing())) this.sendTurn('cut')
  }

  /** Takes over what the conversation waits for. */
  private followStatus(): void {
    if (this.closed) return
    const before = this.status
    const now = this.status = this.target.status()
    // The reply goes no further for now: what it wrote so far is heard, then why it stopped.
    if ((now.card && !before.card) || (now.stalled && !before.stalled)) this.finishStretch()
    if (now.card && !this.turn.card) {
      this.turn.apply({ type: 'card-open' })
      this.say(CARD_NOTICE)
    } else if (!now.card && this.turn.card) {
      this.turn.apply({ type: 'card-closed', awaiting: this.owed })
      this.notices = this.notices.filter((line) => line !== CARD_NOTICE)
    }
    if (now.stalled && !this.turn.card) {
      this.turn.apply({ type: 'stalled' })
      if (now.stalled !== before.stalled) this.say(STALL_NOTICES[now.stalled])
    } else if (!now.stalled && before.stalled) {
      this.notices = this.notices.filter((line) => line !== STALL_NOTICES[before.stalled!])
    }
    this.settleWait()
    this.publish()
    this.maybeFinishRequestedEnd()
  }

  /** What the reply wrote so far plays to its end; what it writes later is heard after it. */
  private finishStretch(): void {
    clearTimeout(this.lineTimer)
    const speaker = this.reply?.speaker
    if (!speaker) return
    this.reply!.speaker = undefined
    speaker.finish()
  }

  /** The conversation owes an answer that can come by itself. */
  private get owed(): boolean {
    const { awaiting, stalled } = this.target.status()
    return awaiting && !stalled
  }

  /** The awaited turn is over and nothing of it is left to be heard. */
  private settleWait(): void {
    if (this.turn.waiting && !this.target.status().awaiting && !this.reply && !this.draining.size) this.turn.apply({ type: 'ended' })
  }

  private say(line: string): void {
    if (!this.endAfterReply && !this.notices.includes(line)) this.notices.push(line)
  }

  /**
   * Says the next notice once nothing plays, nobody speaks and nothing said is on its way, as replies are said, so a
   * reply that starts cuts it off. Never in a transcript.
   */
  private syncNotices(): void {
    const [line] = this.notices
    if (!line || this.notice || this.closed || !this.input) return
    if (this.turn.hearing || this.turn.undecided || this.draining.size) return
    // Read aloud plays one thing at a time: a message the user chose to hear wins.
    if (useReadAloudStore.getState().activeKey) return
    const conversation = this.target.conversation()
    const notice = startStreamingSpeaker('voice-notice', conversation && 'threadId' in conversation ? conversation.threadId : null, {
      ...(conversation && 'botId' in conversation ? { botId: conversation.botId } : {}),
      onPlaying: () => {
        if (this.closed || this.notice !== notice) return
        this.noticeAudible = true
        this.syncInput()
      },
      // A notice that fails stays quiet; the reply reports a broken voice.
      onError: () => {}
    })
    if (!notice) return
    this.notices.shift()
    this.notice = notice
    notice.append(line, 'synthetic')
    notice.finish()
    void notice.done.finally(() => {
      this.notice = null
      this.noticeAudible = false
      if (this.closed) return
      this.promoteInterruptCandidate()
      this.syncInput()
      this.publish()
    })
  }

  /**
   * Makes the quiet waiting sound from when the person has said something until the reply is heard, they speak again, or
   * it is their turn. A message they have read aloud meanwhile is heard without it, and a reply paused under what they said
   * waits in silence.
   */
  private syncWait(): void {
    const { card, stalled } = this.status
    const waits = this.voice.processingCues && !this.closed && !this.endAfterReply && !this.turn.hearing && !this.turn.held && !card && !stalled &&
      !this.notice && useReadAloudStore.getState().status !== 'playing' && (this.turn.undecided || (this.turn.waiting && this.unanswered))
    if (waits) this.stopWaitingSound ??= playWaitingSound(this.waitContext ??= new AudioContext())
    else {
      this.stopWaitingSound?.()
      this.stopWaitingSound = undefined
    }
  }

  private syncInput(): void {
    const playing = this.playing
    if (!playing) {
      this.playbackBegun = false
    } else if (!this.playbackBegun) {
      this.playbackBegun = true
      // A sound that began before playback is decided on the audio before it, so the speakers cannot add to it.
      if (!this.muted && !this.turn.hearing) this.input?.settle()
    }
    // The microphone stays on over playback: speech pauses a reply until its words decide (`hear`).
    const enabled = !this.muted && !this.endAfterReply
    this.microphone?.setEnabled(enabled)
    this.input?.setEnabled(enabled)
  }

  private onSpeech(event: SpeechEvent): void {
    if (!this.input || this.muted || this.endAfterReply || this.closed) return
    switch (event) {
      case 'began':
        // Frames still being settled were captured before playback began.
        this.turnBeganWhilePlaying = this.playing && !this.input.settling()
        return
      case 'started':
        this.interruptCandidate = this.turnBeganWhilePlaying && this.playing
        this.error = undefined
        this.overReply = false
        // Speech that began before a reply became audible holds the reply back until its words decide.
        if (this.interruptCandidate) this.publish()
        else this.hear()
        return
      case 'sustained':
        if (!this.interruptCandidate) return
        this.interruptCandidate = false
        this.hear()
        return
      case 'ended':
      case 'short':
        // A short sound is transcribed without showing as hearing; one made during playback is dropped.
        // Confirmed speech (`interruptCandidate`) is sent if playback already stopped before it ended.
        if (event === 'ended' && this.interruptCandidate && !this.playing && !this.turn.hearing) {
          // Confirmed speech that began over a reply which stopped before it was heard: sent, and a bare stop only stops.
          this.overReply = true
          this.sendTurn()
        } else if (this.turn.hearing || (event === 'short' && !this.turnBeganWhilePlaying)) this.sendTurn()
        else {
          if (!this.cutting) this.input.drop()
          this.unhear()
        }
        this.interruptCandidate = false
        this.syncInput()
        return
      case 'dropped':
        // A rejected sound was never speech.
        this.unhear()
        this.syncInput()
        return
      case 'settled':
        this.syncInput()
    }
  }

  /**
   * Ends what is being said. `now`: Send now, where every word goes. `cut`: Mute or End, which cannot wait for the
   * microphone to let out what it still holds.
   */
  private sendTurn(how: 'pause' | 'now' | 'cut' = 'pause'): void {
    if (!this.input) return
    const utterance = ++this.utteranceCount
    const id = `${utterance}:${crypto.randomUUID()}`
    // An "okay" answers a question asked aloud, unless a reply plays or is still to come.
    // Nor does a sound that Mute or End cut off before it was known to be speech.
    const { state, waiting, card, undecided } = this.turn
    const overReply = this.overReply || this.turn.held
    const answers = (state === 'hearing' && !waiting && !card && !undecided && !overReply) || (state === 'listening' && how !== 'cut')
    this.overReply = false
    this.turn.apply({ type: 'pause', id })
    this.saidAt = Date.now()
    this.words = null
    // Cut the audio now (on Send now, once the microphone has let out what it holds). Admit messages in speech order
    // even if a provider responds out of order.
    const input = this.input
    const microphone = this.microphone
    let cut: Promise<SaidTurn>
    if (how === 'now' && microphone) {
      this.cutting++
      cut = microphone.drain().then(() => input.finishTurn(true)).finally(() => { this.cutting-- })
    } else {
      cut = input.finishTurn(how !== 'pause')
    }
    const text = Promise.allSettled([cut])
    this.sends = this.sends.then(async () => {
      const [result] = await text
      const said: SaidTurn = result.status === 'fulfilled' ? result.value : { text: '', error: result.reason, sound: null }
      // Not what somebody else said, or nobody can say who, also when it could not be transcribed. Send now is pressed by the
      // person themselves.
      if (how !== 'now' && this.voices && !this.voices.isFirst(said.sound)) {
        this.letReplyGoOn(id)
        return
      }
      if (said.error !== undefined) {
        this.letReplyGoOn(id)
        if (this.onMissing && said.error instanceof MissingSpeech) this.onMissing(said.error.written((words) => writeVoiceNames(words)))
        else this.fail(said.error)
        return
      }
      const words = said.text.trim()
      // Send now is the user's choice to send: the reply already stopped, and every word goes.
      if (!words || (how !== 'now' && !answers && isListeningSound(words))) {
        this.letReplyGoOn(id)
        return
      }
      if (how !== 'now' && overReply && isBareStop(words)) {
        if (this.reply) this.reply.suppressed = true
        this.turn.apply({ type: 'stop', id })
        this.silence()
        void this.noteUnheard()
        return
      }
      // A new message: the reply it was said over is over. One with no sound yet is over once the words are taken.
      this.untilSent = [...this.draining.values(), this.reply].filter((reply) => reply !== undefined && !reply.sounded && !reply.suppressed) as Reply[]
      if (this.reply?.sounded) this.reply.suppressed = true
      const ready = this.audible && this.draining.get(this.audible)
      if (ready && this.untilSent.includes(ready)) this.early = this.audible
      this.turn.apply({ type: 'words', id })
      this.silence(this.untilSent)
      const waited = utterance <= this.waitedFor
      const note = this.noteUnheard(true, waited)
      const toldRest = this.toldRest || (waited && this.toldBeforeRefusal)
      this.toldRest = false
      this.toldBeforeRefusal = false
      // The words wait for their own note alone, and the replies before them are held back meanwhile. What is said during
      // the wait goes right after them.
      const after = note && atMost(note, NOTE_HEARD_WAIT_MS).then(() => { this.waitedFor = this.utteranceCount })
      try {
        // Only now, so that "wait" and "okay" are known as they were said, and with the names as they are listed at this moment.
        await this.target.send(writeVoiceNames(words), { spoken: true, requestId: id, ...(after ? { after, write: () => writeVoiceNames(words) } : {}) })
        this.voices?.took(said.sound)
        this.turn.apply({ type: 'saved', id })
        this.unanswered = true
        for (const reply of this.untilSent) {
          reply.suppressed = true
          for (const speaker of reply.stretches) {
            speaker.abort()
            this.draining.delete(speaker)
          }
        }
        // A Quick chat has its thread once its first spoken message was taken.
        if (!this.closed) this.tellConversation()
      } catch (error) {
        this.toldBeforeRefusal = toldRest
        this.turn.apply({ type: 'refused', id, awaiting: this.owed })
        this.fail(error)
      }
      this.untilSent = []
      const { early } = this
      this.early = undefined
      if (early && this.draining.has(early)) this.sound(early)
      this.followStatus()
    })
    this.publish()
  }

  /** What was said is nothing to act on: what it paused, or the wait for an answer, carries on. */
  private letReplyGoOn(id: string): void {
    this.turn.apply({ type: 'nothing', id })
    this.syncHeld()
    if (this.closed) return
    this.syncInput()
    this.settleWait()
    this.publish()
    this.maybeFinishRequestedEnd()
  }

  private fail(error: unknown): void {
    this.error = ipcErrorMessage(error) || 'The spoken message could not be sent'
    if (this.closed) this.onUnsentAfterEnd?.(this.error)
    else this.publish()
  }

  private receiveReply(update: VoiceReply): void {
    if (this.closed) return
    if (this.reply && this.reply.turnId !== update.turnId) this.finishReply(this.reply.turnId)
    if (!this.reply) this.toldRest = false
    const reply: Reply = this.reply ??= { turnId: update.turnId, rows: new Map(), suppressed: false, stretches: [], lastProse: '', given: new Map(), givenBefore: '' }
    if (reply.suppressed) return
    const previous = reply.rows.get(update.rowId)
    if (previous === update.text) return
    reply.rows.set(update.rowId, update.text)
    if (update.kind === 'tool') {
      // The words before a tool finish playing.
      if (reply.speaker) {
        this.finishStretch()
        this.publish()
      }
      return
    }
    // Read from the whole row, not from what is new: a `chat-only` block may have opened before a tool ended the speaker.
    const spoken = withoutChatOnly(update.text)
    const given = reply.given.get(update.rowId) ?? ''
    if (spoken.startsWith(given)) this.speakRow(reply, update, spoken, spoken.slice(given.length))
    else if (!this.rewriteRow(reply, update.rowId, spoken) && update.final === 'end') {
      // As it was posted it reads otherwise than as it was written: what was not said yet of it is said now.
      const said = new Set(reply.stretches.flatMap((speaker) => speaker.heard()).map(({ text }) => text))
      const added = markdownToSpeechSentences(spoken).filter((sentence) => !sentence.synthetic && !said.has(sentence.displayText ?? sentence.text))
      this.speakRow(reply, update, spoken, added.map(({ text }) => text).join(' '))
    }
  }

  /** Gives the voice `delta`, what row `update` says beyond what it was given; `spoken` is then all of it. */
  private speakRow(reply: Reply, update: VoiceReply, spoken: string, delta: string): void {
    const given = reply.given.get(update.rowId) ?? ''
    if (!delta) return
    if (spoken.trim()) reply.lastProse = spoken
    const highlightKey = update.botId ? `bot-voice:${update.botId}:${update.rowId}` : `message:${update.rowId}`
    const rowChanged = reply.activeRowId !== undefined && reply.activeRowId !== update.rowId
    if (!reply.speaker || rowChanged) reply.givenBefore = given
    if (!reply.speaker) {
      const speaker = this.openReplySpeaker(update.turnId, reply, update.threadId ?? null, update.botId, highlightKey)
      if (!speaker) return
    } else if (rowChanged || reply.activeHighlightKey !== highlightKey) {
      // A new message ends the preceding Markdown block, even when it first arrived empty.
      reply.speaker.append('', 'tool')
      reply.speaker.setHighlightKey?.(highlightKey)
    }
    reply.given.set(update.rowId, spoken)
    reply.activeRowId = update.rowId
    reply.activeHighlightKey = highlightKey
    reply.speaker!.append(delta)
    this.awaitLine()
  }

  /**
   * A row no longer begins with what the voice was given of it (it was corrected, or moved into a part only the chat
   * shows). What the voice was not given yet of its old words is dropped, and it goes on with the new ones. When those do
   * not begin with what was said, or another row is read by now, the row says nothing more, and this is false.
   */
  private rewriteRow(reply: Reply, rowId: string, spoken: string): boolean {
    if (!reply.speaker || reply.activeRowId !== rowId) return false
    const rest = spoken.startsWith(reply.givenBefore) ? spoken.slice(reply.givenBefore.length) : ''
    const goesOn = reply.speaker.rewrite(rest) && spoken.startsWith(reply.givenBefore)
    if (goesOn) {
      reply.given.set(rowId, spoken)
      if (spoken.trim()) reply.lastProse = spoken
    }
    if (goesOn && rest.trim()) this.awaitLine()
    else this.finishStretch()
    return goesOn
  }

  private awaitLine(): void {
    clearTimeout(this.lineTimer)
    this.lineTimer = setTimeout(() => { if (this.reply?.speaker?.whole()) this.finishStretch() }, LINE_WHOLE_MS)
  }

  /**
   * A message written to its end says its last sentence now, with no wait for more of it. One closed in the middle of a
   * sentence may go on in the next message, so it still waits for that, unless it is the `end`; so does one whose words
   * the voice was not given.
   */
  private finishRow(rowId: string, final: true | 'end'): void {
    const { reply } = this
    if (this.closed || !reply || reply.activeRowId !== rowId) return
    if (reply.given.get(rowId) === withoutChatOnly(reply.rows.get(rowId) ?? '') && (final === 'end' || reply.speaker?.whole())) this.finishStretch()
  }

  /** The first sound of `speaker`. */
  private sound(speaker: StreamingSpeaker): void {
    // Words on their way decide whether it is heard at all.
    if (!this.turn.apply({ type: 'sound' })) {
      this.early = speaker
      this.syncHeld()
      return
    }
    this.audible = speaker
    clearTimeout(this.silentTimer)
    this.unanswered = false
    // Sound heard as the reply becomes audible pauses it until the sound's words decide.
    if (this.turn.held) this.overReply ||= this.turn.hearing
    this.syncHeld()
    this.syncInput()
    this.publish()
  }

  /** Promotes confirmed speech that began over playback once playback has stopped, so it shows as hearing and sends. */
  private promoteInterruptCandidate(): void {
    if (this.closed || !this.input || this.muted || this.endAfterReply || this.playing || !this.interruptCandidate) return
    this.interruptCandidate = false
    this.hear()
    // It began over the reply: a bare stop phrase in it only stops the reply.
    this.overReply = true
  }

  /** `speaker` makes no sound now: it is over, or its next words are still to come. */
  private hush(speaker: StreamingSpeaker): void {
    if (this.audible !== speaker) return
    clearTimeout(this.silentTimer)
    this.audible = undefined
    this.turn.apply({ type: 'quiet', awaiting: this.owed })
    this.promoteInterruptCandidate()
  }

  private openReplySpeaker(
    turnId: string,
    reply: Reply | undefined,
    threadId: string | null,
    botId?: string,
    highlightKey?: string
  ): StreamingSpeaker | null {
    const stretchIndex = reply?.stretches.length ?? 0
    // It is heard after what is still being said.
    const after = [...this.draining.keys()].at(-1)
    const speaker = startStreamingSpeaker(stretchIndex ? `voice:${turnId}:${stretchIndex + 1}` : `voice:${turnId}`, threadId, {
      botId,
      highlightKey,
      ...(after ? { after } : {}),
      onPlaying: () => {
        if (!this.closed && speaker && this.draining.has(speaker)) this.sound(speaker)
      },
      onIdle: () => {
        if (!speaker || this.audible !== speaker) return
        clearTimeout(this.silentTimer)
        this.silentTimer = setTimeout(() => {
          this.hush(speaker)
          this.syncInput()
          this.publish()
        }, SILENT_MS)
      },
      onError: (message) => {
        this.error = message
        this.publish()
      }
    })
    if (!speaker) {
      if (reply) reply.suppressed = true
      return null
    }
    if (reply) {
      reply.speaker = speaker
      reply.stretches.push(speaker)
      if (!this.spoken.includes(reply)) this.spoken.push(reply)
    }
    this.draining.set(speaker, reply)
    if (this.endAfterReply) {
      this.clearEndGrace()
      this.spokeDuringEnd = true
    }
    void speaker.done.finally(() => {
      // Stopped where read aloud is stopped: what waits behind it is not heard either.
      if (this.draining.delete(speaker) && speaker.signal.aborted) this.silence()
      this.hush(speaker)
      if (this.closed) return
      this.settleHeard()
      this.settleWait()
      this.syncInput()
      this.publish()
      this.maybeFinishRequestedEnd()
    })
    return speaker
  }

  private finishReply(turnId: string, error?: string, attachments?: SpeechAttachments): void {
    if (this.closed) return
    if (error) {
      this.error = error
      this.unanswered = false
    }
    const reply = this.reply?.turnId === turnId ? this.reply : undefined
    const refText = !reply?.suppressed && hasSpeechAttachments(attachments)
      ? unmentionedAttachmentReferences(reply?.lastProse ?? '', attachments, 'chat')
      : ''
    if (refText) {
      if (reply?.speaker) {
        reply.speaker.append(refText, 'synthetic')
        reply.speaker.finish()
      } else {
        const conversation = this.target.conversation()
        const threadId = conversation && 'threadId' in conversation ? conversation.threadId : null
        const botId = conversation && 'botId' in conversation ? conversation.botId : undefined
        const speaker = this.openReplySpeaker(turnId, reply, threadId, botId, reply?.activeHighlightKey)
        if (speaker) {
          speaker.append(refText, 'synthetic')
          speaker.finish()
        }
      }
    } else if (reply?.speaker) {
      reply.speaker.finish()
    }
    if (reply) this.reply = undefined
    this.settleHeard()
    this.settleWait()
    this.publish()
    this.maybeFinishRequestedEnd()
  }
}
