import { NetError } from '../../../shared/net/errors'
import type { EngineCaller } from '../../net/contracts'
import type { ComputerId } from '../../../shared/ref'
import {
  checkProof,
  helloProofFields,
  newChallenge,
  proofTranscript,
  readHelloProof,
  readProof,
  type HelloProofPort,
  type ProofRefusal,
  type ProofTranscript
} from '../computerProof'
import { engineLimits } from '../limits'
import type { EngineMessage } from './frame'
import { Channel, toWireError, type EngineConnection } from './transport'

/** How long a connection may stay up before its hello is done: a few of the caller's own hello deadlines, so retries fit. */
export const helloGateDeadlineMs = (): number => 4 * engineLimits().helloDeadlineMs
/** Streams, and their bytes, a connection may hold waiting for its hello: more is refused. */
export const HELD_STREAMS = 32
export const HELD_BYTES = 4 * 1024 * 1024
/** What one waiting stream may hold before it is paused: the caller gets no more room to send on it until the gate opens. */
export const HELD_STREAM_BYTES = 256 * 1024

/** What a stream on a connection whose hello failed or never came is refused with: it says why, so a person can act on it. */
export const notGreeted = (): NetError => new NetError('forbidden', undefined, { details: { reason: 'not_greeted' } })

/** What the gate needs from the host: the caller check, the hello's side effects and its reply. */
export interface HelloGatePort {
  /** The caller behind the connection now; throws when it is not served. */
  caller(): EngineCaller
  proof?: HelloProofPort
  /** The hello's side effects (`EngineHostPort.calledBy`), run only when the gate opens. */
  calledBy(caller: EngineCaller, header: EngineMessage['header']): void
  /** Today's hello reply, for the role the stream was served under. */
  reply(role: string | undefined): EngineMessage['header']
  /** The gate opened: the connection serves its caller. */
  opened?(): void
  /** The gate closed for good: the connection serves nothing more (the host refuses every stream). */
  closed(reason: string): void
}

/** The name a hello gives the computer it comes from (`<computer> (<profile>)`), or empty. */
const helloName = (h: EngineMessage['header']): string => (typeof h.name === 'string' ? h.name.slice(0, 200) : '')

/** One stream waiting for the hello. */
export interface HeldStream {
  /** Bytes of what it holds. */
  bytes: number
  /** Stops taking bytes (`EngineStream.pause`); `open` resumes it. Absent: the stream is refused at the byte bound. */
  pause?(): void
  open(): void
  fail(error: NetError): void
}

/** A proof under way on a hello channel: what its `hello.proof` is checked against. */
interface Proving {
  transcript: ProofTranscript
  computerKey: Uint8Array
  self: ComputerId
  pinned?: ComputerId
  header: EngineMessage['header']
}

/**
 * The one handshake state of an inbound connection (`docs/plans/computer-ids.md`, rule 5): `waiting` for a hello,
 * `proving` it, then `open` or `closed`. Until it is open only `hello` and `hello.proof` are served, on one channel;
 * every other stream waits here, within a count and a byte bound, and is dropped when it is reset. The hello's side
 * effects (what the caller said of itself, the computer pin) run only on the move to open, against the row as it is
 * then. A failure, an expired deadline or a side effect that throws closes this connection alone.
 */
export class HelloGate {
  state: 'waiting' | 'proving' | 'open' | 'closed' = 'waiting'
  private readonly held = new Set<HeldStream>()
  private heldBytes = 0
  /** The channel the current hello came on, while waiting or proving. A reset one is replaced by the next hello. */
  private handshake?: Channel
  /** Proofs under way, by channel: the first hello's, and after the gate opened a proven hello on another channel. */
  private readonly proving = new Map<Channel, Proving>()
  private readonly timer: ReturnType<typeof setTimeout>

  constructor(
    private readonly connection: EngineConnection,
    private readonly port: HelloGatePort
  ) {
    this.timer = setTimeout(() => {
      if (this.state === 'waiting' || this.state === 'proving') this.close('hello_timeout')
    }, helloGateDeadlineMs())
    this.timer.unref?.()
  }

  /** Holds a stream until the gate opens; false when the bound is reached (the stream is refused). */
  hold(stream: HeldStream): boolean {
    if (this.held.size >= HELD_STREAMS || this.heldBytes + stream.bytes > HELD_BYTES) return false
    this.held.add(stream)
    this.heldBytes += stream.bytes
    return true
  }

  /**
   * A held stream took more bytes. At `HELD_STREAM_BYTES` it is paused, so what it holds stays near that (what was in
   * flight still arrives); false when the connection's bound would pass anyway (it is dropped and refused).
   */
  grow(stream: HeldStream, bytes: number): boolean {
    if (!this.held.has(stream)) return false
    if (this.heldBytes + bytes > HELD_BYTES) {
      this.drop(stream)
      return false
    }
    const before = stream.bytes
    stream.bytes += bytes
    this.heldBytes += bytes
    if (before < HELD_STREAM_BYTES && stream.bytes >= HELD_STREAM_BYTES) stream.pause?.()
    return true
  }

