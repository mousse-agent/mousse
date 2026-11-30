import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  newId,
  type NodeDelegation,
  type Roster,
  type RpcArtifactRef,
  type RpcId,
  type StreamDescriptor,
  type BlobId
} from '../../../shared/net'
import {
  ROUTED_STAGE_ITEM_BYTES,
  ROUTED_STAGE_PART_BYTES,
  ROUTED_STAGE_PARTS_IN_FLIGHT,
  routedNetMethod,
  isRoutedReply,
  isStageId,
  type RoutedReply
} from '../../../shared/bridge/routed'
import type { IdentityService, KeyStore } from '../../net/contracts'
import type { BridgeClient } from '../peers'
import { encodeEnvelope } from '../../net/sync/codec'
import { DomainRpcError } from '../../protocol/domainRegistry'
import { refusalError } from './computerErrors'

export interface StagerDeps {
  identity: Pick<IdentityService, 'self' | 'pinnedRootKey' | 'roster' | 'verifySigned'>
  keys: Pick<KeyStore, 'signAsNode'>
  clock: { now(): number }
}

/** One call of a value sent a part at a time, made the way every routed call is (`RoutedClient`'s own path). */
export type StageCall = (
  method: 'stage.open' | 'stage.part',
  params: Record<string, unknown>,
  options: { idem: string; signal: AbortSignal }
) => Promise<RoutedReply>

/** The first and the longest wait before a call refused as busy is made again (`uploadInParts`). */
export const STAGE_BUSY_FIRST_MS = 50
export const STAGE_BUSY_MAX_MS = 2_000
/**
 * A busy refusal that comes back within this is a full queue on the link, which refused the part without sending it.
 * One that took longer already waited (the new networking waits a minute for the owner to take another stream) and ends
 * the upload.
 */
export const STAGE_BUSY_AT_ONCE_MS = 1_000

export interface PartUploadOptions {
  signal: AbortSignal
  /** How long the upload may go without the owner holding more of the value, before it ends with `stalled()`. */
  stallMs: number
  stalled(): Error
  /** Parts in flight at once; `ROUTED_STAGE_PARTS_IN_FLIGHT` unless a test says otherwise. */
  window?: number
}

/**
 * Where an upload stands on the caller's side. The caller saves nothing: what survives a restart is the owner's saved
 * state of the value (`PartedState` in `staging.ts`), which `stage.open` reads back, so a new run goes on from it.
 *
 * - `opening`: asking the owner where the value stands. `attempt` 1 is the one more opening a value the owner no longer
 *   holds gets.
 * - `sending`: the owner holds the first `held` bytes of `stage` in order; parts go from there. A pass sends every part
 *   left once; `round` counts passes, and `roundFrom` is what was held when this one began.
 * - `complete`: the owner holds the whole value, as `stage`.
 * - `failed`: it ends with `error`.
 *
 * `uploadTransition` is the only way from one to the next.
 */
export type UploadState =
  | { kind: 'opening'; attempt: 0 | 1 }
  | { kind: 'sending'; attempt: 0 | 1; stage: string; held: number; round: number; roundFrom: number }
  | { kind: 'complete'; stage: string }
  | { kind: 'failed'; error: unknown }

/**
 * What can happen to an upload: the owner answered an opening (`opened`), a part's answer says how much it holds in
 * order (`held`), a pass ended with every part answered (`passed`), or a call failed: refused, the link, the stall or a
 * cancel (`refused`).
 */
export type UploadEvent =
  | { kind: 'opened'; stage: string; received: number }
  | { kind: 'held'; received: number }
  | { kind: 'passed' }
  | { kind: 'refused'; error: unknown }

/** The state an upload of `size` bytes moves to from `state` on `event`. Nothing leaves `complete` or `failed`. */
export function uploadTransition(state: UploadState, event: UploadEvent, size: number): UploadState {
  if (state.kind === 'complete' || state.kind === 'failed') return state
  if (event.kind === 'refused') {
    // The owner no longer holds the value (it expired, or was dropped): it is opened once more, and goes on from
    // whatever the owner still has of the same bytes.
    const notHeld = event.error instanceof DomainRpcError && event.error.code === 'stage_not_found'
    return notHeld && state.attempt === 0 ? { kind: 'opening', attempt: 1 } : { kind: 'failed', error: event.error }
  }
  if (state.kind === 'opening') {
    if (event.kind !== 'opened') return state
    return event.received >= size
      ? { kind: 'complete', stage: event.stage }
      : { kind: 'sending', attempt: state.attempt, stage: event.stage, held: event.received, round: 0, roundFrom: event.received }
  }
  if (event.kind === 'opened') return state
  if (event.kind === 'held') {
    if (event.received <= state.held) return state
    return event.received >= size ? { kind: 'complete', stage: state.stage } : { ...state, held: event.received }
  }
  // Every part went and the owner still lacks some: it lost the ones that came ahead (a restart there). They go again
  // in a new pass, as long as the last one got further; one that got nowhere means the owner keeps nothing it takes.
  return state.held === state.roundFrom
    ? { kind: 'failed', error: new DomainRpcError('stage_unavailable', 'The other computer did not keep what was sent. Try again shortly.') }
    : { ...state, round: state.round + 1, roundFrom: state.held }
}

