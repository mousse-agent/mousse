/**
 * Asking another computer's owner for a level (`accessAsks.ts`): the side that asks and the side that is asked, over a
 * line that loses, repeats and reorders what is said, as two connections that come and go do.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../src/shared/net'
import type { AccessPresetId } from '../../src/shared/net/accessPresets'
import { AskedOf, Asking, requestId, type AskedStanding } from '../../src/mms/netEngine/accessAsks'
import { engineLimits } from '../../src/mms/netEngine/limits'

const NODE = 'nod_peer' as NodeId
const LEVELS: AccessPresetId[] = ['view', 'work', 'full']
type Header = { t: string; [key: string]: unknown }

/** `asker` asks `owner`; each says what it has to while the line is up. */
class Pair {
  up = true
  /** What the owner's computer lets the asker do now: `none`, or a level. */
  level: AccessPresetId | 'none' = 'none'
  standing?: AskedStanding
  readonly line: Array<{ to: 'owner' | 'asker'; header: Header }> = []
  /** The prompts the owner saw, once each. */
  readonly prompts: string[] = []
  asking = this.newAsking()
  asked = this.newAsked()

  private newAsking(): Asking {
    return new Asking({ say: (_node, header) => this.say('owner', header), changed: () => undefined })
  }
  private newAsked(): AskedOf {
    return new AskedOf({
      say: (_node, header) => this.say('asker', header),
      standing: (_node, level) => this.standing ?? (this.level !== 'none' && LEVELS.indexOf(this.level) >= LEVELS.indexOf(level) ? 'met' : 'ask'),
      changed: () => this.look()
    })
  }
  private say(to: 'owner' | 'asker', header: Header): void {
    if (this.up) this.line.push({ to, header: JSON.parse(JSON.stringify(header)) as Header })
  }
  private look(): void {
    const shown = this.asked.shown()
    expect(shown.length).toBeLessThanOrEqual(1)
    if (shown[0] && this.prompts.at(-1) !== shown[0].request) this.prompts.push(shown[0].request)
  }
  deliver(at = 0): void {
    const [message] = this.line.splice(at, 1)
    if (!message) return
    if (message.to === 'owner') this.asked.receive(NODE, message.header)
    else this.asking.receive(NODE, message.header)
  }
  settle(): void {
    while (this.line.length) this.deliver()
  }
  cut(): void {
    this.up = false
    this.line.length = 0
  }
  /** A connection comes up: the asker says what it asks for now. */
  connect(): void {
    this.up = true
    this.say('owner', this.asking.said(NODE))
  }
  restartAsker(): void {
    this.cut()
    this.asking.stop()
    this.asking = this.newAsking()
    this.connect()
  }
  restartOwner(): void {
    this.cut()
    this.asked.stop()
    this.asked = this.newAsked()
    this.connect()
  }
  /** The owner answers the prompt it sees, if there is one. */
  answer(yes: boolean): string | undefined {
    const [shown] = this.asked.shown()
    if (!shown) return undefined
    const request = this.asked.open(NODE, shown.request)
    if (yes) this.level = shown.level
    this.asked.decide(NODE, request, yes ? 'allow' : 'not_now')
    return shown.request
  }
  get state(): string {
    const ask = this.asking.of(NODE)
    return ask ? `${ask.state} ${ask.level}` : 'none'
  }
}

let pair: Pair
beforeEach(() => {
  vi.useFakeTimers()
  pair = new Pair()
})
afterEach(() => {
  pair.asking.stop()
  pair.asked.stop()
  vi.useRealTimers()
})

