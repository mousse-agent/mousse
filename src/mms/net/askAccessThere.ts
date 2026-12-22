import { NetError, forbiddenReason, newId, type RpcId } from '../../shared/net'
import { isBotLevel, type BridgeAccessMine, type BridgeAccessThere } from '../../shared/net/local'
import { readReach } from '../../shared/netEngine/reach'

/** One call to the other computer, over whichever connection it is on. */
export type AskRpc = (method: string, params: Record<string, unknown>, options: { id: RpcId; deadlineMs: number }) => Promise<unknown>

/**
 * `bridge.access.there`: `bridge.access.mine` asked of the computer `rpc` reaches, with a refusal or an older build as
 * a result. Both networkings ask it the same way, so the page reads one answer.
 */
export async function askAccessThere(rpc: AskRpc): Promise<BridgeAccessThere> {
  const ask = (method: string) => rpc(method, {}, { id: newId('rpc'), deadlineMs: 10_000 })
  try {
    const answer = (await ask('bridge.access.mine')) as BridgeAccessMine
    if (answer?.v !== 1) return { state: 'unknown', reason: 'older' }
    const { reach: said, ...access } = answer
    const reach = readReach(said)
    // An answer without a bot level gives no bot access.
    return { state: 'known', access: { ...access, bots: isBotLevel(answer.bots) ? answer.bots : 'off', ...(reach ? { reach } : {}) } }
  } catch (error) {
    if (!(error instanceof NetError) || error.code !== 'forbidden') return { state: 'unknown', reason: 'offline' }
    const reason = forbiddenReason(error.details)
    if (reason === 'not_connected') return { state: 'not_connected' }
    // A method it does not have is refused with no reason, as is a call this computer's grant does not cover there:
    // `net.info` tells the two apart. Any other refusal is one.
    const knows = reason !== undefined || (await ask('net.info').then((info) => (info as { access?: unknown } | undefined)?.access === 1, () => false))
    return knows ? { state: 'refused' } : { state: 'unknown', reason: 'older' }
  }
}
