/**
 * Short spoken updates while voice chat waits for a reply ("Let me check that for you."), so a long wait does not
 * sound like a crash. Voice chat makes them itself: the model never writes them, and they never enter a transcript.
 */

/** What the wait looks like when a cue is due. */
export type CueContext = 'thinking' | 'checking' | 'working' | 'long'

export const CUE_PHRASES: Readonly<Record<CueContext, readonly string[]>> = {
  /** The first cue, while nothing has happened yet. */
  thinking: ['Let me think about that.', 'One moment.', 'Hmm, let me think.', 'Give me a second.', 'Thinking it over.'],
  /** The first cue after a tool started, or a later one after another tool started. */
  checking: ['Let me check that for you.', 'Looking into it.', 'Let me look that up.', 'Checking now.', 'One sec, let me check.'],
  /** Later cues. */
  working: ['Still working on it.', "I'm still on it.", 'Still going, thanks for waiting.', 'Working on it.', 'Still at it.'],
  /** Later cues once the wait has run long. */
  long: [
    "This is taking a little longer, but I'm still on it.",
    'Still working. Thanks for your patience.',
    "Bear with me, I'm still going.",
    "Still at it. I'll tell you as soon as I have something."
  ]
}

export interface CueTiming {
  /** Silence before the first cue; replies that start sooner get none. */
  initialDelayMs: number
  /** Silence after each cue before the next one; the last entry repeats. */
  followUpMs: readonly number[]
  /** From the start of the wait, after which later cues say it is taking a while. */
  longAfterMs: number
}

export const CUE_TIMING: CueTiming = {
  initialDelayMs: 4_000,
  followUpMs: [12_000, 18_000, 25_000, 30_000],
  longAfterMs: 45_000
}

/** A cue being spoken. */
export interface CuePlayback {
  done: Promise<void>
  abort: () => void
}

export interface ProcessingCuesOptions {
  /** Speaks one phrase, or returns null when no voice can speak it. */
  speak: (phrase: string) => CuePlayback | null
  timing?: CueTiming
  random?: () => number
  now?: () => number
}

/**
 * Picks phrases at random from each context, using every phrase of a context before any repeats and never the
 * phrase it picked last.
 */
export function createCuePicker(random: () => number = Math.random): (context: CueContext) => string {
  const unused = new Map<CueContext, string[]>()
  let last: string | undefined
  return (context) => {
    let pool = unused.get(context)
    if (!pool?.length) {
      pool = CUE_PHRASES[context].filter((phrase) => phrase !== last)
      unused.set(context, pool)
    }
    const [phrase] = pool.splice(Math.min(pool.length - 1, Math.floor(random() * pool.length)), 1)
    last = phrase
    return phrase!
  }
}

/**
 * Schedules cues for one voice chat. Its owner says when it waits for a reply and when a tool starts; anything that
 * ends the wait (reply text, a user's speech, a tap, the end of the session) stops a cue mid-word.
 */
export class ProcessingCues {
  private readonly speak: ProcessingCuesOptions['speak']
  private readonly timing: CueTiming
  private readonly now: () => number
  private readonly pick: (context: CueContext) => string
  private waiting = false
  private waitStarted = 0
  private spokenThisWait = 0
  private toolSinceCue = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private playback: CuePlayback | undefined

  constructor({ speak, timing = CUE_TIMING, random = Math.random, now = Date.now }: ProcessingCuesOptions) {
    this.speak = speak
    this.timing = timing
    this.now = now
    this.pick = createCuePicker(random)
  }

  /** Whether a cue is being spoken. */
  get speaking(): boolean {
    return this.playback !== undefined
  }

  /** Starts a wait with the initial delay, or ends one and stops its cue. Repeating the current value does nothing. */
  setWaiting(waiting: boolean): void {
    if (waiting === this.waiting) return
    this.waiting = waiting
    this.clear()
    if (!waiting) return
    this.waitStarted = this.now()
    this.spokenThisWait = 0
    this.toolSinceCue = false
    this.schedule(this.timing.initialDelayMs)
  }

  /** A tool started during the wait: the next cue says it is checking. */
  noteTool(): void {
    if (this.waiting) this.toolSinceCue = true
  }

  /** Stops for good, as at the end of voice chat. */
  dispose(): void {
    this.setWaiting(false)
  }

  private clear(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    const playback = this.playback
    this.playback = undefined
    playback?.abort()
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => this.cue(), delay)
  }

  private context(): CueContext {
    if (this.toolSinceCue) return 'checking'
    if (!this.spokenThisWait) return 'thinking'
    return this.now() - this.waitStarted >= this.timing.longAfterMs ? 'long' : 'working'
  }

  private cue(): void {
    this.timer = undefined
    if (!this.waiting) return
    const phrase = this.pick(this.context())
    const playback = this.speak(phrase)
    // No voice can speak: stay quiet for the rest of this wait.
    if (!playback) return
    this.playback = playback
    this.spokenThisWait++
    this.toolSinceCue = false
    void playback.done.finally(() => {
      if (this.playback !== playback) return
      this.playback = undefined
      const { followUpMs } = this.timing
      this.schedule(followUpMs[Math.min(this.spokenThisWait - 1, followUpMs.length - 1)]!)
    })
  }
}
