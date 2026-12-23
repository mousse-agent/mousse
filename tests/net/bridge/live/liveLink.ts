/**
 * Live views between two daemons linked over the older networking, which carries none: one in-memory engine connection
 * for each session of that link, served by the owner as its engine serves one.
 */
import type { MousseMainService } from '../../../../src/mms/MousseMainService'
import type { BridgeProfileService } from '../../../../src/mms/bridge/BridgeProfileService'
import type { PeerDirectory } from '../../../../src/mms/bridge/peers'
import type { BridgeClient } from '../../../../src/mms/net/contracts'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import type { NodeId } from '../../../../src/shared/net'
import { fakeLink, sayHello } from '../../../netEngine/fakeLink'

export function liveViewsOver(link: {
  caller: MousseMainService
  owner: MousseMainService
  /** The owner, as the caller knows it. */
  node: NodeId
  /** The caller, as the owner knows it. */
  callerNode: NodeId
}): void {
  const { caller, owner, node, callerNode } = link
  const peers = (caller.bridge as unknown as { peers: PeerDirectory }).peers
  const real = peers.client.bind(peers)
  const connections = new WeakMap<BridgeClient, Promise<EngineClient>>()
  const connect = async (session: BridgeClient): Promise<EngineClient> => {
    const { inbound, outbound } = fakeLink({ ownerOnCaller: node, callerOnOwner: callerNode, grant: 'grant', endpoint: 'e' })
    new EngineHost(inbound, {
      caller: () => ({ node: callerNode, grant: 'grant' }) as never,
      revoked: () => new AbortController().signal,
      name: () => 'owner',
      view: (_caller: unknown, ...rest: unknown[]) => {
        // As the owner knows this caller now: a session of the link that ended authorizes nothing.
        const known = owner.net.session(callerNode).peer
        return (owner.bridge as unknown as { openView(...args: unknown[]): Promise<void> }).openView(known, ...rest)
      }
    } as never)
    ;(session as unknown as { onClosed(listener: () => void): void }).onClosed(() => outbound.close('link_lost'))
    await sayHello(outbound)
    return new EngineClient(outbound, {} as never)
  }
  peers.client = (asked) => {
    const session = real(asked)
    if (asked === node && !session.view)
      (session as { view: unknown }).view = async (...args: Parameters<EngineClient['view']>) => {
        const connection = connections.get(session) ?? connect(session)
        connections.set(session, connection)
        return (await connection).view(...args)
      }
    return session
  }
}
