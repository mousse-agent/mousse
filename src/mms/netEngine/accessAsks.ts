import { randomUUID } from 'node:crypto'
import { NetError } from '../../shared/net/errors'
import type { NodeId } from '../../shared/net'
import type { AccessAsk } from '../../shared/netEngine/deviceAccess'
import type { AskedLevel } from '../../shared/access'
import { engineLimits } from './limits'

/**
 * Asking another computer's owner for a level there (`docs/plans/access-by-device.md`). What this computer asks for now is
 * a state, not an event: it is said as a whole on every exchange that opens and with each change, numbered, so one that
 * is repeated, late or lost on the way changes nothing. Nothing said here gives a level: only the owner's Allow does.
 *
 * - `access.asks {run, n, level?}`: what the sender asks for now; nothing, without a level. `run` names the sender's
 *   run, `n` grows with each change in it, whoever it is said to: a computer paired again is asked under a new number.
 * - `access.answer {run, n, decision}`: the answer to that one, said again when it is said again.
 */
export type AccessDecision = 'allow' | 'not_now' | 'expired'

const ID = /^[A-Za-z0-9_-]{1,64}$/
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0

/** Exactly these keys, so a message with anything more (an identity, a role) changes nothing. */
export const only = (header: Record<string, unknown>, keys: readonly string[]): boolean => {
  const own = Object.keys(header)
  return own.length === keys.length && own.every((key) => keys.includes(key))
}

const later = (run: () => void, ms: number): ReturnType<typeof setTimeout> => {
  const timer = setTimeout(run, ms)
  timer.unref?.()
  return timer
}

export interface AskingPort {
  /** Says it on every exchange open with `node`; one that opens later says it then (`Asking.said`). */
  say(node: NodeId, header: { t: string; [key: string]: unknown }): void
  changed(): void
}

interface Asked {
  n: number
  level: AskedLevel
  state: Exclude<AccessAsk['state'], 'none'>
  timer?: ReturnType<typeof setTimeout>
}

/** The asking side: at most one request to each computer, until its owner answers, it is cancelled or nobody answers. */
export class Asking {
  private readonly run = randomUUID()
  private changes = 0
  /** The number of the last change said to each. */
  private readonly turns = new Map<NodeId, number>()
  private readonly asks = new Map<NodeId, Asked>()

  constructor(private readonly port: AskingPort) {}

  of(node: NodeId): Exclude<AccessAsk, { state: 'none' }> | undefined {
    const ask = this.asks.get(node)
    return ask && { state: ask.state, level: ask.level }
  }

  nodes(): NodeId[] {
    return [...this.asks.keys()]
  }

  /** What is said to `node` now. */
  said(node: NodeId): { t: 'access.asks'; run: string; n: number; level?: AskedLevel } {
    const ask = this.asks.get(node)
    return { t: 'access.asks', run: this.run, n: this.turns.get(node) ?? 0, ...(ask?.state === 'waiting' ? { level: ask.level } : {}) }
  }

  /** Asks for `level`; another level takes the place of the one asked for. */
  ask(node: NodeId, level: AskedLevel): void {
    const before = this.asks.get(node)
    if (before?.state === 'waiting' && before.level === level) return
    clearTimeout(before?.timer)
    const ask: Asked = { n: this.turn(node), level, state: 'waiting' }
    ask.timer = later(() => this.end(node, ask, 'expired'), engineLimits().accessAskMs)
    this.asks.set(node, ask)
    this.port.say(node, this.said(node))
    this.port.changed()
  }

  /** The owner here takes the request back, or has read how it ended. */
  cancel(node: NodeId): void {
    if (this.drop(node)) this.port.changed()
  }

  /** The request is over, whatever it was: withdrawn, or its level is there now. */
  drop(node: NodeId): boolean {
    const ask = this.asks.get(node)
    if (!ask) return false
    clearTimeout(ask.timer)
    this.asks.delete(node)
    if (ask.state === 'waiting') {
      this.turn(node)
      this.port.say(node, this.said(node))
    }
    return true
  }

  /** An answer counts only for the request open now. */
  receive(node: NodeId, header: Record<string, unknown>): void {
    const ask = this.asks.get(node)
    if (!only(header, ['t', 'run', 'n', 'decision']) || header.run !== this.run || ask?.state !== 'waiting' || header.n !== ask.n) return
    if (header.decision === 'allow') this.cancel(node)
    else if (header.decision === 'not_now') this.end(node, ask, 'declined')
    else if (header.decision === 'expired') this.end(node, ask, 'expired')
  }

  stop(): void {
    for (const { timer } of this.asks.values()) clearTimeout(timer)
    this.asks.clear()
  }

  private end(node: NodeId, ask: Asked, state: 'declined' | 'expired'): void {
    if (this.asks.get(node) !== ask || ask.state !== 'waiting') return
    clearTimeout(ask.timer)
    ask.state = state
    this.turn(node)
    this.port.say(node, this.said(node))
    this.port.changed()
  }

