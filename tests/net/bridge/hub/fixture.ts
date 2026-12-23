/**
 * A computer that runs the threads (the target) and one other computer that calls it over the newer networking (the
 * caller). The target is a real profile with a dispatcher, stores and device policy of its own, on which a test
 * registers the methods it is about; the caller is a real `EngineClient`, whose calls cross an in-memory link to the
 * target's `EngineHost`. The two are not paired: tests of two whole daemons use `linked` of `../routed/routerFixture`.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import { BridgeArtifacts } from '../../../../src/mms/bridge/artifacts'
import { BridgeHub, type BridgeHubOptions } from '../../../../src/mms/bridge/hub'
import { checkNodePolicy } from '../../../../src/mms/net/checkNodePolicy'
import { systemClock } from '../../../../src/mms/net/clock'
import type { EngineCaller, RpcMethod } from '../../../../src/mms/net/contracts'
import { FileKeyStore, NetIdentityService } from '../../../../src/mms/net/identity'
import { FileBlobStore } from '../../../../src/mms/net/store/blobs'
import { NetDatabase } from '../../../../src/mms/net/store/database'
import { SqliteExecutionLedger } from '../../../../src/mms/net/store/executions'
import { SqliteNodePolicy } from '../../../../src/mms/net/store/nodePolicy'
import { SqliteStreamStore } from '../../../../src/mms/net/store/streams'
import { DurableRpcDispatcher } from '../../../../src/mms/net/sync/rpcDispatcher'
import { engineEditorRefusal } from '../../../../src/mms/netEngine/editor'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost, type EngineHostPort } from '../../../../src/mms/netEngine/session/host'
import { newId, type NodeId } from '../../../../src/shared/net'
import { NetError } from '../../../../src/shared/net/errors'
import { ENGINE_OWNER_METHODS } from '../../../../src/shared/netEngine/allowlist'
import { fakeLink } from '../../../netEngine/fakeLink'

export const resources: Array<() => void | Promise<void>> = []
export async function cleanup() {
  for (const close of resources.splice(0).reverse()) await close()
}
/** A throwaway folder, removed with the fixture. */
export function temp() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-hub-')))
  resources.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

export async function fixture() {
  const mms = await MousseMainService.create({ homeDir: temp(), headless: true, ownerKind: 'test' })
  await mms.start()
  resources.push(() => mms.stop())
  const targetPath = mms.getProfileHomeDir(),
    targetDb = new NetDatabase({ profileDir: targetPath }),
    targetKeys = new FileKeyStore(targetPath),
    targetIdentity = new NetIdentityService({
      database: targetDb.database,
      keys: targetKeys,
      clock: systemClock,
      coordinator: targetDb
    })
  resources.push(() => targetDb.close())
  await targetIdentity.bootstrapAuthority('Hub target')
  const targetStore = new SqliteStreamStore(targetDb),
    targetBlobs = new FileBlobStore(targetDb),
    policy = new SqliteNodePolicy(targetDb, systemClock)
  resources.push(
    () => targetStore.close(),
    () => targetBlobs.close()
  )
  /** Each computer's own id for the other, as a pairing gives them. */
  const callerNode = newId('node') as NodeId,
    targetNode = newId('node') as NodeId
  /** The caller as the target's checks see it on each of its calls. */
  const caller: EngineCaller = {
    source: 'engine',
    node: callerNode,
    user: targetIdentity.self()!.user,
    grant: 'grant-1',
    endpoint: 'caller-endpoint'
  }
  const targetRpc = new DurableRpcDispatcher({
    db: targetDb,
    executions: new SqliteExecutionLedger(targetDb),
    identity: targetIdentity,
    clock: systemClock,
    authorizeEngine: (method) => authorizePaired(method, caller, policy)
  })
  const targetArtifacts = new BridgeArtifacts({
    db: targetDb,
    identity: targetIdentity,
    keys: targetKeys,
    store: targetStore,
    blobs: targetBlobs,
    rpc: targetRpc,
    clock: systemClock
  })
  const port: Partial<EngineHostPort> = {
    rpc: targetRpc,
    blobs: targetBlobs,
    now: () => Date.now(),
    caller: () => caller,
    revoked: () => new AbortController().signal,
    artifacts: targetArtifacts,
    name: () => 'Hub target',
    callMethod: (id, from) => targetRpc.methodOf(id, from)
  }
  let link!: ReturnType<typeof fakeLink>, client!: EngineClient
  /** The connection drops, if there is one, and the caller connects again. */
  async function reconnect(): Promise<void> {
    link?.cut()
    link = fakeLink({ ownerOnCaller: targetNode, callerOnOwner: callerNode, grant: caller.grant, endpoint: caller.endpoint })
    new EngineHost(link.inbound, port as EngineHostPort)
    client = new EngineClient(link.outbound, {})
    await client.hello('Hub caller')
  }
  await reconnect()
  resources.push(() => link.cut())
  return {
    mms,
    targetPath,
    targetDb,
    targetIdentity,
    targetStore,
    targetBlobs,
    targetRpc,
    /** What the target lets the caller do. */
    policy,
    targetNode,
    callerNode,
    /** The caller's connection to the target now. */
    caller: () => client,
    /** The connection drops and stays down until `reconnect`. */
    cut: () => link.cut(),
    reconnect
  }
}

/** The checks `NetEngineService.authorizeEngine` makes of each call of a connected pairing whose grant is current. */
function authorizePaired(method: RpcMethod, caller: EngineCaller, policy: SqliteNodePolicy): void {
  if (!ENGINE_OWNER_METHODS.has(method.method)) throw new NetError('policy_denied')
  try {
    checkNodePolicy(method, caller.node, policy, {})
  } catch (error) {
    if (error instanceof NetError && error.code === 'forbidden')
      throw new NetError('policy_denied', undefined, { details: error.details })
    throw error
  }
  if (!method.method.startsWith('routed.editor.')) return
  const why = engineEditorRefusal(
    {
      on: () => true,
      row: () => caller,
      blocked: (node) => policy.isBlocked(node),
      connected: () => true,
      workOnThreads: () => true,
      editor: (node) => policy.get(node).editor,
      terminal: (node) => policy.get(node).terminal
    },
    caller.node,
    caller.grant
  )
  if (why && !(why === 'editor_off' && method.method === 'routed.editor.ask'))
    throw new NetError('policy_denied', undefined, why === 'editor_off' ? undefined : { details: { reason: why } })
}

/**
 * The requests a computer makes to others and keeps until they are settled (`BridgeHub`), in a profile of its own.
 * `engine` and `client` are its whole way to the other computers; `restart` closes its database and opens it again.
 */
export async function callerHub(options: Pick<BridgeHubOptions, 'engine' | 'client'>) {
  const profileDir = temp(),
    keys = new FileKeyStore(profileDir)
  let db!: NetDatabase, hub!: BridgeHub
  const open = async (): Promise<void> => {
    db = new NetDatabase({ profileDir })
    const identity = new NetIdentityService({ database: db.database, keys, clock: systemClock, coordinator: db })
    if (!identity.self()) await identity.bootstrapAuthority('Hub caller')
    hub = new BridgeHub({
      db,
      identity,
      keys,
      // What a request to a computer that is not paired meets: the older networking, which is off (`NetService.session`).
      session: () => {
        throw new NetError('disabled')
      },
      ...options
    })
  }
  const close = async (): Promise<void> => {
    hub.close()
    await hub.drain()
    db.close()
  }
  await open()
  resources.push(() => close())
  return {
    hub: () => hub,
    restart: async (): Promise<void> => {
      await close()
      await open()
    }
  }
}
