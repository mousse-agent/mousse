import { NetError, type NodeId } from '../../shared/net'
import type { TunnelFailure } from '../../shared/net/tunnel'
import { TunnelError } from '../net/editor/tunnel'
import { DomainRpcError } from '../protocol/domainRegistry'
import { askUpdate, type UpdateThereParams } from '../updates/askUpdate'
import type { BridgeClient } from './session/client'

/**
 * The one status gate of a call to another computer (`RoutedClient.reach` and `explain`), for what the engine sends
 * outside a routed row: an editor link and the steps of updating a computer. Online, the call goes; connecting, it
 * waits for the status to change (at most `connectWaitMs`); offline, cut off for its version, or no longer letting
 * this computer in, it fails at once with that kind and the computer's name, and nothing is sent.
 */
export interface StatusGate {
  reach(node: NodeId, signal?: AbortSignal): Promise<BridgeClient>
  /** What an error a request to `node` failed with on its way means for the person (`computer_*`, with its name). */
  explain(error: unknown, node: NodeId, method: string): unknown
}

/**
 * `net.update.there` for a pairing, through the gate. Every step needs the computer reachable now: a computer cut off
 * for its version is not updated over the link (no session is used then); it is updated over SSH or on itself, as its
 * row in Devices says. `refresh` and `version` ask it what it runs (`askInfo`, the status's own fact source, which
 * keeps the answer); the `update.*` steps go to its update service. `ask` is called after the wait, right before a step
 * is sent: it throws when nobody may ask for it any more.
 */
export async function updateThereGated(
  gate: StatusGate,
  params: UpdateThereParams,
  askInfo: (node: NodeId) => Promise<{ version: string; update?: unknown } | undefined>,
  ask?: () => void
): Promise<unknown> {
  const node = params.node as NodeId
  const client = await gate.reach(node)
  ask?.()
  if (params.step === 'refresh' || params.step === 'version') {
    const info = await askInfo(node)
    if (params.step === 'refresh') return { ok: true }
    // What it answered just now, never what was kept from before: no answer is an error.
    if (!info) throw gate.explain(new NetError('peer_offline'), node, 'net.info')
    return { version: info.version, ...(info.update ? { update: info.update } : {}) }
  }
  try {
    return await askUpdate((method, body, options) => client.rpc(method, body, options), params)
  } catch (error) {
    throw gate.explain(error, node, `update.${params.step}`)
  }
}

/**
 * The tunnel word for a computer the gate refused, as the window's editor flow reads a refused routed call
 * (`connectionFailureOf`): still connecting reads as offline, cut off for its version as a version that cannot carry
 * editor connections, no longer letting this computer in as blocked (or the grant or switch it names). The message
 * keeps the kind's own words and the computer's name.
 */
const EDITOR_FAILURES: Readonly<Record<string, TunnelFailure>> = {
  computer_offline: 'offline',
  computer_connecting: 'offline',
  computer_needs_update: 'unsupported',
  computer_forbidden: 'blocked',
  cancelled: 'cancelled'
}

/** Waits for `node` through the gate before an editor link is made; a refusal is a `TunnelError` with a fixed word. */
export async function reachForEditor(gate: StatusGate, node: NodeId, signal?: AbortSignal): Promise<void> {
  try {
    await gate.reach(node, signal)
  } catch (error) {
    if (!(error instanceof DomainRpcError)) throw error
    const reason = (error.details as { reason?: unknown } | undefined)?.reason
    const failure =
      error.code === 'computer_forbidden' && reason === 'capability'
        ? reason
        : EDITOR_FAILURES[error.code]
    if (failure) throw new TunnelError(failure, error.message)
    throw error
  }
}
