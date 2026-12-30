/**
 * Where one voice chat stands: one state at a time, changed only by the events below, and only as `VOICE_TURN_TABLE`
 * allows. Mute and End are not states of a turn: they work in any of them (`VoiceSession`).
 */
export type VoiceTurnState =
  /** Nothing said, nothing awaited. */
  | 'listening'
  /** The person speaks, or something sounds like it: a reply plays on under it once no words are heard in it. */
  | 'hearing'
  /** A reply is paused: the person made a sound over it, and its words are not decided yet. */
  | 'held'
  /** Speech to text is working on what was said. */
  | 'deciding'
  /** Real words are on their way to the agent. */
  | 'sending'
  /** The agent has the words, and no sound of the answer has come yet. */
  | 'waiting'
  | 'speaking'
  /** The conversation waits on a question or an approval that is answered on screen. */
  | 'needs-you'

/** `id` names one utterance, from the pause that ends it until it is saved or proves to be nothing. */
export type VoiceTurnEvent =
  | { type: 'hear' }
  /** The sound was no speech after all. */
  | { type: 'unhear' }
  /** Speech to text heard the sound so far, and no words in it: the reply it paused plays on, while it is still listened to. */
  | { type: 'no-words' }
  /** There are words in it after all. */
  | { type: 'some-words' }
  /** Speech to text takes too long to say what was heard: the reply it paused plays on until it does. */
  | { type: 'late' }
  /** The pause that ends what was said. */
  | { type: 'pause'; id: string }
  /** It held no words, or only an "okay": what it paused carries on. */
  | { type: 'nothing'; id: string }
  /** It held real words: the reply they were said over is dropped. */
  | { type: 'words'; id: string }
  | { type: 'saved'; id: string }
  /** `awaiting`, here and below: the conversation still owes an answer to something said before. */
  | { type: 'refused'; id: string; awaiting: boolean }
  /** The reply is dropped with nothing sent: a bare "stop" (`id`), or a tap. */
  | { type: 'stop'; id?: string }
  /** The first sound of a reply. */
  | { type: 'sound' }
  /** The reply has no more to play for now. */
  | { type: 'quiet'; awaiting: boolean }
  | { type: 'card-open' }
  /** The last open card closed, however it closed. */
  | { type: 'card-closed'; awaiting: boolean }
  /** The awaited turn ended with nothing left to play. */
  | { type: 'ended' }
  /** The answer will not come soon: paused by a limit, behind something else in the queue, or its computer is offline. */
  | { type: 'stalled' }

/** Every change there is. An event missing from a state, or an outcome missing from its list, is refused. */
export const VOICE_TURN_TABLE: Record<VoiceTurnState, Partial<Record<VoiceTurnEvent['type'], readonly VoiceTurnState[]>>> = {
  listening: {
    hear: ['hearing'],
    pause: ['deciding'],
    sound: ['speaking'],
    'card-open': ['needs-you']
  },
  hearing: {
    unhear: ['listening', 'waiting', 'needs-you', 'deciding', 'sending', 'speaking'],
    'some-words': ['held'],
    // The reply played to its end under a sound without words.
    quiet: ['hearing'],
    pause: ['deciding', 'sending'],
    sound: ['held'],
    // Something said just before is decided, saved or refused while the person speaks on.
    nothing: ['hearing'],
    words: ['hearing'],
    stop: ['hearing'],
    saved: ['hearing'],
    refused: ['hearing'],
    'card-open': ['hearing'],
    'card-closed': ['hearing'],
    ended: ['hearing'],
    stalled: ['hearing']
  },
  held: {
    hear: ['held'],
    'no-words': ['hearing'],
    late: ['deciding'],
    unhear: ['speaking', 'needs-you', 'held'],
    pause: ['held'],
    sound: ['held'],
    nothing: ['speaking', 'needs-you', 'held'],
    words: ['sending', 'hearing'],
    stop: ['listening', 'needs-you', 'hearing', 'deciding'],
    quiet: ['hearing', 'deciding'],
    'card-open': ['held'],
    'card-closed': ['held']
  },
  deciding: {
    // `held`: over a reply that plays on, under a sound without words or while speech to text is late.
    hear: ['hearing', 'held'],
    pause: ['deciding', 'held'],
    sound: ['held'],
    quiet: ['deciding'],
    nothing: ['listening', 'waiting', 'needs-you', 'deciding', 'speaking'],
    words: ['sending'],
    stop: ['listening', 'needs-you', 'deciding'],
    'card-open': ['deciding'],
    'card-closed': ['deciding'],
    ended: ['deciding'],
    stalled: ['deciding']
  },
  sending: {
    hear: ['hearing'],
    pause: ['sending'],
    // Said just after the words on their way, and decided meanwhile.
    nothing: ['sending'],
    words: ['sending'],
    stop: ['sending'],
    saved: ['waiting', 'needs-you', 'deciding', 'sending'],
    refused: ['listening', 'waiting', 'needs-you', 'deciding', 'sending'],
    'card-open': ['sending'],
    'card-closed': ['sending'],
    ended: ['sending'],
    stalled: ['sending']
  },
  waiting: {
    hear: ['hearing'],
    pause: ['deciding'],
    sound: ['speaking'],
    'card-open': ['needs-you'],
    ended: ['listening'],
    stalled: ['listening']
  },
  speaking: {
    hear: ['held'],
    pause: ['held'],
    sound: ['speaking'],
    stop: ['listening'],
    // `waiting`: the turn goes on (a tool runs) after what it said so far.
    quiet: ['listening', 'waiting'],
    'card-open': ['needs-you']
  },
  'needs-you': {
    hear: ['hearing', 'held'],
    pause: ['deciding', 'held'],
    // What the agent said before its question may still play.
    sound: ['needs-you'],
    stop: ['needs-you'],
    quiet: ['needs-you'],
    'card-closed': ['listening', 'waiting', 'speaking'],
    ended: ['needs-you'],
    stalled: ['needs-you']
  }
}

