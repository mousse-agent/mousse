import { NetError } from '../../shared/net/errors'
import type { NodeId } from '../../shared/net'
import { accessPreset, type AccessPresetFields, type AccessPresetId } from '../../shared/net/accessPresets'
import { covers, type AccessAsk } from '../../shared/netEngine/deviceAccess'
import type { NetEngineAccessAsk } from '../../shared/netEngine/local'
import { AskedOf, Asking, only, type AskedStanding } from './accessAsks'
import { helperCode } from './helper/appChannel'
import type { EngineHelper } from './helper/connections'
import { engineLimits } from './limits'
import type { PairingStep } from './pairing'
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

/** What a pairing's two directions, and asking for more of either, need from the profile's engine. */
export interface EngineAccessPort {
  peers: EnginePeerStore
  sessions: EngineSessions
  helper(): EngineHelper | undefined
  /** What `node` may do here now: its settings, and whether they are off (`blocked`). */
  policy(node: NodeId): AccessPresetFields & { blocked: boolean }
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

/** Sets the level of a pairing that holds a grant here: the owner's own change of it (`setDevicePolicy`). */
export type SaveAccess = (access: AccessPresetFields) => Promise<void>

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
  /** The other computer last said on it that it lets this one in. */
  granted?: boolean
}

/** Whether what is said on `link` still gets there: closing a connection does not end the exchanges on it. */
const isLive = (link: AccessLink | undefined): link is AccessLink =>
  !!link && link.channel.isOpen() && link.connection.isOpen()

/** How soon an exchange that was cut is opened again, and at most how long that is put off. */
const REOPEN_MS = 100
const REOPEN_MOST_MS = 30_000

/** The grant's name: the row's name within the helper's 1 to 128 bytes, cut on a character. */
export function grantName(name: string, fallback: string): string {
  let out = ''
  for (const char of name) {
    if (Buffer.byteLength(out + char) > 128) break
    out += char
  }
  return out.trim() || fallback
}

/**
 * The two directions of a pairing (`docs/plans/device-access.md`), over one long-lived `mousse.hello` exchange that each
 * calling side opens once both apps said `access-ask`:
 *
 * - `access.asks` and `access.answer`: a computer asks the other's owner for a level there (`accessAsks.ts`). Allow sets
 *   the level of one that holds a grant here. One that holds none is granted first: the level is saved, the helper
 *   grants the connection's own peer (`grant.add_connected`), then the row records it.
 * - `access.state {granted, uses}` tells whether the sender lets the receiver in and whether it uses the receiver, at
 *   setup and after each change; both false: it removed the pairing. The receiver answers `access.heard`. Nothing a
 *   message says grants anything here: only this owner's Allow does. A message may only narrow: "not granted" ends this
 *   computer's use of a computer paired by hand, "not used" is noted on the row, and a removal ends the pairing. This
 *   computer starts using one that says it lets it in only once a call over the connection was served there, and never
 *   where this owner stopped that, until this owner asks for it again.
 * - What the Mousse ID links is the account's to end, whatever the other computer says.
 * - `access.changed`: what the receiver may do at the sender, or where it can reach it, may have changed, so it asks
 *   again, for what it was refused too. Said after each change, and whenever an exchange opens: the change itself may
 *   have cut the one before (a grant's edit ends the calls open under it), with what was being said on it.
 */
export class EngineAccess {
  private readonly clients = new Map<NodeId, AccessLink>()
  private readonly hosts = new Map<NodeId, AccessLink>()
  /** Exchanges that ended while their connection stays up: when each is opened again, and how many ended unanswered. */
  private readonly again = new Map<NodeId, { timer?: ReturnType<typeof setTimeout>; unanswered: number }>()
  private readonly asking: Asking
  private readonly asked: AskedOf
  /** Pairings whose "it lets this computer in" is being checked with a call, or waits for its next try. */
  private readonly checking = new Map<NodeId, ReturnType<typeof setTimeout> | undefined>()
  /** Grants being made, so a second Allow joins the first. */
  private readonly granting = new Map<NodeId, Promise<void>>()
  /** What a pairing said while its row could not take it yet (its ceremony still runs), and on which exchange. */
  private readonly early = new Map<NodeId, { state: AccessState; channel?: Channel }>()
  private stopped = false

  constructor(private readonly port: EngineAccessPort) {
    const say = (node: NodeId, header: EngineMessage['header']): void => this.sayOnAll(node, header)
    const changed = (): void => this.port.changed()
    this.asking = new Asking({ say, changed })
    this.asked = new AskedOf({ say, changed, standing: (node, level) => this.standing(node, level) })
  }

  /** The session features this computer says: `access-ask` only while its helper runs, to grant over a connection. */
  features(): string[] {
    return [...SESSION_FEATURES, ...(this.able() ? [ACCESS_FEATURE] : [])]
  }

  private able(): boolean {
    return this.port.helper()?.ready() === true
  }

