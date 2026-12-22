import { withoutChatOnly } from '../../shared/chatOnly'
import type { VoiceConversation } from '../../shared/microphone'
import { DEFAULT_PILL_SETTINGS, type PillSettings } from '../../shared/pill'
import { useDictationStore } from '../dictation/dictationStore'
import { openMicrophone, type Microphone } from '../dictation/microphone'
import { holdLocalEngine } from '../readAloud/localEngine'
import { useReadAloudStore } from '../readAloud/readAloudStore'
import { hasSpeechAttachments, unmentionedAttachmentReferences, type SpeechAttachments } from '../readAloud/speechText'
import type { AudioLevels } from '../speech/audioLevels'
import { claimVoiceChatMicrophone, type VoiceChatMicrophone } from '../speech/microphoneClaim'
import { currentSpeechPreferences, voiceFor } from '../speech/speechPreferences'
import { speechRoute } from '../speech/speechRoute'
import { useAppStore } from '../stores/appStore'
import { ipcErrorMessage, normalizeVoiceError } from '../utils/voiceErrors'
import { cueClipReady, playCue, warmCues } from './cueClips'
import { ProcessingCues, type CuePlayback } from './processingCues'
import { startStreamingSpeaker, type StreamingSpeaker } from './streamingSpeaker'
import { startVoiceInput, type SpeechEvent, type VoiceInput } from './voiceInput'
import type { VoiceReply, VoiceTarget } from './voiceTarget'

export type VoiceSessionState = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'muted' | 'ended'

export interface VoiceSessionSnapshot {
  state: VoiceSessionState
  partial: string
  levels: AudioLevels | null
  error?: string
}

export interface VoiceSessionOptions {
  target: VoiceTarget
  settings?: PillSettings['voice']
  onChange: (snapshot: VoiceSessionSnapshot) => void
  /** Brief grace period when a closing turn settles with no audio yet, in case a late short reply row is still arriving. */
  endGraceMs?: number
}

const END_LATE_REPLY_GRACE_MS = 400

interface Reply {
  turnId: string
  rows: Map<string, string>
  suppressed: boolean
  speaker?: StreamingSpeaker
  /** Speech stretches started this turn: a tool call ends one, and the text after it starts the next. */
  stretches: number
  /** Last non-empty prose row text spoken this turn, for deduplicating end-of-turn attachments. */
  lastProse: string
  /** Row ID and highlight key currently attached to `speaker` (independent of `rows`, which may store empty strings). */
  activeRowId?: string
  activeHighlightKey?: string
}

/** Words that stop the reply on their own; said alone, they are not sent as a message. */
const STOP_PHRASE = /\b(?:stop|wait|hold on|pause|quiet|cancel|shut up|never ?mind)\b/
const BARE_STOP = /^(?:(?:ok(?:ay)?|please|no|hey) )?(?:stop|wait|hold on|pause|quiet|cancel|shut up|never ?mind)(?: (?:please|now|it|that))?$/

function endOfTurnMsOf(voice: PillSettings['voice']): number {
  return voice?.endOfTurnMs ?? DEFAULT_PILL_SETTINGS.voice.endOfTurnMs
}

function normalizedWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').replace(/\s+/g, ' ').trim()
}

/** Speech heard over a reply is a real interruption when it asks to stop or has at least two words. */
export function interruptsReply(text: string): boolean {
  const words = normalizedWords(text)
  return Boolean(words) && (STOP_PHRASE.test(words) || words.split(' ').length >= 2)
}

/** Speech that only asks the reply to stop, with nothing for the agent. */
export function isBareStop(text: string): boolean {
  return BARE_STOP.test(normalizedWords(text))
}