  private turn(node: NodeId): number {
    this.turns.set(node, ++this.changes)
    return this.changes
  }
}

/**
 * What a request can come to here now: `met`, the level is there already; `never`, this owner can't give it; `later`,
 * the pairing is still being made; `gone`, there is no such pairing.
 */
export type AskedStanding = 'ask' | 'met' | 'never' | 'later' | 'gone'

export interface AskedPort {
  say(node: NodeId, header: { t: string; [key: string]: unknown }): void
  standing(node: NodeId, level: AskedLevel): AskedStanding
  changed(): void
}

/** What a computer asks this owner for, as it last said. */
export interface AskedRequest {
  run: string
  n: number
  level?: AskedLevel
  /** The owner sees it (the Allow prompt). */
  shown?: true
  decision?: AccessDecision
  /** A yes to it is being carried out: no other answer counts any more. */
  giving?: boolean
  /** Its end while it is shown, else when it may be shown. */
  timer?: ReturnType<typeof setTimeout>
}

export const requestId = (request: Pick<AskedRequest, 'run' | 'n'>): string => `${request.run}.${request.n}`

/** The asked side: at most one prompt for each computer, answered once. */
export class AskedOf {
  private readonly requests = new Map<NodeId, AskedRequest>()
  private readonly lastShown = new Map<NodeId, number>()

  constructor(private readonly port: AskedPort) {}

  receive(node: NodeId, header: Record<string, unknown>): void {
    const { run, n, level } = header
    if (!only(header, level === undefined ? ['t', 'run', 'n'] : ['t', 'run', 'n', 'level'])) return
    if (typeof run !== 'string' || !ID.test(run) || !isCount(n)) return
    if (level !== undefined && level !== 'read' && level !== 'full') return
    const before = this.requests.get(node)
    if (before?.run === run && n <= before.n) {
      // Said again: its answer did not get there, say. An older one is over.
      if (n === before.n && before.decision) this.reply(node, before)
      return
    }
    clearTimeout(before?.timer)
    const request: AskedRequest = { run, n, ...(level ? { level } : {}) }
    this.requests.set(node, request)
    // The prompt the owner sees now is for this one from here on.
    if (before?.shown && level) this.lastShown.delete(node)
    this.review(node)
    if (before?.shown) this.port.changed()
  }

  /** After any change here: a request whose level is there now is answered, one that can be shown is. */
  review(node: NodeId): void {
    const request = this.requests.get(node)
    if (!request?.level || request.decision) return
    const standing = this.port.standing(node, request.level)
    if (standing === 'gone') {
      clearTimeout(request.timer)
      this.requests.delete(node)
      if (request.shown) this.port.changed()
      return
    }
    if (standing === 'met') return this.decide(node, request, 'allow')
    if (standing === 'never') return this.decide(node, request, 'not_now')
    if (standing === 'later' || request.shown || request.timer) return
    const wait = (this.lastShown.get(node) ?? -Infinity) + engineLimits().accessPromptGapMs - Date.now()
    if (wait > 0) {
      request.timer = later(() => {
        request.timer = undefined
        if (this.requests.get(node) === request) this.review(node)
      }, wait)
      return
    }
    this.lastShown.set(node, Date.now())
    request.shown = true
    request.timer = later(() => this.decide(node, request, 'expired'), engineLimits().accessAskMs)
    this.port.changed()
  }

  reviewAll(): void {
    for (const node of [...this.requests.keys()]) this.review(node)
  }

  /** The prompts this owner sees. */
  shown(): Array<{ node: NodeId; request: string; level: AskedLevel }> {
    return [...this.requests].flatMap(([node, request]) =>
      request.shown && request.level ? [{ node, request: requestId(request), level: request.level }] : [])
  }

  /** The request a prompt was shown for, while it waits for an answer. */
  open(node: NodeId, id: string): AskedRequest {
    const request = this.requests.get(node)
    if (!request?.shown || request.giving || requestId(request) !== id) throw new NetError('bad_request', 'That request has ended.')
    return request
  }

  /** The first answer counts, and only while the request stands. */
  decide(node: NodeId, request: AskedRequest, decision: AccessDecision): void {
    if (this.requests.get(node) !== request || request.decision) return
    clearTimeout(request.timer)
    const { shown } = request
    delete request.shown
    request.timer = undefined
    request.decision = decision
    this.reply(node, request)
    if (shown) this.port.changed()
  }

  stop(): void {
    for (const { timer } of this.requests.values()) clearTimeout(timer)
    this.requests.clear()
  }

  private reply(node: NodeId, { run, n, decision }: AskedRequest): void {
    this.port.say(node, { t: 'access.answer', run, n, decision })
  }
}
