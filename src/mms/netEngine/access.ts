import { randomUUID } from 'node:crypto'
import { NetError } from '../../shared/net/errors'
import type { NodeId } from '../../shared/net'
import type { AccessPresetFields } from '../../shared/net/accessPresets'
import type { NetEngineAccessAsk, NetEngineOtherWay } from '../../shared/netEngine/local'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'
import { isAwaitingAllow, isRefusal, type PairingStep } from './pairing'
import type { EngineSessions } from './sessions'
import type { EngineMessage } from './session/frame'
import {
  ACCESS_FEATURE,
  SESSION_FEATURES,
  type Channel,
  type EngineConnection
} from './session/transport'
import { grantRole } from './roles'
import { directionOf, isPairedState, type EnginePeerRow, type EnginePeerStore } from './store'

/** What asking for the other direction needs from the profile's engine. */
export interface EngineAccessPort {
  peers: EnginePeerStore
  sessions: EngineSessions
  helper(): EngineHelper | undefined
  /** Whether the app that calls this computer as `node` said `feature` in its last hello here. */
  callerSays(node: NodeId, feature: string): boolean | undefined
  /** Saves the level the owner picked for `node`, before the helper's grant for it exists. */
  applyAccess(node: NodeId, access: AccessPresetFields): void
  /** The row took a grant: every way it may come over opens. Settles once they did, or could not. */
  granted(node: NodeId): Promise<void>
  /** This computer may use `node` now: its call back on the other computer's connection is attached. */
  dial(node: NodeId): Promise<void>
  /**
   * Calls `node` back once over its own connection, whether or not this computer uses it yet: whether that computer
   * served the call (so it holds a grant for this one).
   */
  served(node: NodeId): Promise<boolean>
  /** Ends this computer's calls to `node` that a `served` left open. */
  release(node: NodeId): void
  /** This computer called `node` for a request that ended without it being let in: what it kept to call it goes. */
  leave(node: NodeId): Promise<void>
  /** The other computer stopped letting this one in: this computer stops using it (`EnginePairing.endedThere`). */
  endedThere(node: NodeId): void
  /**
   * The other computer removed the pairing (`EnginePairing.endedByOther`): it ends here too. What closes its
   * connections waits for `after`, so the answer to what it said still goes out.
   */
  removedThere(node: NodeId, after: Promise<void>): void
  /** What `node` lets this computer do there, or where it can be reached, changed: it is asked again. */
  changedThere(node: NodeId): void
  /** A test's crash point (`EnginePairing.checkpoint`). */
  checkpoint(step: PairingStep): void
  changed(): void
}

/** What one side says of the pairing (`access.state`): whether it lets the other in, and whether it uses the other. */
interface AccessState {
  granted: boolean
  uses: boolean
}

/** What a side says when it removed the pairing: it lets the other in no more, and uses it no more. */
const ENDED: AccessState = { granted: false, uses: false }

const sameState = (a: AccessState | undefined, b: AccessState): boolean =>
  a?.granted === b.granted && a.uses === b.uses

/** One open `access.*` exchange with a pairing: this computer opened it (`client`), or the other one did. */
interface AccessLink {
  channel: Channel
  connection: EngineConnection
  /** What this computer last said on it (`access.state`). */
  sent?: AccessState
  /** How often it said so and was not answered yet (`access.heard`). */
  unheard: number
  /** The other app answered the exchange with an error: it is not opened again on this connection. */
  refused?: boolean
}

/** Whether what is said on `link` still gets there: closing a connection does not end the exchanges on it. */
const isLive = (link: AccessLink | undefined): link is AccessLink =>
  !!link && link.channel.isOpen() && link.connection.isOpen()

/** A request this computer sent ("Use <name> from here…"). */
interface Ask {
  id: string
  state: 'waiting' | 'declined' | 'expired' | 'away'
  /** Nothing was open to ask over, so this computer calls it until it is let in (`call`). */
  calls?: true
  timer?: ReturnType<typeof setTimeout>
}

/** A request the other computer sent, waiting for this computer's owner (the Allow prompt). */
interface Prompt {
  id: string
  timer: ReturnType<typeof setTimeout>
}

