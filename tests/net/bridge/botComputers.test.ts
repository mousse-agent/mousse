/**
 * Which other computers' bots the viewing computer lists (`PeerDirectory.botComputers`): unlike the computers whose
 * threads are listed, a roster device that is away stays (its bots are listed offline from their copy), a pairing that
 * no longer accepts this one is left out (so its bots go), and an unreadable roster or a starting engine says "not
 * known" rather than "none", so nothing is forgotten on a bad moment.
 */
import { describe, expect, it } from 'vitest'
import { PeerDirectory, type EngineDirectoryPort, type PeerRow } from '../../../src/mms/bridge/peers'
import { newId, type NodeId } from '../../../src/shared/net'

const SELF = newId('node') as NodeId
const AWAY = newId('node') as NodeId
const HERE = newId('node') as NodeId
const PAIRED = newId('node') as NodeId
const REFUSING = newId('node') as NodeId

function directory(options: { roster?: 'ok' | 'unreadable'; engine?: { settled?: boolean; refusing?: boolean; notUsed?: boolean; grouped?: boolean } } = {}) {
  const delegation = (subject: NodeId, name: string) => ({ payload: { subject, keyEpoch: 1, issuedAt: 1, name, caps: ['read', 'settings'] } })
  const identity = {
    self: () => ({ user: 'user', node: SELF }),
    pinnedRootKey: () => 'root',
    roster: () => (options.roster === 'unreadable' ? undefined : { payload: { nodes: [delegation(SELF, 'This one'), delegation(AWAY, 'Away'), delegation(HERE, 'Here')], revoked: [] } }),
    verifySigned: (signed: { payload: unknown }) => signed.payload
  }
  const runtime = {
    identity,
    connections: { connected: (node: NodeId) => node === HERE },
    policy: { get: () => ({ blocked: false }) },
    enrollment: { nodeKind: () => undefined }
  }
  const row = (node: NodeId, name: string) => ({ node, name }) as PeerRow
  const engine = options.engine && {
    on: () => true,
    settled: () => options.engine!.settled !== false,
    rows: (displayOnly = false) => displayOnly && options.engine?.grouped
      ? [row(PAIRED, 'Paired')]
      : [row(PAIRED, 'Paired'), row(REFUSING, 'Refusing')],
    accepted: (node: NodeId) => !(options.engine!.refusing && node === REFUSING),
    // REFUSING's pairing made one way the other way round: it uses this computer, which never calls it.
    computerStatus: (node: NodeId) => (options.engine!.notUsed && node === REFUSING ? { kind: 'not_used' } : { kind: 'online' })
  }
  return new PeerDirectory({
    net: { v1On: () => true, runtime: () => runtime } as never,
    engine: () => engine as unknown as EngineDirectoryPort | undefined
  })
}

describe('the computers whose bots are listed', () => {
  it('keeps both grants in the access roster while listing a verified computer once', () => {
    const peers = directory({ engine: { grouped: true } })
    expect(peers.accountDevices()).toEqual(expect.arrayContaining([PAIRED, REFUSING]))
    expect(peers.botComputers()?.computers.map(ref => ref.node)).toEqual([AWAY, HERE, PAIRED])
    expect(peers.computers()?.map(ref => ref.node)).toEqual([HERE, PAIRED])
  })
  it('leave out a pairing that no longer accepts this one, so its bots go', () => {
    const peers = directory({ engine: { refusing: true } })
    expect(peers.botComputers()?.computers.map((ref) => ref.node)).toEqual([AWAY, HERE, PAIRED])
  })
})
