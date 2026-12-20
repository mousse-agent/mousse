/**
 * Short spoken updates while voice chat waits for a reply ("Let me check that for you."), so a long wait does not
 * sound like a crash. Voice chat makes them itself: the model never writes them, and they never enter a transcript.
 */

/** What the wait looks like when a cue is due. */
export type CueContext = 'thinking' | 'checking' | 'working' | 'long' | ToolCueContext

/** What a running tool does, as far as a cue says it. */
export type ToolCueCategory = 'search' | 'read' | 'command' | 'browser' | 'thread' | 'generic'
type ToolCueContext = 'tool-search' | 'tool-read' | 'tool-command' | 'tool-browser' | 'tool-thread'

/**
 * Sorts a tool by its name or row kind (`web_search`, `Bash`, `read_file`, `browser_open`, `thread_read`,
 * `claude_tool_call`...). Unknown tools are generic.
 */
export function toolCueCategory(name: string | undefined): ToolCueCategory {
  const n = (name ?? '').toLowerCase()
  if (!n) return 'generic'
  if (/browser|navigate|screenshot|page/.test(n)) return 'browser'
  if (/web_?search|websearch|web_?fetch|webfetch|search_exa|fetch_exa|google/.test(n)) return 'search'
  if (/thread|subagent|delegat|message_parent/.test(n)) return 'thread'
  if (/bash|shell|command|exec|terminal|run_?script|powershell/.test(n)) return 'command'
  if (/read|grep|glob|search|find|list|file|ls\b|view|open/.test(n)) return 'read'
  return 'generic'
}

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
  ],
  'tool-search': ['Searching the web for that.', 'Looking that up online.', 'Checking online.', 'Searching for that now.'],
  'tool-read': ['Checking the files.', 'Looking through the code.', 'Reading through that now.', 'Having a look at the files.'],
  'tool-command': ['Running that now.', 'Checking the output.', 'Running a quick check.', 'Let me run that.'],
  'tool-browser': ['Checking the page.', 'Looking at the page now.', 'Having a look at the page.'],
  'tool-thread': ['Checking that thread.', 'Looking at that thread now.', 'Checking in on that thread.']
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
  initialDelayMs: 2_500,
  followUpMs: [9_000, 14_000, 20_000, 25_000],
  longAfterMs: 35_000
}

/** A cue being spoken. */
export interface CuePlayback {
  done: Promise<void>
  abort: () => void
}

export interface ProcessingCuesOptions {
  /** Speaks one phrase, or returns null when no voice can speak it. */
  speak: (phrase: string) => CuePlayback | null
  /** Whether a phrase can play at once; a cue picks one of those when it can. */
  ready?: (phrase: string) => boolean
  timing?: CueTiming
  random?: () => number
  now?: () => number
}

/**
 * Picks phrases at random from each context, using every phrase of a context before any repeats and never the
 * phrase it picked last. Phrases that can play at once (`ready`) go first.
 */
export function createCuePicker(
  random: () => number = Math.random,
  ready: (phrase: string) => boolean = () => false
): (context: CueContext) => string {
  const unused = new Map<CueContext, string[]>()
  let last: string | undefined
  return (context) => {
    let pool = unused.get(context)
    if (!pool?.length) {
      pool = CUE_PHRASES[context].filter((phrase) => phrase !== last)
      unused.set(context, pool)
    }
    const readyNow = pool.filter(ready)
    const choices = readyNow.length ? readyNow : pool
    const phrase = choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))]!
    pool.splice(pool.indexOf(phrase), 1)
    last = phrase
    return phrase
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
  private toolCategory: ToolCueCategory = 'generic'
  private timer: ReturnType<typeof setTimeout> | undefined
  private playback: CuePlayback | undefined

  constructor({ speak, ready, timing = CUE_TIMING, random = Math.random, now = Date.now }: ProcessingCuesOptions) {
    this.speak = speak
    this.timing = timing
    this.now = now
    this.pick = createCuePicker(random, ready)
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
    if (!waiting) {
      this.forgetTool()
      return
    }
    this.waitStarted = this.now()
    this.spokenThisWait = 0
    this.schedule(this.timing.initialDelayMs)
  }

  /**
   * A tool started: the next cue of this wait, or of the wait it opens (a tool often ends the words before it), says
   * what it is checking.
   */
  noteTool(category: ToolCueCategory = 'generic'): void {
    this.toolSinceCue = true
    this.toolCategory = category
  }

  /** The turn ended: a tool noted outside a wait does not carry into the next one. */
  forgetTool(): void {
    this.toolSinceCue = false
    this.toolCategory = 'generic'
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
    if (this.toolSinceCue) return this.toolCategory === 'generic' ? 'checking' : `tool-${this.toolCategory}`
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