/** How soon an exchange that was cut is opened again, and at most how long that is put off. */
const REOPEN_MS = 100
const REOPEN_MOST_MS = 30_000

const ID = /^[A-Za-z0-9_-]{1,64}$/

/** The grant's name: the row's name within the helper's 1 to 128 bytes, cut on a character. */
export function grantName(name: string, fallback: string): string {
  let out = ''
  for (const char of name) {
    if (Buffer.byteLength(out + char) > 128) break
    out += char
  }
  return out.trim() || fallback
}

/** Exactly these keys, so a message with anything more (an identity, a role) changes nothing. */
const only = (header: EngineMessage['header'], keys: readonly string[]): boolean => {
  const own = Object.keys(header)
  return own.length === keys.length && own.every((key) => keys.includes(key))
}

/**
 * The other direction of a one-way pairing (pairing flow design §7), over one long-lived `mousse.hello` exchange
 * per pairing that the calling side opens once both apps said `access-ask`:
 *
 * - The computer only let in asks (`access.request {id}`), and its owner sees Waiting until the answer, a cancel or
 *   `accessAskMs`. One request per pairing at a time, and not sooner than `accessAskGapMs` after the last.
 * - The computer that uses the other one shows its owner the Allow prompt for the connection's own peer, at most
 *   one at a time and not sooner than `accessPromptGapMs` after the last. Allow saves the level first, then the
 *   helper grants that peer over the live connection (`grant.add_connected`), then the row records it.
 * - `access.state {granted, uses}` tells whether the sender lets the receiver in and whether it uses the receiver, at
 *   setup and after each change; both false: it removed the pairing. The receiver answers `access.heard`. Nothing a
 *   message says grants anything here: only this owner's Allow (or Let) does. Nor does one alone start this computer
 *   using the other: that takes an Allow to its own request, or a call over the connection that was served there, and
 *   never happens in a direction its owner removed until that owner asks again. A message may only narrow: "not
 *   granted" ends this computer's use of the other, "not used" is noted on the row, and a removal ends the pairing.
 * - A computer of the owner's Mousse ID that this one only lets in takes the same request. The account already said it is
 *   the owner's, so it can also be called with nothing open (`call`): its own account check lets this computer in or asks
 *   its owner. It is used only because this owner asked for that, never because it says that it may be.
 * - `access.changed`: what the receiver may do at the sender, or where it can reach it, may have changed, so it asks
 *   again, for what it was refused too. Said after each change, and whenever an exchange opens: the change itself may
 *   have cut the one before (a grant's edit ends the calls open under it), with what was being said on it.
 */
export class EngineAccess {
  private readonly clients = new Map<NodeId, AccessLink>()
  private readonly hosts = new Map<NodeId, AccessLink>()
  /** Exchanges that ended while their connection stays up: when each is opened again, and how many ended unanswered. */
  private readonly again = new Map<NodeId, { timer?: ReturnType<typeof setTimeout>; unanswered: number }>()
  private readonly asks = new Map<NodeId, Ask>()
  private readonly lastAsk = new Map<NodeId, number>()
  private readonly prompts = new Map<NodeId, Prompt>()
  private readonly lastPrompt = new Map<NodeId, number>()
  /** Request ids each other computer sent, with when they came, oldest first (`firstSeen`). */
  private readonly seen = new Map<NodeId, Map<string, number>>()
  /** Pairings whose "it grants this computer" is being checked with a call. */
  private readonly checking = new Set<NodeId>()
  /** Grants being made, so a second Allow joins the first. */
  private readonly granting = new Map<NodeId, Promise<void>>()
  /** What a pairing said while its row could not take it yet (its ceremony still runs), and on which exchange. */
  private readonly early = new Map<NodeId, { state: AccessState; channel?: Channel }>()
  private stopped = false

  constructor(private readonly port: EngineAccessPort) {}

  /** The session features this computer says: `access-ask` only while its helper runs, to grant over a connection. */
  features(): string[] {
    return [...SESSION_FEATURES, ...(this.able() ? [ACCESS_FEATURE] : [])]
  }

  private able(): boolean {
    return this.port.helper()?.ready() === true
  }