describe('one request', () => {
  it('never has the number of an earlier one, also to a computer that was signed in or paired again under a new entry', () => {
    const { asking } = pair
    asking.ask(NODE, 'work')
    const answered = asking.said(NODE)
    asking.receive(NODE, { t: 'access.answer', run: answered.run, n: answered.n, decision: 'allow' })
    const again = 'nod_peer_again' as NodeId
    asking.ask(again, 'work')
    // A window that set the first one aside shows this one.
    expect(requestId(asking.said(again))).not.toBe(requestId(answered))
    asking.cancel(again)
  })

  it('waits, shows one prompt there, and is over with Allow', () => {
    pair.asking.ask(NODE, 'full')
    expect(pair.state).toBe('waiting full')
    pair.settle()
    expect(pair.asked.shown()).toEqual([{ node: NODE, request: expect.any(String), level: 'full' }])
    pair.answer(true)
    pair.settle()
    expect(pair.state).toBe('none')
    expect(pair.asked.shown()).toEqual([])
  })

  it('says no until this owner has read it, and can be made again', () => {
    pair.asking.ask(NODE, 'work')
    pair.settle()
    pair.answer(false)
    pair.settle()
    expect(pair.state).toBe('declined work')
    pair.asking.cancel(NODE)
    expect(pair.state).toBe('none')
    // Asked again at once, the prompt comes a little later: it is never dropped.
    pair.asking.ask(NODE, 'work')
    pair.settle()
    expect(pair.asked.shown()).toEqual([])
    vi.advanceTimersByTime(engineLimits().accessPromptGapMs)
    expect(pair.asked.shown()).toHaveLength(1)
    expect(pair.prompts).toHaveLength(2)
  })

  it('ends on both computers when nobody answers', () => {
    pair.asking.ask(NODE, 'work')
    pair.settle()
    vi.advanceTimersByTime(engineLimits().accessAskMs)
    pair.settle()
    expect(pair.state).toBe('expired work')
    expect(pair.asked.shown()).toEqual([])
  })

  it('ends there too when it is taken back, and an Allow after that is refused', () => {
    pair.asking.ask(NODE, 'work')
    pair.settle()
    const [{ request }] = pair.asked.shown()
    pair.asking.cancel(NODE)
    pair.settle()
    expect(pair.state).toBe('none')
    expect(pair.asked.shown()).toEqual([])
    expect(() => pair.asked.open(NODE, request)).toThrow('That request has ended.')
  })

  it('for another level takes the place of the one open, in the same prompt', () => {
    pair.asking.ask(NODE, 'work')
    pair.settle()
    pair.asking.ask(NODE, 'full')
    pair.settle()
    expect(pair.asked.shown()).toEqual([expect.objectContaining({ level: 'full' })])
    pair.answer(true)
    pair.settle()
    expect(pair.state).toBe('none')
  })

  it('made while the two are not connected is asked once they are', () => {
    pair.cut()
    pair.asking.ask(NODE, 'view')
    pair.settle()
    expect(pair.asked.shown()).toEqual([])
    pair.connect()
    pair.settle()
    expect(pair.asked.shown()).toHaveLength(1)
  })

  it('whose answer was lost gets it again, and its owner is not asked twice', () => {
    pair.asking.ask(NODE, 'view')
    pair.settle()
    pair.answer(false)
    pair.cut()
    expect(pair.state).toBe('waiting view')
    pair.connect()
    pair.settle()
    expect(pair.state).toBe('declined view')
    expect(pair.prompts).toHaveLength(1)
  })

  it('is over when its owner gives that much without the prompt', () => {
    pair.asking.ask(NODE, 'work')
    pair.settle()
    pair.level = 'full'
    pair.asked.reviewAll()
    pair.settle()
    expect(pair.state).toBe('none')
    expect(pair.asked.shown()).toEqual([])
  })

  it('that can never be met is answered at once; one that is too early waits; one of no device is gone', () => {
    pair.standing = 'never'
    pair.asking.ask(NODE, 'work')
    pair.settle()
    expect([pair.state, pair.prompts]).toEqual(['declined work', []])
    pair.standing = 'later'
    pair.asking.ask(NODE, 'work')
    pair.settle()
    expect([pair.state, pair.prompts]).toEqual(['waiting work', []])
    pair.standing = undefined
    pair.asked.reviewAll()
    expect(pair.asked.shown()).toHaveLength(1)
    pair.standing = 'gone'
    pair.asked.reviewAll()
    expect(pair.asked.shown()).toEqual([])
  })
})