/** One voice chat. Its owner calls end on Esc, the shortcut or when its conversation is left. */
export class VoiceSession {
  private readonly lifetime = new AbortController()
  private readonly target: VoiceTarget
  /** The pause that ends a turn; follows the setting while the session runs. */
  private endOfTurnMs: number
  private readonly endGraceMs: number
  private readonly onChange: VoiceSessionOptions['onChange']
  private readonly unsubscribers: Array<() => void> = []
  private microphone: Microphone | undefined
  private microphoneHold: VoiceChatMicrophone | undefined
  /** Keeps a local voice loaded and warm while this session runs, so replies do not wait for it. */
  private voiceHold: (() => void) | undefined
  /** Stops voicing the first cues ahead (`warmCues`), which runs only until a reply needs the voice. */
  private stopCueWarm: (() => void) | undefined
  /** The conversation main was last told this voice chat talks in. */
  private toldConversation: string | undefined
  private input: VoiceInput | undefined
  private reply: Reply | undefined
  private readonly draining = new Set<StreamingSpeaker>()
  private audible: StreamingSpeaker | undefined
  /**
   * Reply speakers paused because sound began over them. Speech that proves to be a real interruption stops them;
   * noise, no words or one stray word lets them play on.
   */
  private readonly held = new Set<StreamingSpeaker>()
  /** The turn being heard paused a reply, so a bare stop phrase in it only stops the reply. */
  private turnPausedReply = false
  /** Speaks short updates while a reply is slow to start; undefined when the setting is off. */
  private readonly cues: ProcessingCues | undefined
  /** The read-aloud session of the cue being spoken. */
  private cueRead: object | undefined
  private cueAudible = false
  private cueCount = 0
  /** A tap or the user's voice stopped a cue: no more until the next spoken turn. */
  private cuesSilenced = false
  private heard = false
  private interruptCandidate = false
  /** The turn being captured began while a reply or cue was playing, so it can only be an interruption. */
  private turnBeganWhilePlaying = false
  /** Playback was already under way at the last input sync. */
  private playbackBegun = false
  private muted = false
  /** Send now is waiting for the microphone to let out the end of the turn; the turn must not be discarded meanwhile. */
  private cutting = 0
  private started = false
  private awaitingReply = false
  /** Turns whose end was already reported. */
  private readonly endedTurns = new Set<string>()
  private sends = Promise.resolve()
  private captureGeneration = 0
  private preparing = 0
  private partial = ''
  private error: string | undefined
  /** The agent was asked to close (`voice_chat_end`): stop listening and close once the reply finishes speaking. */
  private endAfterReply = false
  /** Audio started or was already draining after `requestEnd`, so `end` runs as soon as playback finishes. */
  private spokeDuringEnd = false
  private endGraceTimer: ReturnType<typeof setTimeout> | undefined

  constructor({ target, settings, onChange, endGraceMs }: VoiceSessionOptions) {
    this.target = target
    this.onChange = onChange
    this.endOfTurnMs = endOfTurnMsOf(settings)
    this.endGraceMs = endGraceMs ?? END_LATE_REPLY_GRACE_MS
    if (settings?.processingCues ?? DEFAULT_PILL_SETTINGS.voice.processingCues) {
      this.cues = new ProcessingCues({ speak: (phrase) => this.speakCue(phrase), ready: cueClipReady })
    }
  }

  get snapshot(): VoiceSessionSnapshot {
    const state = this.lifetime.signal.aborted ? 'ended'
      : !this.input ? 'starting'
      : this.muted ? 'muted'
      : this.heard ? 'hearing'
      : this.playing ? 'speaking'
      : this.preparing || this.awaitingReply || this.draining.size || this.endAfterReply ? 'thinking'
      : 'listening'
    return { state, partial: this.partial, levels: this.muted ? null : this.microphone?.levels ?? null, error: this.error }
  }