/** What a state is told from. More than one can hold at once: a reply plays while a card opens. */
export interface VoiceTurnFacts {
  hearing: boolean
  /** Each utterance not decided or not saved yet. */
  utterances: ReadonlyMap<string, 'deciding' | 'sending'>
  /** A reply comes out of the speakers, or did until `held`. */
  playing: boolean
  held: boolean
  waiting: boolean
  card: boolean
}

export function voiceTurnState({ hearing, utterances, playing, held, waiting, card }: VoiceTurnFacts): VoiceTurnState {
  if (held) return 'held'
  if (hearing) return 'hearing'
  const going = [...utterances.values()]
  if (going.includes('sending')) return 'sending'
  if (going.length) return 'deciding'
  if (card) return 'needs-you'
  if (playing) return 'speaking'
  return waiting ? 'waiting' : 'listening'
}

/** What `event` makes of `facts`, before the table is asked; null when it does not apply to them. */
export function voiceTurnChange(facts: VoiceTurnFacts, event: VoiceTurnEvent): VoiceTurnFacts | null {
  const without = (id: string | undefined): VoiceTurnFacts['utterances'] => new Map([...facts.utterances].filter(([key]) => key !== id))
  /** The paused reply plays on once nothing said over it is undecided. */
  const settled = (after: VoiceTurnFacts): VoiceTurnFacts => after.held && !after.hearing && !after.utterances.size ? { ...after, held: false } : after
  switch (event.type) {
    case 'hear':
      return facts.hearing ? null : { ...facts, hearing: true, held: facts.playing }
    case 'unhear':
      return facts.hearing ? settled({ ...facts, hearing: false }) : null
    case 'no-words':
      return facts.hearing && facts.held && !facts.utterances.size ? { ...facts, held: false } : null
    case 'late':
      return facts.held && !facts.hearing ? { ...facts, held: false } : null
    case 'some-words':
      return facts.hearing && facts.playing && !facts.held ? { ...facts, held: true } : null
    case 'pause':
      // A reply that plays on under a sound without words is not paused for its end.
      return facts.utterances.has(event.id) ? null : { ...facts, hearing: false, held: facts.hearing ? facts.held : facts.playing, utterances: new Map(facts.utterances).set(event.id, 'deciding') }
    case 'nothing':
      return facts.utterances.get(event.id) === 'deciding' ? settled({ ...facts, utterances: without(event.id) }) : null
    case 'words':
      return facts.utterances.get(event.id) === 'deciding'
        ? { ...facts, utterances: new Map(facts.utterances).set(event.id, 'sending'), playing: false, held: false, waiting: false } : null
    case 'saved':
      return facts.utterances.get(event.id) === 'sending' ? { ...facts, utterances: without(event.id), waiting: true } : null
    case 'refused':
      return facts.utterances.get(event.id) === 'sending' ? { ...facts, utterances: without(event.id), waiting: event.awaiting } : null
    case 'stop':
      if (event.id === undefined ? !facts.playing : facts.utterances.get(event.id) !== 'deciding') return null
      return { ...facts, utterances: without(event.id), playing: false, held: false, waiting: false }
    case 'sound':
      // Words on their way drop the reply that was being written: no sound of it may come after them. A reply that starts
      // under speech, or before it is decided, is held from its first sound.
      return [...facts.utterances.values()].includes('sending') ? null : { ...facts, playing: true, waiting: false, held: facts.hearing || facts.utterances.size > 0 }
    case 'quiet':
      return facts.playing ? { ...facts, playing: false, held: false, waiting: event.awaiting } : null
    case 'card-open':
      return facts.card ? null : { ...facts, card: true }
    case 'card-closed':
      return facts.card ? { ...facts, card: false, waiting: event.awaiting && !facts.playing } : null
    case 'ended':
    case 'stalled':
      return facts.waiting ? { ...facts, waiting: false } : null
  }
}

export const QUIET: VoiceTurnFacts = { hearing: false, utterances: new Map(), playing: false, held: false, waiting: false, card: false }

/** One voice chat's turn. */
export class VoiceTurn {
  private facts = QUIET

  get state(): VoiceTurnState { return voiceTurnState(this.facts) }
  get hearing(): boolean { return this.facts.hearing }
  /** A reply is paused until what was said over it is decided. */
  get held(): boolean { return this.facts.held }
  get waiting(): boolean { return this.facts.waiting }
  get card(): boolean { return this.facts.card }
  /** Something said is not decided or not saved yet. */
  get undecided(): boolean { return this.facts.utterances.size > 0 }

  /** Makes the change `event` stands for. False, with nothing changed, when the table does not allow it. */
  apply(event: VoiceTurnEvent): boolean {
    const allowed = VOICE_TURN_TABLE[this.state][event.type]
    const after = allowed ? voiceTurnChange(this.facts, event) : null
    if (!after || !allowed!.includes(voiceTurnState(after))) return false
    this.facts = after
    return true
  }
}