  stop(): void {
    this.stopped = true
    this.asking.stop()
    this.asked.stop()
    for (const { timer } of this.again.values()) clearTimeout(timer)
    for (const timer of this.checking.values()) clearTimeout(timer)
    this.again.clear()
    this.checking.clear()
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

  /** What is said on an exchange that just opened: what holds here now, what is asked for, and to ask again. */
  private greet(node: NodeId, link: AccessLink): void {
    this.tell(node, link)
    this.sayOn(link, this.asking.said(node))
    this.sayChanged(link)
  }

  private sayChanged(link: AccessLink): void {
    this.sayOn(link, { t: 'access.changed' })
  }

  private sayOn(link: AccessLink, header: EngineMessage['header']): void {
    if (!isLive(link)) return
    try {
      link.channel.send(header)
    } catch {
      // Said when the exchange opens again.
    }
  }

  private links(node: NodeId): AccessLink[] {
    return [this.clients.get(node), this.hosts.get(node)].filter(isLive)
  }

  /** One of the exchanges may be gone with nobody here knowing yet, so it is said on both. */
  private sayOnAll(node: NodeId, header: EngineMessage['header']): void {
    for (const link of this.links(node)) this.sayOn(link, header)
  }

  /** Whether something is open to ask `node` over. */
  open(node: NodeId): boolean {
    return !this.stopped && this.links(node).length > 0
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

  /**
   * Says what holds here now on `link`, when that changed since it last said. Not while the grant is being made: opening
   * its ways may end what the helper serves the other computer just then, and that would be its first call here.
   */
  private tell(node: NodeId, link: AccessLink): void {
    if (this.granting.has(node)) return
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

  /** After any change here: each open exchange says what holds now, if that changed, and what waited is taken up. */
  refresh(): void {
    if (this.stopped) return
    for (const [node, link] of [...this.clients, ...this.hosts]) this.tell(node, link)
    for (const [node, { state, channel }] of [...this.early]) {
      const row = this.port.peers.serving(node)
      if (row && channel?.isOpen() !== false && !this.takes(row, state)) continue
      this.early.delete(node)
      if (row && channel?.isOpen() !== false) this.stated(node, state, channel)
    }
    for (const node of this.asking.nodes()) if (!this.port.peers.serving(node)) this.asking.drop(node)
    this.asked.reviewAll()
    for (const node of new Set([...this.clients.keys(), ...this.hosts.keys()])) this.startUsing(node)
  }

  // ---------------------------------------------------------------- what the other computer says

  /** One message of a pairing's exchange. One that is not exactly as defined is dropped. */
  receive(node: NodeId, header: EngineMessage['header'], channel = this.hosts.get(node)?.channel): void {
    if (this.stopped) return
    switch (header.t) {
      case 'access.asks':
        if (!this.port.peers.serving(node)?.deviceKind) this.asked.receive(node, header)
        return
      case 'access.answer':
        this.asking.receive(node, header)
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

  /**
   * Whether `row` can take what the other computer says of the pairing now: not during a ceremony or a stop, but for
   * that it removed the pairing, which any pairing made takes.
   */
  private takes(row: EnginePeerRow, state: AccessState): boolean {
    return sameState(state, ENDED) ? isPairedState(row.state) : row.state === 'connected' && !row.forgetting
  }

  /**
   * What it says holds there now. It only ever narrows what this computer does: "not granted" ends this computer's use
   * of it, "not used" is noted, its access here kept, and a removal ends the pairing. What the Mousse ID links is the
   * account's to end, so none of the three ends that. A phone has no direction to say anything of but that it forgot this
   * computer; one the account lets in as well stays that account's phone.
   */
  private stated(node: NodeId, state: AccessState, channel?: Channel): void {
    const row = this.port.peers.serving(node)
    const ended = sameState(state, ENDED)
    if (!row) return
    const account = row.source === 'account'
    if (ended && account) return
    if (row.deviceKind && (!ended || row.accountGrant !== undefined)) return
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
    if (ended || (!state.granted && direction === 'out' && !account)) return this.port.removedThere(node, this.answerRead(channel))
    for (const link of [this.clients.get(node), this.hosts.get(node)]) if (link && link.channel === channel) link.granted = state.granted
    const unused = direction !== 'out' && this.grants(row) && !state.uses
    // The pairing is there after all. Whether it accepts this computer's calls is for a connection to say.
    const back = direction === 'in' && !!row.notAccepted
    if (unused !== !!row.inUnused || back) {
      peers.advance(node, ['connected'], { inUnused: unused || null, ...(back ? { notAccepted: null } : {}) })
      this.port.changed()
    }
    if (!state.granted) {
      if (direction === undefined && this.grants(row) && !account) this.port.endedThere(node)
      return
    }
    // It refused this computer before: the helper calls it again only when told to.
    if (account && row.notAccepted) void this.port.dial(node).catch(() => undefined)
    this.startUsing(node)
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
   * It says it lets this computer in, and this computer doesn't use it yet: checked with one call over its connection,
   * and only a call it served (its helper holds a grant for this computer) adds the direction. One that failed is tried
   * again a little later.
   */
  private startUsing(node: NodeId): void {
    if (this.checking.has(node) || !this.mayStart(node)) return
    this.checking.set(node, undefined)
    void this.port
      .served(node)
      .catch(() => false)
      .then((served) => {
        if (this.stopped) return
        if (!served) {
          const timer = setTimeout(() => {
            this.checking.delete(node)
            this.startUsing(node)
          }, engineLimits().pairingRetryMs)
          timer.unref?.()
          this.checking.set(node, timer)
          return
        }
        this.checking.delete(node)
        if (this.mayStart(node)) {
          this.port.peers.advance(node, ['connected'], { ways: null, stoppedUsing: null, notAccepted: null })
          this.port.changed()
          void this.port.dial(node).catch(() => undefined)
          return
        }
        // The row changed while the call ran: unless this computer uses it now, the call it opened ends.
        const row = this.port.peers.serving(node)
        if (!row || row.ways === 'in') this.port.release(node)
      })
  }

  /**
   * Whether this computer starts using `node` now: it is only let in here, that computer says it lets this one in, and
   * this owner did not stop using it (a computer of the Mousse ID is used while it is on the account).
   */
  private mayStart(node: NodeId): boolean {
    const row = this.port.peers.serving(node)
    return (
      !!row &&
      !row.deviceKind &&
      row.ways === 'in' &&
      row.state === 'connected' &&
      row.source !== 'ssh' &&
      !row.revoking &&
      !row.forgetting &&
      (!row.stoppedUsing || row.source === 'account' || !!row.accountGrant) &&
      this.links(node).some((link) => link.granted)
    )
  }

  // ---------------------------------------------------------------- asking, and this owner's answer

  /** What a request of `node` for `level` can come to here now. */
  private standing(node: NodeId, level: AccessPresetId): AskedStanding {
    const row = this.port.peers.serving(node)
    if (!row || row.deviceKind) return 'gone'
    if (row.state !== 'connected' || row.revoking) return 'later'
    if (!this.grants(row)) return row.source ? 'never' : 'ask'
    const policy = this.port.policy(node)
    return !policy.blocked && covers(policy, accessPreset(level).fields) ? 'met' : 'ask'
  }

  /** What this computer asked `node` for, and how that stands. */
  ask(node: NodeId): Exclude<AccessAsk, { state: 'none' }> | undefined {
    return this.asking.of(node)
  }

  /** Requests from other computers waiting for this owner. */
  pending(): NetEngineAccessAsk[] {
    return this.asked.shown().flatMap(({ node, request, level }) => {
      const row = this.port.peers.serving(node)
      return row ? [{ node, request, level, name: row.name }] : []
    })
  }

  /** Asks the owner of `node` for `level` there, whether or not this computer uses it already. */
  request(node: NodeId, level: AccessPresetId): void {
    const row = this.port.peers.serving(node)
    if (!row) throw new NetError('bad_request', 'Unknown device.')
    if (row.deviceKind || (row.source === 'ssh' && directionOf(row) === 'in')) throw new NetError('bad_request', "This device can't be asked.")
    if (row.state !== 'connected' || !this.open(node)) throw new NetError('peer_offline', 'Not connected right now.')
    // This owner wants to use it again: it may let this computer in already.
    if (row.stoppedUsing) this.port.peers.advance(node, ['connected'], { stoppedUsing: null })
    this.asking.ask(node, level)
  }

  /** The request ends here and there: taken back, or its level is there. What is said of one that has ended goes. */
  cancel(node: NodeId): void {
    this.asking.cancel(node)
  }

  /**
   * The owner answered another computer's request: Not now tells it so; Allow lets it in at `access`, which need not be
   * the level asked for. `save` sets the level of one that holds a grant here, as its own switch does.
   */
  async answer(node: NodeId, id: string, yes: boolean, access: AccessPresetFields | undefined, save: SaveAccess): Promise<void> {
    const request = this.asked.open(node, id)
    if (yes) await this.let(node, access ?? accessPreset(request.level!).fields, save)
    this.asked.decide(node, request, yes ? 'allow' : 'not_now')
  }

  /** This owner sets what `node` may do here, letting it in first when it was only used. */
  async let(node: NodeId, access: AccessPresetFields, save: SaveAccess): Promise<void> {
    // A second press while the helper makes the grant waits for it.
    while (this.granting.has(node)) await this.granting.get(node)!.catch(() => undefined)
    const row = this.port.peers.serving(node)
    if (!row || row.deviceKind) throw new NetError('bad_request', 'Unknown device.')
    if (this.grants(row)) return save(access)
    if (row.ways !== 'out' || row.source) throw new NetError('bad_request', "This device can't be let in from here.")
    if (!this.port.sessions.online(node) || !isLive(this.clients.get(node))) throw new NetError('peer_offline', 'Not connected right now.')
    await this.letIn(node, access)
  }

  private letIn(node: NodeId, access: AccessPresetFields): Promise<void> {
    const run = this.grant(node, access).finally(() => {
      this.granting.delete(node)
      this.port.changed()
    })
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
    await this.port.granted(node)
  }
}