  /** Opens the existing picker if a model is needed. The caller can start a new session after selection. */
  async start(): Promise<boolean> {
    const { signal } = this.lifetime
    if (this.started || signal.aborted) return false
    this.started = true
    // Followed from the first moment, so a change made while the microphone opens counts too.
    const unfollowSettings = window.mousse?.settings?.onChanged?.(({ pill }) => { this.endOfTurnMs = endOfTurnMsOf(pill?.voice) })
    if (unfollowSettings) this.unsubscribers.push(unfollowSettings)
    this.publish()
    const dictation = useDictationStore.getState()
    const readAloud = useReadAloudStore.getState()
    const { profileId } = useAppStore.getState()
    dictation.syncProfile(profileId)
    readAloud.syncProfile(profileId)
    const preferences = currentSpeechPreferences()
    // A computer chosen to run speech needs no model here: only open a picker when neither is chosen.
    const selection = speechRoute(preferences.dictationNode, useDictationStore.getState().selection)
    if (!selection) {
      dictation.openPicker()
      this.end()
      return false
    }
    const voice = speechRoute(preferences.readAloudNode, useReadAloudStore.getState().selection)
    if (!voice) {
      readAloud.openPicker()
      this.end()
      return false
    }
    // Load the voice while the microphone and speech recognition start, and voice the first cues while it is idle.
    if (voice.source === 'local') {
      this.voiceHold = holdLocalEngine(voice.modelId, voiceFor(preferences, voice))
      if (this.cues) this.stopCueWarm = warmCues(voice, voiceFor(preferences, voice), preferences.speed)
    }

    let hold: VoiceChatMicrophone | undefined
    try {
      try {
        hold = await claimVoiceChatMicrophone()
        signal.throwIfAborted()
        const device = await openMicrophone({
          reduceNoise: preferences.reduceNoise,
          isolateVoice: preferences.isolateVoice,
          // The bot's voice plays while the microphone is open: echo cancellation keeps it out of the recording.
          browserProcessing: true
        })
        if (signal.aborted) {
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
        if (!signal.aborted) this.error = normalizeVoiceError(error).message
        this.end()
        return false
      }
      this.publish()
      const input = await startVoiceInput({
        selection,
        stream: this.microphone.stream,
        endOfTurnMs: () => this.endOfTurnMs,
        signal,
        onSpeech: (event) => this.onSpeech(event),
        onPartial: (text) => {
          if (!this.heard || signal.aborted) return
          if (this.held.size && interruptsReply(text)) this.confirmInterruption()
          this.partial = text
          this.publish()
        },
        onError: (error) => {
          if (signal.aborted) return
          this.error = error.message
          this.end()
        }
      })
      if (signal.aborted) {
        input.close()
        return false
      }
      this.input = input
      this.syncInput()
      this.unsubscribers.push(this.target.onReply((reply) => this.receiveReply(reply)))
      this.unsubscribers.push(this.target.onTurnEnd((turnId, error, attachments) => this.finishReply(turnId, error, attachments)))
      const unsubscribeEnd = window.mousse?.speech?.onVoiceEnd?.((conversation) => {
        if (this.matchesConversation(conversation)) this.requestEnd()
      })
      if (unsubscribeEnd) this.unsubscribers.push(unsubscribeEnd)
      this.publish()
      return !signal.aborted
    } catch (error) {
      if (!signal.aborted) this.error = ipcErrorMessage(error) || 'Voice chat could not start'
      this.end()
      return false
    } finally {
      hold?.release()
    }
  }

  setMuted(muted: boolean): void {
    if (this.lifetime.signal.aborted || this.muted === muted) return
    this.muted = muted
    if (muted) this.captureGeneration++
    this.heard = false
    this.turnPausedReply = false
    this.interruptCandidate = false
    this.partial = ''
    // Speech cut off by muting never decides anything: the paused reply plays on.
    this.resumeHeld()
    this.syncInput()
    this.publish()
  }

  /**
   * Finishes heard speech immediately, including a word too short to have been confirmed as speech yet.
   * With no speech in progress, or only a sound during playback, it acts as tap to interrupt.
   */
  sendNow(): void {
    if (this.lifetime.signal.aborted) return
    if (this.held.size) this.confirmInterruption()
    if (this.heard || (!this.playing && this.input?.capturing())) this.sendTurn(true)
    else this.interrupt()
  }

  /** Stops this reply's audio. The target's run continues and keeps its transcript. */
  interrupt(): void {
    if (this.lifetime.signal.aborted) return
    // Stopping a cue silences cues for this turn; the reply still to come plays.
    const cueOnly = this.cueAudible && !this.audible
    if (this.reply && !cueOnly) this.reply.suppressed = true
    this.cuesSilenced = true
    this.held.clear()
    for (const speaker of this.draining) speaker.abort()
    this.audible = undefined
    this.syncInput()
    this.publish()
  }

  /**
   * Closes this voice chat once the current reply finishes speaking (`voice_chat_end`).
   * Stops listening right away so stray noise cannot interrupt the closing words or start another turn.
   */
  requestEnd(): void {
    if (this.lifetime.signal.aborted || this.endAfterReply) return
    this.endAfterReply = true
    this.captureGeneration++
    this.heard = false
    this.turnPausedReply = false
    this.interruptCandidate = false
    this.partial = ''
    this.cuesSilenced = true
    this.resumeHeld()
    this.syncInput()
    this.publish()
    if (this.draining.size > 0) this.spokeDuringEnd = true
    this.maybeFinishRequestedEnd()
  }

  end(): void {
    if (this.lifetime.signal.aborted) return
    this.clearEndGrace()
    this.captureGeneration++
    this.lifetime.abort()
    this.stopCueWarm?.()
    this.cues?.dispose()
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    for (const speaker of this.draining) speaker.abort()
    this.draining.clear()
    this.held.clear()
    this.reply = undefined
    this.audible = undefined
    this.input?.close()
    this.input = undefined
    this.microphone?.stop()
    this.microphone = undefined
    this.microphoneHold?.release()
    this.microphoneHold = undefined
    this.voiceHold?.()
    this.voiceHold = undefined
    this.partial = ''
    this.publish()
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
    if (!this.endAfterReply || this.lifetime.signal.aborted) return
    if (this.awaitingReply || this.reply || this.draining.size > 0) return
    if (this.spokeDuringEnd) {
      this.end()
      return
    }
    if (this.endGraceTimer !== undefined) return
    this.endGraceTimer = setTimeout(() => {
      this.endGraceTimer = undefined
      if (this.endAfterReply && !this.awaitingReply && !this.reply && this.draining.size === 0) this.end()
    }, this.endGraceMs)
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
    this.syncCues()
    this.onChange(this.snapshot)
  }

  /** Whether a reply or a cue is coming out of the speakers. */
  private get playing(): boolean {
    return Boolean(this.audible && !this.held.has(this.audible)) || this.cueAudible
  }

  /**
   * Sound began over playback: a reply pauses until the speech proves to be an interruption, while a cue alone
   * stops at once as before.
   */
  private holdPlayback(): void {
    if (!this.audible) {
      this.interrupt()
      return
    }
    this.turnPausedReply = true
    this.cuesSilenced = true
    for (const speaker of this.draining) this.hold(speaker)
    this.syncInput()
    this.publish()
  }

  private hold(speaker: StreamingSpeaker): void {
    if (this.held.has(speaker)) return
    this.held.add(speaker)
    speaker.setPaused(true)
  }

  /** The speech over a paused reply was real: the reply stops for good. */
  private confirmInterruption(): void {
    if (!this.held.size) return
    this.interrupt()
  }

  /** The sound over a paused reply was not an interruption: the reply plays on from where it paused. */
  private resumeHeld(): void {
    if (!this.held.size) return
    const speakers = [...this.held]
    this.held.clear()
    for (const speaker of speakers) speaker.setPaused(false)
    if (this.lifetime.signal.aborted) return
    this.syncInput()
    this.publish()
  }

  /**
   * Cues play while a spoken turn waits for its first reply words, with nothing else to hear and nobody talking.
   * Starting a wait schedules the first cue after a delay; ending it stops a cue mid-word.
   */
  private syncCues(): void {
    if (!this.cues) return
    const reply = this.reply
    this.cues.setWaiting(!this.lifetime.signal.aborted && !this.endAfterReply && Boolean(this.input) && (this.preparing > 0 || this.awaitingReply) &&
      !this.heard && !this.cuesSilenced && !reply?.speaker && !reply?.suppressed && !this.draining.size)
  }

  /**
   * Speaks one cue in the read-aloud session replies use, so a reply that starts cuts it off. A cue voiced before plays
   * at once from memory (`playCue`). Never in a transcript.
   */
  private speakCue(phrase: string): CuePlayback | null {
    const readAloud = useReadAloudStore.getState()
    // Read aloud plays one thing at a time: a message the user chose to hear wins over a cue.
    if (readAloud.activeKey) return null
    const conversation = this.target.conversation()
    const release = (): void => {
      if (this.cueRead !== read) return
      this.cueRead = undefined
      this.cueAudible = false
      if (!this.lifetime.signal.aborted) this.syncInput()
    }
    const read = readAloud.startStreaming(`voice-cue:${++this.cueCount}`, conversation && 'threadId' in conversation ? conversation.threadId : null,
      (route, options) => playCue(route, phrase, options), {
        ...(conversation && 'botId' in conversation ? { botId: conversation.botId } : {}),
        onPlaying: () => {
          if (this.lifetime.signal.aborted || !read || this.cueRead !== read) return
          this.cueAudible = true
          this.syncInput()
        },
        // A cue that fails stays quiet; the reply reports a broken voice.
        onError: () => {}
      })
    if (!read) return null
    this.cueRead = read
    void read.done.finally(release)
    return {
      done: read.done,
      abort: () => {
        read.abort()
        release()
      }
    }
  }

  private syncInput(): void {
    const playing = this.playing
    if (!playing) {
      this.playbackBegun = false
    } else if (!this.playbackBegun) {
      this.playbackBegun = true
      // A sound that began before playback is decided on the audio before it, so the speakers cannot add to it.
      if (!this.muted && !this.heard) this.input?.settle()
    }
    // The microphone stays on over playback: speech pauses a reply until its words decide (`holdPlayback`).
    const enabled = !this.muted && !this.endAfterReply
    this.microphone?.setEnabled(enabled)
    this.input?.setEnabled(enabled)
  }

  private onSpeech(event: SpeechEvent): void {
    if (!this.input || this.muted || this.endAfterReply || this.lifetime.signal.aborted) return
    switch (event) {
      case 'began':
        // Frames still being settled were captured before playback began.
        this.turnBeganWhilePlaying = this.playing && !this.input.settling()
        return
      case 'started':
        this.interruptCandidate = this.turnBeganWhilePlaying && this.playing
        this.heard = !this.interruptCandidate
        this.error = undefined
        this.turnPausedReply = false
        // Speech that began before a reply became audible holds the reply back until its words decide.
        if (this.heard && this.playing) this.holdPlayback()
        else this.publish()
        return
      case 'sustained':
        if (!this.interruptCandidate) return
        this.interruptCandidate = false
        this.heard = true
        this.holdPlayback()
        return
      case 'ended':
      case 'short':
        // A short sound is transcribed without showing as hearing; one made during playback is dropped.
        if (this.heard || (event === 'short' && !this.turnBeganWhilePlaying)) this.sendTurn()
        else {
          if (!this.cutting) this.input.drop()
          this.resumeHeld()
        }
        this.interruptCandidate = false
        this.syncInput()
        return
      case 'dropped':
        // A rejected sound was never speech.
        if (!this.heard) this.resumeHeld()
        this.syncInput()
        return
      case 'settled':
        this.syncInput()
    }
  }

  private sendTurn(sendNow = false): void {
    const { signal } = this.lifetime
    if (!this.input) return
    const generation = this.captureGeneration
    const pausedReply = this.turnPausedReply || this.held.size > 0
    this.turnPausedReply = false
    this.heard = false
    this.partial = ''
    this.preparing++
    // Cut the audio now (on Send now, once the microphone has let out what it holds). Admit messages in speech order
    // even if a provider responds out of order.
    const input = this.input
    const microphone = this.microphone
    let cut: Promise<string>
    if (sendNow && microphone) {
      this.cutting++
      cut = microphone.drain().then(() => input.finishTurn(true)).finally(() => { this.cutting-- })
    } else {
      cut = input.finishTurn(sendNow)
    }
    const text = Promise.allSettled([cut])
    this.sends = this.sends.then(async () => {
      try {
        const [result] = await text
        if (generation !== this.captureGeneration) return
        if (result.status === 'rejected') {
          this.resumeHeld()
          throw result.reason
        }
        const words = result.value.trim()
        // Send now is the user's choice to send: the reply already stopped, and every word goes.
        if (pausedReply && !sendNow) {
          // A paused reply plays on after noise or one stray word; a stop phrase alone stops it and sends nothing.
          if (!interruptsReply(words)) {
            this.resumeHeld()
            return
          }
          this.confirmInterruption()
          if (isBareStop(words)) return
        }
        if (!words) return
        // A new message: cues may speak again while it waits.
        this.cuesSilenced = false
        this.awaitingReply = true
        try {
          await this.target.send(words, { spoken: true })
          // A Quick chat has its thread once its first spoken message was taken.
          if (!signal.aborted) this.tellConversation()
        } catch (error) {
          this.awaitingReply = false
          throw error
        }
      } catch (error) {
        if (!signal.aborted) this.error = ipcErrorMessage(error) || 'The spoken message could not be sent'
      } finally {
        this.preparing--
        if (!signal.aborted) this.publish()
      }
    })
    this.publish()
  }

  private receiveReply(update: VoiceReply): void {
    if (this.lifetime.signal.aborted) return
    if (this.reply && this.reply.turnId !== update.turnId) this.finishReply(this.reply.turnId)
    const reply: Reply = this.reply ??= { turnId: update.turnId, rows: new Map(), suppressed: this.heard, stretches: 0, lastProse: '' }
    if (reply.suppressed) return
    const previous = reply.rows.get(update.rowId)
    if (previous === update.text) return
    reply.rows.set(update.rowId, update.text)
    if (update.kind === 'tool') {
      this.cues?.noteTool(update.toolCategory)
      // The words before a tool finish playing; once they drain, cues may cover the silent tool wait.
      const speaker = reply.speaker
      if (speaker) {
        reply.speaker = undefined
        speaker.finish()
        this.publish()
      }
      return
    }
    // Corrections may replace words already sent to playback. Only an extending row adds speech.
    if (previous !== undefined && !update.text.startsWith(previous)) return
    // Read from the whole row, not from what is new: a `chat-only` block may have opened before a tool ended the speaker.
    const spoken = withoutChatOnly(update.text)
    const delta = spoken.slice(previous === undefined ? 0 : withoutChatOnly(previous).length)
    if (!delta) return
    if (spoken.trim()) reply.lastProse = spoken
    const highlightKey = update.botId ? `bot-voice:${update.botId}:${update.turnId}` : `message:${update.rowId}`
    const rowChanged = reply.activeRowId !== undefined && reply.activeRowId !== update.rowId
    if (!reply.speaker) {
      const speaker = this.openReplySpeaker(update.turnId, reply, update.threadId ?? null, update.botId, highlightKey)
      if (!speaker) return
    } else if (rowChanged || reply.activeHighlightKey !== highlightKey) {
      // A new message ends the preceding Markdown block, even when it first arrived empty.
      reply.speaker.append('', 'tool')
      reply.speaker.setHighlightKey?.(highlightKey)
    }
    reply.activeRowId = update.rowId
    reply.activeHighlightKey = highlightKey
    reply.speaker!.append(delta)
  }

  private openReplySpeaker(
    turnId: string,
    reply: Reply | undefined,
    threadId: string | null,
    botId?: string,
    highlightKey?: string
  ): StreamingSpeaker | null {
    // The reply's words are ready: a cue stops before they start, and the voice is theirs.
    this.stopCueWarm?.()
    this.cues?.setWaiting(false)
    const stretchIndex = reply ? reply.stretches++ : 0
    const speaker = startStreamingSpeaker(stretchIndex ? `voice:${turnId}:${stretchIndex + 1}` : `voice:${turnId}`, threadId, {
      botId,
      highlightKey,
      onPlaying: () => {
        if (this.lifetime.signal.aborted || !speaker || !this.draining.has(speaker)) return
        this.audible = speaker
        // Sound heard as the reply becomes audible pauses it until the sound's words decide.
        if (this.heard) {
          this.turnPausedReply = true
          this.hold(speaker)
        }
        this.syncInput()
        this.publish()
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
    if (reply) reply.speaker = speaker
    this.draining.add(speaker)
    if (this.endAfterReply) {
      this.clearEndGrace()
      this.spokeDuringEnd = true
    }
    void speaker.done.finally(() => {
      this.draining.delete(speaker)
      this.held.delete(speaker)
      if (this.audible === speaker) this.audible = undefined
      if (this.lifetime.signal.aborted) return
      this.syncInput()
      this.publish()
      this.maybeFinishRequestedEnd()
    })
    return speaker
  }

  private finishReply(turnId: string, error?: string, attachments?: SpeechAttachments): void {
    if (this.lifetime.signal.aborted) return
    // A late reply ends its turn again; a message sent since then is still waiting for its own reply.
    if (!this.endedTurns.has(turnId)) this.awaitingReply = false
    this.endedTurns.add(turnId)
    if (error) this.error = error
    const reply = this.reply?.turnId === turnId ? this.reply : undefined
    if (reply) this.cues?.forgetTool()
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
        const highlightKey = botId ? `bot-voice:${botId}:${turnId}` : undefined
        const speaker = this.openReplySpeaker(turnId, reply, threadId, botId, highlightKey)
        if (speaker) {
          speaker.append(refText, 'synthetic')
          speaker.finish()
        }
      }
    } else if (reply?.speaker) {
      reply.speaker.finish()
    }
    if (reply) this.reply = undefined
    this.publish()
    this.maybeFinishRequestedEnd()
  }
}
