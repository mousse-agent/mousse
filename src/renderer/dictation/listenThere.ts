import type { SentWords } from '../../shared/recordingSender'
import { PHONE_SPEECH_PCM, PHONE_SPEECH_PCM_RATE } from '../../shared/speechRelay'
import { isFinalRefusal, sendRecording } from '../speech/remoteSpeechClient'
import { pcmOfSamples } from '../speechRelay/audioEncoding'
import type { LiveTranscription } from './liveTranscription'
import { MissingSpeech } from './missingSpeech'
import { capturePcm } from './pcmCapture'

/** Sound goes out in pieces of at least this much, so a fast link does not get many tiny ones. */
const PIECE_SECONDS = 0.25

interface ThereOptions {
  /** Receives all of the turn's words so far, null for none, and whether that turn is still being recorded. */
  onWords: (words: SentWords | null, current: boolean) => void
  capture?: typeof capturePcm
  /** A turn is sent only once it has this much sound or ended, so a cough is not. The first is opened at once without it. */
  holdSeconds?: number
}

/**
 * Transcribes while the user speaks on another connected computer: the sound goes there as it is recorded, and the
 * words come back. A link that breaks is waited for (`RecordingSender`), so nothing said meanwhile is lost.
 */
export async function listenThere(
  node: string,
  stream: MediaStream,
  { onWords, capture = capturePcm, holdSeconds = 0 }: ThereOptions
): Promise<LiveTranscription> {
  const freshTurn = () => ({ sender: null as ReturnType<typeof sendRecording> | null, held: [] as Float32Array[], heldSamples: 0, heard: '' })
  type Turn = ReturnType<typeof freshTurn>
  let current = freshTurn()
  let listening = true
  let cancelled = false

  const open = (turn: Turn) =>
    (turn.sender ??= sendRecording(node, { mimeType: PHONE_SPEECH_PCM }, (words) => {
      turn.heard = words.settled + words.open
      onWords(turn.heard ? words : null, turn === current)
    }))
  const send = (turn: Turn): void => {
    const sender = open(turn)
    for (const samples of turn.held.splice(0)) sender.add(pcmOfSamples(samples))
    turn.heldSamples = 0
  }
  const finishTurn = async (turn: Turn): Promise<string> => {
    if (!turn.sender && !turn.heldSamples) return ''
    send(turn)
    try {
      return await open(turn).finish()
    } catch (error) {
      // Not to be sent again, and the device may be somebody else's by now: they do not get the words either.
      if (isFinalRefusal(error)) throw error
      throw new MissingSpeech(error, turn.heard, () => finishTurn(turn))
    }
  }

  const pcm = await capture(stream, PHONE_SPEECH_PCM_RATE, (samples) => {
    if (!listening) return
    current.held.push(samples)
    current.heldSamples += samples.length
    if (current.heldSamples >= (current.sender ? PIECE_SECONDS : Math.max(PIECE_SECONDS, holdSeconds)) * PHONE_SPEECH_PCM_RATE) send(current)
  })
  if (!holdSeconds) open(current)

  return {
    flush: () => {
      const turn = current
      current = freshTurn()
      return finishTurn(turn)
    },
    ending: () => undefined,
    discard: () => {
      current.sender?.cancel()
      current = freshTurn()
    },
    finish: () => {
      const captured = pcm.flush().then(() => {
        listening = false
        pcm.close()
      })
      // A cancel while the last sound came in: sending it would start the recording again.
      return { captured, text: captured.then(() => (cancelled ? '' : finishTurn(current))) }
    },
    cancel: () => {
      listening = false
      cancelled = true
      current.sender?.cancel()
      pcm.close()
    }
  }
}