  stop(): void {
    this.stopped = true
    for (const ask of this.asks.values()) clearTimeout(ask.timer)
    for (const prompt of this.prompts.values()) clearTimeout(prompt.timer)
    for (const { timer } of this.again.values()) clearTimeout(timer)
    this.again.clear()
    this.asks.clear()
    this.prompts.clear()
    for (const link of [...this.clients.values(), ...this.hosts.values()]) link.channel.end()
    this.clients.clear()
    this.hosts.clear()
  }

  // ---------------------------------------------------------------- the exchange

  /**
   * This computer's client of `node` is ready (or moved to a new path): its exchange is opened on that connection
   * when the other app said `access-ask`. One that ends while its connection stays up is opened again (`reopen`):
   * without it neither computer could say that it ended the pairing.
   */
  ensure(node: NodeId): void {
    if (this.stopped || !this.able() || !this.port.sessions.online(node)) return
    if (this.port.sessions.says(node, ACCESS_FEATURE) !== true) return
    const client = this.port.sessions.client(node)
    const held = this.clients.get(node)
    if (held && held.connection === client.connection && (held.refused || held.channel.isOpen())) return
    let channel: Channel
    try {
      channel = client.openAccess()
    } catch {
      return
    }
    const link: AccessLink = { channel, connection: client.connection, unheard: 0 }
    this.clients.set(node, link)
    channel.onMessage((message) => {
      if (message.header.t === 'error') {
        link.refused = true
        return channel.end()
      }
      this.again.delete(node)
      if (message.header.t === 'access.heard') link.unheard -= 1
      // Its row is read again for each message: a removed pairing says nothing more.
      if (this.port.peers.serving(node)) this.receive(node, message.header, channel)
    })
    channel.onEnd(() => {
      channel.end()
      if (this.clients.get(node) !== link) return
      if (!link.refused && link.connection.isOpen()) this.reopen(node)
      this.port.changed()
    })
    this.greet(node, link)
    this.port.changed()
  }

  /** Opens the exchange with `node` again shortly, later each time the last one ended without a word from it. */
  private reopen(node: NodeId): void {
    if (this.stopped) return
    const held = this.again.get(node)
    clearTimeout(held?.timer)
    const unanswered = held ? held.unanswered + 1 : 0
    const timer = setTimeout(() => this.ensure(node), Math.min(REOPEN_MS * 2 ** unanswered, REOPEN_MOST_MS))
    timer.unref?.()
    this.again.set(node, { timer, unanswered })
  }

  /** The other computer opened its exchange here (its caller was checked). */
  opened(node: NodeId, connection: EngineConnection, channel: Channel): void {
    if (this.stopped || this.port.peers.serving(node)?.deviceKind) return channel.end()
    const link: AccessLink = { channel, connection, unheard: 0 }
    this.hosts.get(node)?.channel.end()
    this.hosts.set(node, link)
    channel.onMessage((message) => {
      if (message.header.t === 'access.heard') link.unheard -= 1
    })
    channel.onEnd(() => {
      channel.end()
      if (this.hosts.get(node) === link) {
        this.hosts.delete(node)
        this.port.changed()
      }
    })
    this.greet(node, link)
    this.port.changed()
  }

  /**
   * What is said on an exchange that just opened: what holds here now, to ask again (`access.changed`), and this
   * computer's request that still waits. It may have gone with the exchange before; one that came is known by its id.
   */
  private greet(node: NodeId, link: AccessLink): void {
    this.tell(node, link)
    this.sayChanged(link)
    const ask = this.asks.get(node)
    if (ask?.state !== 'waiting' || ask.calls || !isLive(link)) return
    try {
      link.channel.send({ t: 'access.request', id: ask.id })
    } catch {
      // Said when the exchange opens again.
    }
  }

  private sayChanged(link: AccessLink): void {
    if (!isLive(link)) return
    try {
      link.channel.send({ t: 'access.changed' })
    } catch {
      // Said when the exchange opens again.
    }
  }

  /** The open exchange with `node`, this computer's own first. */
  private link(node: NodeId): AccessLink | undefined {
    return [this.clients.get(node), this.hosts.get(node)].find((link) => isLive(link))
  }

  private send(node: NodeId, header: EngineMessage['header']): boolean {
    const link = this.link(node)
    if (!link) return false
    try {
      link.channel.send(header)
      return true
    } catch {
      return false
    }
  }

