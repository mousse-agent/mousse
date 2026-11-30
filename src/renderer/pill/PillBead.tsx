import { BotFace, type BotFaceState } from '../components/bots/face/BotFace'
import { Activity } from '../lib/icons'
import type { BotLook } from '../../shared/bots/personal/look'
import type { PillSigns } from './pillStore'

/** The dot at the bead's top corner: one at a time, the most pressing first. */
export type PillDot = 'recording' | 'waiting' | 'replyReady'

export function dotOf(signs: PillSigns): PillDot | null {
  if (signs.recording) return 'recording'
  if (signs.waiting) return 'waiting'
  if (signs.replyReady) return 'replyReady'
  return null
}

/** The face's pose for the signs: working and waiting show in the face as they do in Chats. */
export function faceStateOf(signs: PillSigns): BotFaceState {
  if (signs.waiting) return 'needs_you'
  if (signs.working) return 'working'
  return 'idle'
}

const SIGN_WORDS: Array<[keyof PillSigns, string]> = [
  ['recording', 'recording'],
  ['waiting', 'waiting for you'],
  ['working', 'working'],
  ['replyReady', 'reply ready']
]

/** The bead's accessible name: the bot's name, then its signs ("Mousse, waiting for you"). */
export function beadLabel(name: string, signs: PillSigns): string {
  return [name, ...SIGN_WORDS.filter(([key]) => signs[key]).map(([, words]) => words)].join(', ')
}

/**
 * The bot's face in the bead, still (rule 11), with its signs: the Activity sticker while working, and at the top
 * corner the recording dot, the amber "Waiting for you" dot or the unread dot of a reply that is ready. Voice chat
 * gives the pose (`face`: listening, thinking, speaking); waiting for you still wins.
 */
export function PillBead({ name, look, signs, diameter, face }: { name: string; look: BotLook; signs: PillSigns; diameter: number; face?: BotFaceState }) {
  const dot = dotOf(signs)
  const state = face && !signs.waiting ? face : faceStateOf(signs)
  return (
    <span className="pill-bead" role="img" aria-label={beadLabel(name, signs)} style={{ width: diameter, height: diameter }}>
      <BotFace className="pill-bead-face" look={look} state={state} size={Math.round(diameter * 1.06)} view="head" still />
      {dot && <span className="pill-bead-dot" data-sign={dot} />}
      {signs.working && (
        <span className="pill-bead-sticker" data-sign="working">
          <Activity size={9} strokeWidth={2.4} aria-hidden="true" />
        </span>
      )}
    </span>
  )
}