/**
 * Sends one value a part at a time and answers the id the owner holds it under, moving through `UploadState`.
 * `routed.stage.open` says how much of the same value (size and digest) the owner already holds, and the upload goes on
 * from there. Several parts are in flight at once, never more than the owner takes ahead of what it holds in order.
 * There is no fixed total time: the upload ends only when the owner has held no more of the value for `stallMs`, so a
 * slow relay that keeps moving gets there.
 */
export async function uploadInParts(call: StageCall, value: unknown, options: PartUploadOptions): Promise<string> {
  const bytes = Buffer.from(JSON.stringify(value))
  const size = bytes.length
  if (size > ROUTED_STAGE_ITEM_BYTES)
    throw new DomainRpcError('too_large', 'That is too large to send to another computer.', { bytes: size, max: ROUTED_STAGE_ITEM_BYTES })
  const blob = `blb_${createHash('sha256').update(bytes).digest('hex')}`
  const window = options.window ?? ROUTED_STAGE_PARTS_IN_FLIGHT
  // Every request id comes from this upload's: a part asked for again after a lost link is found, not run twice.
  const upload = newId('rpc')
  const stall = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  // The last busy refusal since the owner last held more: what the upload ends with if it never moves again.
  let busy: unknown
  const moved = (): void => {
    busy = undefined
    clearTimeout(timer)
    timer = setTimeout(() => stall.abort(new DOMException('The upload stopped moving.', 'TimeoutError')), options.stallMs)
    timer.unref?.()
  }
  const signal = AbortSignal.any([options.signal, stall.signal])
  const read = (reply: RoutedReply): { stage: string; received: number } => {
    if (!reply.ok) throw refusalError(reply.error)
    const result = reply.result as { stage?: unknown; received?: unknown } | undefined
    const received = result?.received
    if (!isStageId(result?.stage) || !Number.isSafeInteger(received) || (received as number) < 0 || (received as number) > size)
      throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
    return { stage: result.stage, received: received as number }
  }
  /**
   * One call, made again while it is refused as busy at once: the link's queue is full (other calls, or other uploads,
   * share it) and nothing went, so the same request goes again, after a wait that grows. It ends with the upload's
   * stall, which then says the computer was busy. A refusal that came after a wait is the answer (`STAGE_BUSY_AT_ONCE_MS`).
   */
  const patiently = async (attempt: () => Promise<RoutedReply>, stop: AbortSignal): Promise<RoutedReply> => {
    for (let wait = STAGE_BUSY_FIRST_MS; ; wait = Math.min(wait * 2, STAGE_BUSY_MAX_MS)) {
      const started = Date.now()
      try {
        return await attempt()
      } catch (error) {
        const atOnce = Date.now() - started < STAGE_BUSY_AT_ONCE_MS
        if (!(error instanceof DomainRpcError && error.code === 'rate_limited') || !atOnce || stop.aborted) throw error
        busy = error
        await delay(wait, undefined, { signal: stop })
      }
    }
  }
  const heldIn = (state: UploadState): number => (state.kind === 'sending' ? state.held : state.kind === 'complete' ? size : -1)
  let state: UploadState = { kind: 'opening', attempt: 0 }
  const step = (event: UploadEvent): void => {
    const before = heldIn(state)
    state = uploadTransition(state, event, size)
    if (heldIn(state) > before) moved()
  }

  /** One pass of `sending`: parts from what the owner holds, until the state moves on. */
  const pass = async (from: Extract<UploadState, { kind: 'sending' }>): Promise<void> => {
    const parts = new AbortController()
    const partSignal = AbortSignal.any([signal, parts.signal])
    const inflight = new Map<number, Promise<void>>()
    const sameStage = (): boolean => state.kind === 'sending' && state.stage === from.stage
    const current = (): Extract<UploadState, { kind: 'sending' }> | undefined =>
      state.kind === 'sending' && state.stage === from.stage && state.round === from.round && state.attempt === from.attempt ? state : undefined
    const send = (offset: number): void => {
      const data = bytes.subarray(offset, offset + ROUTED_STAGE_PART_BYTES)
      const job = patiently(
        () =>
          call(
            'stage.part',
            { stage: from.stage, offset, dataB64: data.toString('base64') },
            { idem: `${upload}:${from.attempt}:${from.round}:${offset}`, signal: partSignal }
          ),
        partSignal
      )
        .then((reply) => {
          const answer = read(reply)
          if (answer.stage !== from.stage) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
          // What the owner holds is true whenever it was said, so a late answer still counts.
          if (sameStage()) step({ kind: 'held', received: answer.received })
        })
        .catch((error: unknown) => {
          // A part this pass stopped itself is not a failure of the upload.
          if (current() && !parts.signal.aborted) step({ kind: 'refused', error })
        })
        .finally(() => inflight.delete(offset))
      inflight.set(offset, job)
    }
    let next = from.held
    for (let now = current(); now; now = current()) {
      next = Math.max(next, now.held)
      while (inflight.size < window && next < size && next < now.held + window * ROUTED_STAGE_PART_BYTES) {
        send(next)
        next += ROUTED_STAGE_PART_BYTES
      }
      if (!inflight.size) {
        step({ kind: 'passed' })
        break
      }
      await Promise.race(inflight.values())
    }
    parts.abort()
    await Promise.allSettled(inflight.values())
  }

  // `step` moves the state from inside the calls' callbacks, so it is read afresh each time round.
  const latest = (): UploadState => state
  try {
    moved()
    for (let now = latest(); now.kind === 'opening' || now.kind === 'sending'; now = latest()) {
      if (now.kind === 'sending') {
        await pass(now)
        continue
      }
      try {
        const opened = await patiently(() => call('stage.open', { size, blob }, { idem: `${upload}:open:${now.attempt}`, signal }), signal)
        step({ kind: 'opened', ...read(opened) })
      } catch (error) {
        step({ kind: 'refused', error })
      }
    }
  } finally {
    clearTimeout(timer)
  }
  const end = latest()
  if (end.kind === 'complete') return end.stage
  if (stall.signal.aborted && !options.signal.aborted) throw busy ?? options.stalled()
  throw (end as Extract<UploadState, { kind: 'failed' }>).error
}