  /**
   * What `node` (every pairing, without one) may do here, or where it may reach this computer, changed: it asks again.
   * Said on both exchanges: one of them may be gone with nobody here knowing yet.
   */
  changedHere(node?: NodeId): void {
    if (this.stopped) return
    for (const [to, link] of [...this.clients, ...this.hosts]) if (!node || to === node) this.sayChanged(link)
  }

  /**
   * Whether this computer lets `node` use it now, or does again once its helper made the grant (`regrant`). An older
   * grant still to end (`revoking`) says nothing of this one: a stopped direction holds no `grant`.
   */
  private grants(row: EnginePeerRow | undefined): boolean {
    return !!row && row.state === 'connected' && (!!row.grant || !!row.regrant)
  }

  /**
   * What this computer says of the pairing now; nothing while its ceremony (or its removal) runs, nor when it has neither
   * direction for a moment: that reads as a removal, which only `told` and `tellRemoved` say.
   */
  private stateOf(row: EnginePeerRow | undefined): AccessState | undefined {
    if (!row || row.state !== 'connected') return undefined
    const state = { granted: this.grants(row), uses: directionOf(row) !== 'in' }
    return sameState(state, ENDED) ? undefined : state
  }

  /** Says what holds here now on `link`, when that changed since it last said. */
  private tell(node: NodeId, link: AccessLink): void {
    let state: AccessState | undefined
    try {
      state = this.stateOf(this.port.peers.serving(node))
    } catch {
      return
    }
    if (state) this.say(link, state)
  }

  private say(link: AccessLink, state: AccessState): void {
    if (sameState(link.sent, state) || !isLive(link)) return
    try {
      link.channel.send({ t: 'access.state', ...state })
      link.sent = state
      link.unheard += 1
    } catch {
      // Said again on the next change.
    }
  }