  /** Bytes the connection holds for streams waiting for the hello (for its bound, and for tests). */
  heldBytesNow(): number {
    return this.heldBytes
  }

  /** A held stream ended (reset by the caller, or refused): it is never served. */
  drop(stream: HeldStream): void {
    if (!this.held.delete(stream)) return
    this.heldBytes -= stream.bytes
  }

  /** A message on a `mousse.hello` channel. `refuse` answers that channel alone. */
  message(channel: Channel, role: string | undefined, message: EngineMessage, refuse: (error: unknown) => void): void {
    const h = message.header
    if (this.state === 'closed') return refuse(notGreeted())
    // The caller ends the hello's stream once it is answered: this side ends too, which frees its control place.
    if (h.t === 'hello') channel.onEnd(() => channel.end())
    if (h.t === 'hello' && this.state !== 'open') {
      // One hello at a time before the gate opens; one whose channel was reset is replaced.
      if (this.handshake && this.handshake !== channel) return refuse(new NetError('forbidden'))
      this.handshake = channel
      channel.onEnd(() => this.channelEnded(channel))
      return this.hello(channel, role, h)
    }
    if (h.t === 'hello' && this.state === 'open') return this.helloAgain(channel, role, h)
    if (h.t === 'hello.proof' && this.proving.has(channel)) return this.helloProof(channel, h)
    // `access.open`, access messages and pairback wait for nothing: before the gate opens they are refused.
    refuse(new NetError('forbidden'))
  }

  private channelEnded(channel: Channel): void {
    this.proving.delete(channel)
    if (this.handshake !== channel || this.state === 'open' || this.state === 'closed') return
    this.handshake = undefined
    this.state = 'waiting'
  }

  private hello(channel: Channel, role: string | undefined, h: EngineMessage['header']): void {
    let caller: EngineCaller
    try {
      caller = this.port.caller()
    } catch (error) {
      return this.refuseCaller(channel, error)
    }
    const proof = readHelloProof(h)
    if (proof === 'malformed') return this.refuseProof(channel, 'malformed')
    const port = this.port.proof
    const row = port?.row(this.connection.peer)
    const self = port?.self()
    if (proof && port && row && self && this.startProof(channel, role, h, proof, row, self)) {
      this.state = 'proving'
      return
    }
    // A pairing proven before takes only a proven hello: never downgraded.
    if (row?.pinned || row?.required) {
      if (self) return this.refuseProof(channel, 'proof_required')
      // This computer has no key to prove with: the pairing is not at fault, and its row is left as it is.
      return this.fail(channel, 'identity_missing', new NetError('peer_key_mismatch'))
    }
    // A pairing never proven (a build before proofs, today's phone): its plain hello opens the gate, as before.
    if (!this.open(channel, caller, h)) return
    channel.send(this.port.reply(role))
  }

  /** Sends this side's proof in the hello reply and keeps what the caller's `hello.proof` is checked against. */
  private startProof(
    channel: Channel,
    role: string | undefined,
    h: EngineMessage['header'],
    proof: Exclude<ReturnType<typeof readHelloProof>, 'malformed' | undefined>,
    row: { ownEnrollment: string; pinned?: ComputerId },
    self: NonNullable<ReturnType<HelloProofPort['self']>>
  ): boolean {
    const me = this.port.proof?.endpoint()
    const them = this.connection.endpoint
    if (!me || !them) return false
    const challenge = newChallenge()
    const transcript: ProofTranscript = {
      initiatorEndpoint: them,
      responderEndpoint: me,
      initiatorComputer: proof.computer,
      responderComputer: self.computer,
      initiatorChallenge: proof.challenge,
      responderChallenge: challenge,
      initiatorEnrollment: proof.mine,
      responderEnrollment: Buffer.from(row.ownEnrollment, 'base64url'),
      initiatorYours: proof.yours,
      responderYours: null
    }
    this.proving.set(channel, {
      transcript,
      computerKey: proof.computerKey,
      self: self.computer,
      header: h,
      ...(row.pinned ? { pinned: row.pinned } : {})
    })
    channel.send({
      ...this.port.reply(role),
      ...helloProofFields(self, challenge, row.ownEnrollment),
      proof: Buffer.from(self.sign(proofTranscript(transcript, 'responder'))).toString('base64url')
    })
    return true
  }

  /**
   * A hello on another channel of a connection whose gate is open (a client attached again on the same transport): a
   * proven one is proven again on its channel, so a client that requires the proof gets it; a plain one is answered as
   * today, and refused on a pairing proven before.
   */
  private helloAgain(channel: Channel, role: string | undefined, h: EngineMessage['header']): void {
    let caller: EngineCaller
    try {
      caller = this.port.caller()
    } catch (error) {
      return this.refuseCaller(channel, error)
    }
    const proof = readHelloProof(h)
    if (proof === 'malformed') return this.refuseProof(channel, 'malformed')
    const port = this.port.proof
    const row = port?.row(this.connection.peer)
    const self = port?.self()
    if (proof && port && row && self && this.startProof(channel, role, h, proof, row, self)) return
    if (row?.required || (row?.pinned && self)) return this.refuseProof(channel, 'proof_required')
    this.sideEffects(caller, h)
    channel.send(this.port.reply(role))
  }