/**
 * Sends a value that is too large for a request ahead of the call that uses it: it goes up as the
 * input artifact of a `routed.stage` request, and the owner keeps it for the call that names it in
 * `stagedValues`. The value is the JSON text of what the call would have carried inline. Used only for an owner
 * from before `routed.stage.open`, which gets the value a part at a time instead (`uploadInParts`).
 */
export class RoutedStager {
  constructor(private readonly deps: StagerDeps) {}

  /** The id the owner gives the staged value (`stg_…`). */
  async stage(session: Pick<BridgeClient, 'rpc' | 'putBlob' | 'append'>, value: unknown, signal?: AbortSignal): Promise<string> {
    const bytes = Buffer.from(JSON.stringify(value))
    if (bytes.length > ROUTED_STAGE_ITEM_BYTES)
      throw new DomainRpcError('too_large', 'That is too large to send to another computer.', {
        bytes: bytes.length,
        max: ROUTED_STAGE_ITEM_BYTES
      })
    const { identity, keys, clock } = this.deps
    const id = newId('rpc') as RpcId
    const descriptor = (await session.rpc(
      'bridge.artifacts.open',
      { forRpcId: id, forMethod: routedNetMethod('stage') },
      { id: newId('rpc'), idem: `open-${id}`, deadlineMs: 20_000, signal }
    )) as StreamDescriptor
    const blob = `blb_${createHash('sha256').update(bytes).digest('hex')}` as BlobId
    await session.putBlob(descriptor.id, blob, bytes, false)
    const self = identity.self()
    if (!self) throw new DomainRpcError('not_enrolled', 'This computer is not part of a network.')
    const root = identity.pinnedRootKey(self.user)
    const signed = identity.roster(self.user)
    if (!root || !signed) throw new DomainRpcError('roster_conflict', 'No usable roster.')
    const roster = identity.verifySigned<Roster>(signed, root)
    const delegation = roster.nodes
      .map((row) => identity.verifySigned<NodeDelegation>(row, root))
      .filter((row) => row.subject === self.node)
      .sort((a, b) => b.keyEpoch - a.keyEpoch || b.issuedAt - a.issuedAt)[0]
    if (!delegation) throw new DomainRpcError('bad_delegation', 'This device has no delegation.')
    const event = newId('event')
    const envelope = encodeEnvelope({
      v: 1,
      minor: 0,
      id: event,
      stream: descriptor.id,
      type: 'artifact.published',
      crit: false,
      author: { user: self.user, node: self.node, keyEpoch: delegation.keyEpoch },
      ts: clock.now(),
      body: { rpc: id, purpose: 'input' },
      blobs: [{ id: blob, bytes: bytes.length, mime: 'application/json' }]
    })
    await session.append(descriptor.id, event, envelope, keys.signAsNode(envelope))
    const ref: RpcArtifactRef = { stream: descriptor.id, event, blob }
    const reply = await session.rpc(
      routedNetMethod('stage'),
      { input: ref },
      { id, idem: `stage-${id}`, deadlineMs: 60_000, signal }
    )
    if (!isRoutedReply(reply)) throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
    if (!reply.ok) throw refusalError(reply.error)
    const staged = (reply.result as { stage?: unknown } | undefined)?.stage
    if (typeof staged !== 'string')
      throw new DomainRpcError('bad_reply', 'The other computer sent an unreadable reply.')
    return staged
  }
}