  /**
   * Says what holds here now on every open exchange (`ended`: that the pairing is removed) and waits, at most
   * `accessHeardMs`, until the other computer heard it: the connection it went over is about to close. Answers
   * whether it heard.
   */
  async told(node: NodeId, ended = false): Promise<boolean> {
    if (this.stopped) return false
    const waits: Promise<boolean>[] = []
    for (const link of [this.clients.get(node), this.hosts.get(node)]) {
      if (!isLive(link)) continue
      const before = link.sent
      const heard = new Promise<boolean>((resolve) => {
        // Answers come in the order this computer said things: the last one is this one's.
        link.channel.onMessage((message) => {
          if (message.header.t === 'access.heard' && !link.unheard) resolve(true)
        })
        link.channel.onEnd(() => resolve(false))
      })
      if (ended) this.say(link, ENDED)
      else this.tell(node, link)
      if (link.sent !== before) waits.push(heard)
    }
    if (!waits.length) return false
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), engineLimits().accessHeardMs)
    })
    const any = new Promise<boolean>((resolve) => {
      for (const wait of waits) void wait.then((heard) => heard && resolve(true))
      void Promise.all(waits).then((all) => resolve(all.includes(true)))
    })
    const heard = await Promise.race([any, late])
    clearTimeout(timer)
    return heard
  }

  /** After any change here: each open exchange says what holds now, if that changed, and what waited is taken. */
  refresh(): void {
    if (this.stopped) return
    for (const [node, link] of [...this.clients, ...this.hosts]) this.tell(node, link)
    for (const [node, { state, channel }] of [...this.early]) {
      const row = this.port.peers.serving(node)
      if (row && channel?.isOpen() !== false && !this.takes(row, state)) continue
      this.early.delete(node)
      if (row && channel?.isOpen() !== false) this.stated(node, state, channel)
    }
  }

  // ---------------------------------------------------------------- what the other computer says

  /** One message of a pairing's exchange. One that is not exactly as defined is dropped. */
  receive(node: NodeId, header: EngineMessage['header'], channel = this.hosts.get(node)?.channel): void {
    if (this.stopped) return
    switch (header.t) {
      case 'access.request':
        if (only(header, ['t', 'id']) && typeof header.id === 'string' && ID.test(header.id))
          this.requested(node, header.id)
        return
      case 'access.cancel':
        if (only(header, ['t', 'id']) && typeof header.id === 'string') this.cancelled(node, header.id)
        return
      case 'access.answer':
        if (
          only(header, ['t', 'id', 'decision']) &&
          typeof header.id === 'string' &&
          (header.decision === 'allow' || header.decision === 'not_now')
        )
          this.answered(node, header.id, header.decision)
        return
      case 'access.changed':
        this.port.changedThere(node)
        return
      case 'access.state':
        if (
          !only(header, ['t', 'granted', 'uses']) ||
          typeof header.granted !== 'boolean' ||
          typeof header.uses !== 'boolean'
        )
          return
        this.stated(node, { granted: header.granted, uses: header.uses }, channel)
        try {
          if (channel?.isOpen()) channel.send({ t: 'access.heard' })
        } catch {
          // Its connection went: the other computer does not wait for it.
        }
        return
    }
  }

  /** It asks to use this computer: the Allow prompt, for this connection's peer only. */
  private requested(node: NodeId, id: string): void {
    const row = this.port.peers.serving(node)
    if (!row || row.deviceKind || row.state !== 'connected' || row.source === 'ssh' || row.revoking || !this.able()) return
    // It may use this computer already: it is told so, and nothing is asked.
    if (row.ways !== 'out') {
      const link = this.link(node)
      if (link) {
        link.sent = undefined
        this.tell(node, link)
      }
      return
    }
    if (!this.firstSeen(node, id)) return
    if (this.prompts.has(node)) return
    const now = Date.now()
    if (now - (this.lastPrompt.get(node) ?? -Infinity) < engineLimits().accessPromptGapMs) return
    this.lastPrompt.set(node, now)
    const timer = setTimeout(() => {
      if (this.prompts.get(node)?.id !== id) return
      this.prompts.delete(node)
      this.port.changed()
    }, engineLimits().accessAskMs)
    timer.unref?.()
    this.prompts.set(node, { id, timer })
    this.port.changed()
  }

  /**
   * Whether `id` is a request `node` has not sent before, remembering it if so. An id is kept for `accessSeenMs`
   * however many come after it: while `accessSeenIds` are kept, a new one is refused rather than an old one dropped.
   */
  private firstSeen(node: NodeId, id: string): boolean {
    const now = Date.now()
    const seen = this.seen.get(node) ?? new Map<string, number>()
    this.seen.set(node, seen)
    // Kept in the order they came: the oldest go once their time is up.
    for (const [old, at] of seen) {
      if (now - at < engineLimits().accessSeenMs) break
      seen.delete(old)
    }
    if (seen.has(id) || seen.size >= engineLimits().accessSeenIds) return false
    seen.set(id, now)
    return true
  }

  /** It cancelled its request: the prompt closes. */
  private cancelled(node: NodeId, id: string): void {
    const prompt = this.prompts.get(node)
    if (prompt?.id !== id) return
    clearTimeout(prompt.timer)
    this.prompts.delete(node)
    this.port.changed()
  }

  /** The answer to this computer's own request; any other answer, or one after it ended, changes nothing. */
  private answered(node: NodeId, id: string, decision: 'allow' | 'not_now'): void {
    const ask = this.asks.get(node)
    if (!ask || ask.state !== 'waiting' || ask.id !== id) return
    clearTimeout(ask.timer)
    if (decision === 'not_now') {
      ask.state = 'declined'
      this.port.changed()
      return
    }
    this.gained(node, true)
    this.asks.delete(node)
    this.port.changed()
  }

  /**
   * Whether `row` can take what the other computer says of the pairing now: not during a ceremony or a stop, but for
   * that it removed the pairing, which any pairing made takes.
   */
  private takes(row: EnginePeerRow, state: AccessState): boolean {
    return sameState(state, ENDED) ? isPairedState(row.state) : row.state === 'connected' && !row.forgetting
  }

  /**
   * What it says holds there now. It only ever narrows what this computer does: "not granted" ends this computer's use
   * of it, "not used" is noted, its access here kept, and a removal ends the pairing. What the Mousse ID account lets in
   * here is the account's to end, whatever that computer says: only an automatic link goes, on a removal. One the
   * account links both ways is not stopped by "not granted" either. A phone has no direction to say anything of but that
   * it forgot this computer; one the account lets in as well stays that account's phone.
   */
  private stated(node: NodeId, state: AccessState, channel?: Channel): void {
    const row = this.port.peers.serving(node)
    const ended = sameState(state, ENDED)
    if (!row) return
    const account = row.source === 'account'
    if (row.deviceKind && (!ended || account || row.accountGrant !== undefined)) return
    if (!this.takes(row, state)) {
      // A removal is of a pairing that was made, never of the one being made now.
      if (ended) return
      this.early.set(node, { state, ...(channel ? { channel } : {}) })
      return
    }
    this.early.delete(node)
    const direction = directionOf(row)
    const { peers } = this.port
    // It removed the pairing, or lets this computer in no more where it was only used: nothing of it is left.
    if (account ? ended && row.computerBinding : ended || (!state.granted && direction === 'out')) return this.port.removedThere(node, this.answerRead(channel))
    const unused = direction !== 'out' && this.grants(row) && !state.uses
    // The pairing is there after all. Whether it accepts this computer's calls is for a connection to say.
    const back = direction === 'in' && !!row.notAccepted
    if (unused !== !!row.inUnused || back) {
      peers.advance(node, ['connected'], { inUnused: unused || null, ...(back ? { notAccepted: null } : {}) })
      this.port.changed()
    }
    if (!state.granted) {
      if (direction === undefined && this.grants(row) && !row.computerBinding) this.port.endedThere(node)
      return
    }
    this.grantedThere(node)
  }

  /** The other computer read the answer to what it just said on `channel` and ended it, or had the time to. */
  private answerRead(channel: Channel | undefined): Promise<void> {
    if (!channel?.isOpen()) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, engineLimits().accessHeardMs)
      channel.onEnd(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  /**
   * It says it lets this computer in (its owner did so from there, say): checked with one call over its connection, and
   * only a call it served (its helper holds a grant for this computer) adds the direction.
   */
  private grantedThere(node: NodeId): void {
    if (this.checking.has(node) || !this.mayGain(node)) return
    this.checking.add(node)
    void this.port
      .served(node)
      .catch(() => false)
      .then((served) => {
        this.checking.delete(node)
        if (!served) return
        if (!this.stopped && this.mayGain(node)) {
          const ask = this.asks.get(node)
          if (ask) clearTimeout(ask.timer)
          this.gained(node)
          this.asks.delete(node)
          this.port.changed()
          return
        }
        // The row changed while the call ran: unless this computer uses it now (an Allow came meanwhile), the call
        // it opened ends.
        const row = this.port.peers.serving(node)
        if (this.stopped || !row || row.ways === 'in') this.port.release(node)
      })
  }

  /**
   * Whether this computer may start using `node`: it is only let in, and this computer's owner did not remove that
   * it uses it (until that owner asks again). One the Mousse ID account let in is used only once this owner asked to, and
   * again by itself after that computer let this one in no more for a while.
   */
  private mayGain(node: NodeId, asked = this.asks.has(node)): boolean {
    const row = this.port.peers.serving(node)
    return (
      !!row &&
      !row.deviceKind &&
      row.ways === 'in' &&
      row.state === 'connected' &&
      row.source !== 'ssh' &&
      !row.revoking &&
      !row.forgetting &&
      (asked || (row.source === 'account' ? row.outEnded === 'there' : !row.stoppedUsing))
    )
  }

  /** It let this computer in: its row lists both directions and this computer uses it over its connection. */
  private gained(node: NodeId, asked?: boolean): void {
    if (!this.mayGain(node, asked)) return
    this.port.peers.advance(node, ['connected'], { ways: null, stoppedUsing: null, outEnded: null, notAccepted: null })
    // Turned off and on again a moment later, it asks nobody anything: it is let in.
    this.lastAsk.delete(node)
    this.port.changed()
    void this.port.dial(node).catch(() => undefined)
  }

  // ---------------------------------------------------------------- this computer's owner

  /** What a pairing's row offers for its missing direction, if anything. */
  other(row: EnginePeerRow): NetEngineOtherWay | undefined {
    if (this.stopped || row.deviceKind || row.source === 'ssh' || row.revoking || row.forgetting || row.state !== 'connected' || !row.ways)
      return undefined
    if (!this.able()) return undefined
    const node = row.localId
    const blocked = 'Not connected right now.'
    if (row.ways === 'in') {
      // An app that never said it can answer is not asked: the item is absent. One of the Mousse ID can be called.
      const account = row.source === 'account'
      if (!account && this.port.callerSays(node, ACCESS_FEATURE) !== true) return undefined
      const asked = this.asks.get(node)?.state
      return {
        offer: 'ask',
        ...(account || isLive(this.hosts.get(node)) ? {} : { blocked }),
        ...(asked ? { asked } : {})
      }
    }
    if (this.port.sessions.says(node, ACCESS_FEATURE) !== true) return undefined
    return {
      offer: 'let',
      ...(this.port.sessions.online(node) && isLive(this.clients.get(node)) ? {} : { blocked })
    }
  }

  /** Requests from other computers waiting for this owner. */
  pending(): NetEngineAccessAsk[] {
    const out: NetEngineAccessAsk[] = []
    for (const [node, prompt] of this.prompts) {
      const row = this.port.peers.serving(node)
      if (!row) continue
      const access = this.port.peers.savedAccess(node)
      out.push({ node, request: prompt.id, name: row.name, ...(access ? { access } : {}) })
    }
    return out
  }

  /** "Use <name> from here…": asks the computer it lets in to let this one in too. */
  ask(node: NodeId): void {
    const row = this.port.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    const offer = this.other(row)
    if (offer?.offer !== 'ask') throw new NetError('bad_request', "This device can't be asked.")
    if (offer.blocked) throw new NetError('peer_offline', offer.blocked)
    if (this.asks.get(node)?.state === 'waiting') return
    const now = Date.now()
    if (now - (this.lastAsk.get(node) ?? -Infinity) < engineLimits().accessAskGapMs)
      throw new NetError('bad_request', 'Asked just now. Try again in a moment.', {
        details: { reason: 'too_soon' }
      })
    const id = randomUUID()
    const sent = this.send(node, { t: 'access.request', id })
    if (!sent && row.source !== 'account')
      throw new NetError('peer_offline', 'Not connected right now.')
    this.lastAsk.set(node, now)
    // While it is kept, an Allow or a call it serves may add a direction this owner removed (`mayGain`).
    const ask: Ask = { id, state: 'waiting', ...(sent ? {} : { calls: true }) }
    ask.timer = setTimeout(() => {
      if (this.asks.get(node) !== ask || ask.state !== 'waiting') return
      ask.state = 'expired'
      this.send(node, { t: 'access.cancel', id })
      this.port.changed()
    }, engineLimits().accessAskMs)
    ask.timer.unref?.()
    this.asks.set(node, ask)
    this.port.changed()
    if (!sent) void this.call(node, ask).catch(() => undefined)
  }

  /** Whether this computer calls `node` for its owner's request: what it says over that connection may answer it. */
  calling(node: NodeId): boolean {
    const ask = this.asks.get(node)
    return !!ask?.calls && ask.state === 'waiting'
  }

  /**
   * Asks a computer of the Mousse ID that has nothing open to this one, by calling it as the account's computers call
   * each other. Its helper lets this one in under the account, or refuses and asks its owner, once however often it is
   * called; then the call after that owner's Allow is let in. What it says once connected adds the direction (`stated`).
   */
  private async call(node: NodeId, ask: Ask): Promise<void> {
    const waiting = (): boolean => !this.stopped && this.asks.get(node) === ask && ask.state === 'waiting'
    let answered = false
    let failed = 0
    while (waiting()) {
      try {
        await this.port.dial(node)
        answered = true
      } catch (error) {
        answered ||= isAwaitingAllow(error) || isRefusal(error)
        // One call can fail while the network finds that computer, or while its Mousse starts.
        if (waiting() && !answered && ++failed === 2) {
          clearTimeout(ask.timer)
          ask.state = 'away'
          this.port.changed()
        }
      }
      if (waiting())
        await new Promise<void>((resolve) => {
          setTimeout(resolve, engineLimits().pairingRetryMs).unref?.()
        })
    }
    if (!this.stopped && !this.calling(node)) await this.port.leave(node)
  }

  /** Cancel on the Waiting row, or clearing what the row says after an answer: the request ends here and there. */
  cancel(node: NodeId): void {
    const ask = this.asks.get(node)
    if (!ask) return
    clearTimeout(ask.timer)
    this.asks.delete(node)
    if (ask.state === 'waiting') this.send(node, { t: 'access.cancel', id: ask.id })
    this.port.changed()
  }

  /** The owner answered another computer's request: Not now tells it so; Allow lets it in at `access`. */
  async answer(
    node: NodeId,
    request: string,
    yes: boolean,
    access?: AccessPresetFields
  ): Promise<void> {
    const prompt = this.prompts.get(node)
    if (prompt?.id !== request) throw new NetError('bad_request', 'That request has ended.')
    if (!yes) {
      clearTimeout(prompt.timer)
      this.prompts.delete(node)
      this.send(node, { t: 'access.answer', id: request, decision: 'not_now' })
      this.port.changed()
      return
    }
    if (!access) throw new NetError('bad_request', 'Pick what it may do here.')
    await this.letIn(node, access)
    if (this.prompts.get(node) === prompt) {
      clearTimeout(prompt.timer)
      this.prompts.delete(node)
    }
    this.send(node, { t: 'access.answer', id: request, decision: 'allow' })
    this.port.changed()
  }

  /** "Let <name> use this computer…": this owner lets the computer it uses in, at `access`, over the live connection. */
  async let(node: NodeId, access: AccessPresetFields): Promise<void> {
    const row = this.port.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    const offer = this.other(row)
    if (offer?.offer !== 'let') throw new NetError('bad_request', "This device can't be let in from here.")
    if (offer.blocked) throw new NetError('peer_offline', offer.blocked)
    await this.letIn(node, access)
  }

  private letIn(node: NodeId, access: AccessPresetFields): Promise<void> {
    const running = this.granting.get(node)
    if (running) return running
    const run = this.grant(node, access).finally(() => this.granting.delete(node))
    this.granting.set(node, run)
    return run
  }

  /**
   * The level is saved under the row's id first: nothing is served under it yet, since the row holds no grant.
   * Then the helper grants the connection's peer and saves that grant; then the row takes it. A stop between the
   * last two leaves a grant without its row only until the next start, whose reconciliation writes the row
   * (`EnginePairing.owe`) under the level saved first.
   */
  private async grant(node: NodeId, access: AccessPresetFields): Promise<void> {
    const { peers, sessions } = this.port
    const row = peers.serving(node)
    if (!row || row.state !== 'connected' || row.ways !== 'out' || row.source || row.revoking)
      throw new NetError('bad_request', 'It already uses this computer, or the pairing changed.')
    const helper = this.port.helper()
    if (!helper?.ready()) throw new NetError('peer_offline', 'Turn networking on first.')
    const conn = Number(sessions.client(node).connection.id)
    if (!Number.isSafeInteger(conn)) throw new NetError('peer_offline', 'Not connected right now.')
    this.port.applyAccess(node, access)
    // Its ways are left to the helper: the way this connection came over.
    const fields = { conn, name: grantName(row.name, `Computer ${row.endpoint.slice(0, 8)}`), role: grantRole(access) }
    let answer: Record<string, unknown>
    try {
      try {
        answer = await helper.request('grant.add_connected', fields)
      } catch (error) {
        // The grant is in effect and was not saved: a repeat saves it.
        if (helperCode(error) !== 'store_failed') throw error
        answer = await helper.request('grant.add_connected', fields)
      }
    } catch (error) {
      const code = helperCode(error)
      throw new NetError(
        'peer_offline',
        code === 'no_conn'
          ? 'Not connected right now.'
          : code === 'paused'
            ? 'Networking is paused.'
            : "Couldn't let it in; try again.",
        { details: { reason: code ?? 'helper' } }
      )
    }
    this.port.checkpoint('let-in')
    const grant = String(answer.grant)
    peers.advance(node, ['connected'], { grant, ways: null })
    // Before it is told: opening its ways may end what the helper serves it just then, and that is its first call here.
    await this.port.granted(node)
    this.port.changed()
  }
}