describe('what is not exactly a request or an answer', () => {
  it.each([
    [{ t: 'access.asks', run: 'r', n: 1, level: 'owner' }],
    [{ t: 'access.asks', run: 'r', n: 1, level: 'none' }],
    [{ t: 'access.asks', run: 'r', n: -1, level: 'full' }],
    [{ t: 'access.asks', run: 'r', n: 1.5, level: 'full' }],
    [{ t: 'access.asks', run: '', n: 1, level: 'full' }],
    [{ t: 'access.asks', run: 'r'.repeat(65), n: 1, level: 'full' }],
    [{ t: 'access.asks', n: 1, level: 'full' }],
    [{ t: 'access.asks', run: 'r', n: 1, level: 'full', identity: 'someone else' }],
    [{ t: 'access.asks', run: 'r', n: 1, level: 'full', role: 'owner' }]
  ])('%j shows nothing', (header) => {
    pair.asked.receive(NODE, header)
    expect(pair.asked.shown()).toEqual([])
    expect(pair.line).toEqual([])
  })

  it('an answer to another request, of another run or with something more changes nothing', () => {
    pair.asking.ask(NODE, 'full')
    const { run, n } = pair.asking.said(NODE)
    for (const header of [
      { run, n: n - 1, decision: 'allow' }, { run, n: n + 1, decision: 'allow' }, { run: 'other', n, decision: 'allow' },
      { run, n, decision: 'yes' }, { run, n, decision: 'allow', level: 'full' }, { run, n }
    ]) pair.asking.receive(NODE, { t: 'access.answer', ...header })
    expect(pair.state).toBe('waiting full')
  })
})

describe('over any line', () => {
  /** The same numbers for the same seed, so a failure can be run again. */
  function random(seed: number): (below: number) => number {
    let state = seed + 1
    return (below) => {
      state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d)
      state = Math.imul(state ^ (state >>> 12), 0x297a2d39)
      return ((state ^= state >>> 15) >>> 0) % below
    }
  }

  it('both sides agree in the end, and only its owner ever gives a level', () => {
    const met = new Set<string>()
    for (let seed = 0; seed < 1500; seed++) {
      pair = new Pair()
      const next = random(seed), did: string[] = []
      const allowed = new Set<string>(), declined = new Set<string>()
      for (let step = 0; step < 40; step++) {
        const before = pair.level
        const [shown] = pair.asked.shown()
        const act = next(14)
        did.push(String(act))
        if (act <= 1) pair.asking.ask(NODE, LEVELS[next(3)]!)
        else if (act === 2) pair.asking.cancel(NODE)
        else if (act === 3) { const id = pair.answer(true); if (id) allowed.add(id) }
        else if (act === 4) { const id = pair.answer(false); if (id) declined.add(id) }
        else if (act === 5) pair.cut()
        else if (act === 6) pair.connect()
        else if (act === 7) vi.advanceTimersByTime(engineLimits().accessPromptGapMs / 2)
        else if (act === 8) vi.advanceTimersByTime(engineLimits().accessAskMs / 3)
        else if (act === 9 && pair.line.length) pair.line.push(pair.line[next(pair.line.length)]!)
        else if (act === 10 && next(4)) pair.connect()
        else if (act === 10 && next(2)) pair.restartAsker()
        else if (act === 10) {
          // An answer lost with the owner's Mousse is asked for again.
          pair.restartOwner()
          declined.clear()
        }
        else pair.deliver(next(Math.max(1, pair.line.length)))
        if (act !== 3) expect(pair.level, did.join(' ')).toBe(before)
        else if (pair.level !== before) expect(pair.level).toBe(shown?.level)
      }
      // The line comes back and stays: what each side shows is the same request, or neither shows one.
      pair.connect()
      pair.settle()
      vi.advanceTimersByTime(engineLimits().accessPromptGapMs)
      pair.settle()
      const { run, n, level } = pair.asking.said(NODE)
      expect(pair.asked.shown(), `seed ${seed}: ${did.join(' ')}`).toEqual(level ? [{ node: NODE, request: requestId({ run, n }), level }] : [])
      // Nothing its owner answered is shown again while its Mousse runs.
      const again = pair.asked.shown().map(({ request }) => request).filter((id) => allowed.has(id) || declined.has(id))
      expect(again, `seed ${seed}`).toEqual([])
      met.add(pair.state.split(' ')[0]!)
      pair.asking.stop()
      pair.asked.stop()
    }
    expect([...met].sort()).toEqual(['declined', 'expired', 'none', 'waiting'])
  })
})
