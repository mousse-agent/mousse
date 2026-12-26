/**
 * Two real daemons paired and connected over the engine (`Fabric`, with its fake helpers): `owner` runs the threads and
 * `caller` is the computer whose window works on them. Each is one of the other's owner's own. The caller's
 * router is switched on, and a call is made the way the protocol server makes it, as a `gui`
 * connection of the caller.
 */
import { expect, onTestFinished, vi } from 'vitest'
import type { MousseMainService } from '../../../../src/mms/MousseMainService'
import type { OwnerRoutes } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import type { RoutedClient, RoutedClientDeps } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { ComputerStatus, ComputerStatusKind } from '../../../../src/shared/netEngine/computerStatus'
import type { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import type { EngineCaller } from '../../../../src/mms/net/contracts'
import type { ProjectScope } from '../../../../src/shared/accessByPerson'
import type { Level } from '../../../../src/shared/people'
import { letThem, peopleOf } from '../../../access/people'
import type { DomainConnectionContext } from '../../../../src/mms/protocol/domainRegistry'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import type { NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { Fabric } from '../../../netEngine/checks/harness'
import { PI, piAdapter, type Script } from '../../../run/phase6Fixture'

export const cleanups: Array<() => void | Promise<void>> = []
export async function cleanupAll(): Promise<void> {
  for (const close of cleanups.splice(0).reverse()) await close()
}

/** The home folder of each daemon a fixture made, for tests that read what a daemon keeps on disk. */
export const homeOf = new Map<MousseMainService, string>()

export function scriptTurns(mms: MousseMainService, script: Script): void {
  mms.settings.set({ provider: PI })
  mms.orchestrator.setHarness(
    testHarness({ adapters: [piAdapter(script)], profileHome: mms.getProfileHomeDir() })
  )
}

/** An answered approval of a thread and the "Always" rule it made, as the run engine keeps them; its id is `fp-<requestId>`. */
export function alwaysRule(mms: MousseMainService, threadId: string, requestId: string, answeredBy: unknown): void {
  const db = mms.runEngine.store.db
  db.statement(
    `INSERT INTO approval_requests(request_id, thread_id, instance_id, provider, action, permission_key, fingerprint, questions, answer_path, status, answered_by, created_at)
     VALUES(?, ?, 'i', 'p', 'command', 'bash', ?, '[]', 'live', 'answered', ?, '2026-01-01T00:00:00Z')`
  ).run(requestId, threadId, `fp-${requestId}`, JSON.stringify(answeredBy))
  db.statement(
    `INSERT INTO approval_rules(thread_id, fingerprint, permission_key, action, summary, granted_under, source_request_id, created_at)
     VALUES(?, ?, 'bash', 'command', ?, 'accept_edits', ?, '2026-01-01T00:00:00Z')`
  ).run(threadId, `fp-${requestId}`, `run ${requestId}`, requestId)
}

/**
 * Holds every real turn at the scripted provider until the test releases them. `entered` is the first one held, whichever
 * thread it is in; a test with more than one waits for the run it means with `holds`.
 */
export function holdTurn(mms: MousseMainService, reply: string) {
  const entered = Promise.withResolvers<string>()
  const held = new Set<string>()
  const done = Promise.withResolvers<void>()
  onTestFinished(() => done.resolve())
  scriptTurns(mms, async ({ runId }) => {
    held.add(runId)
    entered.resolve(runId)
    await done.promise
    return reply
  })
  const holds = (runId: string) => vi.waitFor(() => expect(held.has(runId), `the turn of ${runId} has started`).toBe(true), { timeout: 20_000 })
  return { entered: entered.promise, holds, release: () => done.resolve() }
}

export interface ProtocolEvent {
  type: string
  data: any
  threadId?: string
}

export type ClientType = 'gui' | 'cli' | 'bridge' | 'test'

/** `features`: what the helpers say they can do, beside what every one can (`FakeNetwork.features`). */
export async function linked({ startDaemons = false, features = [] as string[] } = {}) {
  const fabric = new Fabric()
  if (features.length) {
    fabric.network.minor = 2
    fabric.network.bothWays = true
    fabric.network.features.push(...features)
  }
  // A lost connection is dialled again by the helper itself, as the real one does.
  fabric.network.keeper = { told: async () => undefined }
  cleanups.push(() => fabric.close())
  let at = 0
  const computer = async (name: string) => {
    // Helpers that list features dial by address.
    if (features.length) {
      const identity = Buffer.from(`endpoint-${name}`).toString('hex')
      fabric.network.routes.set(identity, [`tcp://192.168.67.${++at}:47100`])
      fabric.network.ports.set(identity, 47100)
    }
    const made = await fabric.computer(name)
    homeOf.set(made.mms, made.home)
    if (startDaemons) await made.mms.start()
    return made
  }
  const owner = await computer('owner'),
    caller = await computer('caller')
  const { ownerOnCaller: node, callerOnOwner: callerNode, grant } = await fabric.pair(owner, caller)
  await fabric.connect(caller, node)
  return {
    ...linkOf({ owner: owner.mms, caller: caller.mms, node, callerNode, events: caller.events }),
    fabric,
    /** Another computer beside the two, linked to neither. */
    computer,
    ownerComputer: owner,
    callerComputer: caller,
    /** The caller's own id, as it knows itself. */
    callerSelf: caller.mms.net.runtime().identity.self()!.node as NodeId,
    /** The caller as the owner's checks see it on each of its calls. */
    callerHere: {
      source: 'engine',
      node: callerNode,
      user: owner.mms.net.runtime().identity.self()!.user,
      grant,
      endpoint: caller.endpoint
    } satisfies EngineCaller,
    /** The caller's connection to the owner, for a call made below its router. */
    session: () => caller.mms.netEngine.client(node),
    /** The connection between them is lost, as a path that went; it comes back by itself. */
    dropLink: () => fabric.network.cut(owner.endpoint, caller.endpoint),
    /** Runs `work` while the owner is out of reach, as when it sleeps, and connects to it again after. */
    whileAway: async <T>(work: () => Promise<T>): Promise<T> => {
      await fabric.away(owner)
      try {
        await vi.waitFor(() => expect(caller.mms.netEngine.computerStatus(node)?.kind).toBe('offline'), { timeout: 15_000 })
        return await work()
      } finally {
        await fabric.back(owner)
        await fabric.connect(caller, node)
      }
    },
    /** The caller's Networking switch; on again, it is connected to the owner when this resolves. */
    networking: async (on: boolean): Promise<void> => {
      if (!on) return caller.mms.netEngine.disable()
      await fabric.back(caller)
      await fabric.connect(caller, node)
    }
  }
}

/** What a test does with two linked daemons, whichever networking links them. */
export function linkOf({
  owner,
  caller,
  node,
  callerNode,
  events
}: {
  owner: MousseMainService
  caller: MousseMainService
  /** The owner, as the caller knows it. */
  node: NodeId
  /** The caller, as the owner knows it. */
  callerNode: NodeId
  /** What the caller's windows heard. */
  events: ProtocolEvent[]
}) {
  const insideOwner = owner.bridge as unknown as { routes: OwnerRoutes }
  const router = (caller.bridge as unknown as { router: ThreadRouter }).router
  const client = (): RoutedClient => router.client
  /** What the caller's routed client is made with, for a client of a test that changes one part of it. */
  const clientDeps = (): RoutedClientDeps => (router.client as unknown as { deps: RoutedClientDeps }).deps
  /**
   * The owner's status as the caller's routed client reads it, the one gate of every call to it: `kind` from now on,
   * changed with `becomes` (which wakes a call waiting for it), back to the real one with `restore`.
   */
  const statusIs = (kind: ComputerStatusKind) => {
    const deps = clientDeps()
    let current = kind
    const waiting: Array<() => void> = []
    const wake = (): void => {
      for (const resolve of waiting.splice(0)) resolve()
    }
    const realStatus = deps.status!.bind(deps)
    const realChanged = deps.changed.bind(deps)
    const status = vi.spyOn(deps, 'status').mockImplementation((asked) =>
      asked === node
        ? ({
            kind: current,
            since: 0,
            revision: 1,
            links: { out: current === 'online' ? 'ready' : 'down', in: false },
            facts: { calls: true, accepted: current !== 'denied' },
            ...(current === 'update' ? { side: 'there' } : {})
          } as ComputerStatus)
        : realStatus(asked))
    const changed = vi.spyOn(deps, 'changed').mockImplementation((asked, signal) =>
      asked === node
        ? new Promise<void>((resolve) => {
            waiting.push(resolve)
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
        : realChanged(asked, signal))
    return {
      becomes(next: ComputerStatusKind): void {
        current = next
        wake()
        router.client.statusChanged(node)
      },
      /** How many calls wait for its status to change. */
      waiting: (): number => waiting.length,
      restore(): void {
        status.mockRestore()
        changed.mockRestore()
        wake()
        router.client.statusChanged(node)
      }
    }
  }

  const connection = (id: string, clientType: ClientType = 'gui'): DomainConnectionContext => ({
    id,
    clientType,
    capabilities: new Set(),
    binding: { profileId: caller.profileId, epoch: 1 }
  })
  const dispatch = (
    method: string,
    params: unknown,
    conn: DomainConnectionContext = connection('window-1')
  ): Promise<any> =>
    dispatchMethod(
      { mms: caller, connection: conn, globalSequence: () => caller.protocolSequence() },
      method,
      params
    )
  const thread = (name = 'A thread') => owner.threads.createThread(name)
  const qualified = (id: string) => qualifyId(node, id)
  return {
    owner,
    caller,
    node,
    callerNode,
    events,
    router,
    client,
    clientDeps,
    statusIs,
    connection,
    dispatch,
    thread,
    qualified,
    insideOwner,
    /** The caller is somebody else's from the first time on, and they may do this much. It was the owner's own before. */
    may: (level: Level, projects?: ProjectScope) => letThem(peopleOf(owner), callerNode, level, projects),
    /** Resolves with the error a call is refused with. */
    refused: async (run: Promise<unknown>): Promise<{ code: string; message: string; details?: unknown }> => {
      try {
        await run
      } catch (error) {
        return error as { code: string; message: string; details?: unknown }
      }
      throw new Error('The call was not refused.')
    }
  }
}