  private helloProof(channel: Channel, h: EngineMessage['header']): void {
    const proving = this.proving.get(channel)!
    this.proving.delete(channel)
    const proof = readProof(h.proof)
    if (!proof) return this.refuseProof(channel, 'malformed')
    const checked = checkProof({
      transcript: proving.transcript,
      signer: 'initiator',
      computerKey: proving.computerKey,
      proof,
      self: proving.self,
      ...(proving.pinned ? { pinned: proving.pinned } : {})
    })
    if (!checked.ok) return this.refuseProof(channel, checked.reason)
    // This computer started as a new one while the hello was proving: its proof was made with the old key, so the hello
    // fails and the caller says hello again to the new id. The pairing is not at fault and is not marked.
    if (this.port.proof?.self()?.computer !== proving.self)
      return this.fail(channel, 'identity_reset', new NetError('peer_offline'))
    let caller: EngineCaller
    try {
      caller = this.port.caller()
    } catch (error) {
      return this.refuseCaller(channel, error)
    }
    // The pin, against the row as it is now; a store that fails here closes this connection alone.
    let refusal: ProofRefusal | undefined
    try {
      refusal = this.port.proof?.proven(this.connection.peer, checked.computer, helloName(proving.header))
    } catch (error) {
      return this.fail(channel, 'pin_failed', error)
    }
    if (refusal) return this.refuseProof(channel, refusal, checked.computer)
    if (this.state === 'open') {
      this.sideEffects(caller, proving.header)
      channel.send({ t: 'hello.ok' })
      return
    }
    if (!this.open(channel, caller, proving.header)) return
    channel.send({ t: 'hello.ok' })
  }

  /** The move to open: the hello's side effects, then every held stream in the order it came. */
  private open(channel: Channel, caller: EngineCaller, h: EngineMessage['header']): boolean {
    if (!this.sideEffects(caller, h)) {
      this.fail(channel, 'hello_failed', new NetError('internal'))
      return false
    }
    this.release()
    return true
  }

  /**
   * Opens the gate of a relay connection's bulk companion, which never says hello: the caller's helper dials it by
   * itself, and its app is not told. `EngineSessions` calls this once the connection it belongs to is open, made by the
   * same endpoint under the same grant, so the hello done there stands for both. Nothing is recorded again.
   */
  follow(): void {
    if (this.state === 'waiting') this.release()
  }

  /** The gate is open: every held stream runs, in the order it came. */
  private release(): void {
    this.state = 'open'
    this.handshake = undefined
    clearTimeout(this.timer)
    const held = [...this.held]
    this.held.clear()
    this.heldBytes = 0
    for (const stream of held) {
      try {
        stream.open()
      } catch {
        /* Independent streams. */
      }
    }
    try {
      this.port.opened?.()
    } catch {
      /* The connection's own listeners. */
    }
  }

  /** What the caller said of itself (`calledBy`); false when recording it failed. */
  private sideEffects(caller: EngineCaller, h: EngineMessage['header']): boolean {
    try {
      this.port.calledBy(caller, h)
      return true
    } catch {
      return false
    }
  }

  /**
   * A hello from a caller not served now (its grant not the row's yet, during an SSH add; a removed pairing): that hello
   * alone is refused, and the gate waits for another until its deadline, since the row may still catch up.
   */
  private refuseCaller(channel: Channel, error: unknown): void {
    this.proving.delete(channel)
    if (this.handshake === channel && this.state !== 'open') {
      this.handshake = undefined
      this.state = 'waiting'
    }
    try {
      channel.send({ t: 'error', error: toWireError(error) })
      channel.end()
    } catch {
      /* Closed already. */
    }
  }

  /** A failed check: the row is marked with the reason, the caller is told, and the connection closes. */
  private refuseProof(channel: Channel, reason: ProofRefusal, computer?: ComputerId): void {
    try {
      this.port.proof?.refused(this.connection.peer, reason, computer)
    } catch {
      /* Marking the row is best effort; the connection closes regardless. */
    }
    this.fail(channel, `proof_refused:${reason}`, new NetError('peer_key_mismatch', undefined, { details: { reason } }))
  }

  private fail(channel: Channel, reason: string, error: unknown): void {
    try {
      channel.send({ t: 'error', error: toWireError(error) })
      channel.end()
    } catch {
      /* Closed already. */
    }
    this.close(reason)
  }

  /** Closes the gate for good: what waited is refused, and the host serves nothing more on this connection. */
  close(reason: string): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    clearTimeout(this.timer)
    this.proving.clear()
    this.handshake = undefined
    const held = [...this.held]
    this.held.clear()
    this.heldBytes = 0
    for (const stream of held) {
      try {
        stream.fail(notGreeted())
      } catch {
        /* Independent streams. */
      }
    }
    try {
      this.port.closed(reason)
    } catch {
      /* The connection's own listeners. */
    }
  }
}
