/**
 * Two real daemons linked over a real Net session: `owner` runs the threads and `caller` is the
 * computer whose window works on them. The caller's router is switched on, the owner lets other
 * computers work on its threads, and a call is made the way the protocol server makes it, as a `gui`
 * connection of the caller.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, vi } from 'vitest'
import { MousseMainService } from '../../../../src/mms/MousseMainService'
import type { OwnerRoutes } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import type { RoutedClient, RoutedClientDeps } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { ComputerStatus, ComputerStatusKind } from '../../../../src/shared/netEngine/computerStatus'
import type { ThreadRouter } from '../../../../src/mms/bridge/routed/ThreadRouter'
import type { DomainConnectionContext } from '../../../../src/mms/protocol/domainRegistry'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import type { NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import { testHarness } from '../../../../src/mms/run/testkit/harness'
import { PI, piAdapter, type Script } from '../../../run/phase6Fixture'
import { liveViewsOver } from '../live/liveLink'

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

async function profile(startDaemon: boolean): Promise<MousseMainService> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-router-')))
  const mms = await MousseMainService.create({
    homeDir: home,
    repoRoot: home,
    headless: true,
    requireOwnership: false
  })
  homeOf.set(mms, home)
  cleanups.push(
    () => { try { rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }) } catch { /* a database file the system still holds is left to the temp folder */ } },
    () => mms.stop()
  )
  if (startDaemon) await mms.start()
  return mms
}

export interface ProtocolEvent {
  type: string
  data: any
  threadId?: string
}

export type ClientType = 'gui' | 'cli' | 'bridge' | 'test'

export async function linked({ startDaemons = false } = {}) {
  const owner = await profile(startDaemons),
    caller = await profile(startDaemons)
  await owner.net.request('net.init', { listen: true })
  await owner.net.request('net.protect', { passphrase: 'bridge-router-owner' })
  const invite = (await owner.net.request('bridge.invite', {})) as { invite: string }
  await caller.net.request('bridge.join', { invite: invite.invite })
  await caller.net.request('net.protect', { passphrase: 'bridge-router-caller' })
  const node = owner.net.runtime().identity.self()!.node as NodeId,
    callerNode = caller.net.runtime().identity.self()!.node as NodeId
  await vi.waitFor(() => expect(caller.net.session(node).state()).toBe('open'), { timeout: 15_000 })
  await owner.net.request('bridge.workOnThreads', { enabled: true })
  liveViewsOver({ caller, owner, node, callerNode })
  const networking = (on: boolean) => {
    ;(caller.net as unknown as { config: { enabled: boolean } }).config.enabled = on
  }

  // The sequence of the caller's event ring, as the protocol server numbers it.
  let sequence = 0
  caller.protocolSequence = () => sequence
  const events: ProtocolEvent[] = []
  caller.events.on('protocol:event', ((event: ProtocolEvent) => {
    sequence += 1
    events.push(event)
  }) as (data: unknown) => void)

  const insideOwner = owner.bridge as unknown as { routes: OwnerRoutes }
  const router = (caller.bridge as unknown as { router: ThreadRouter }).router
  const client = (): RoutedClient => router.client
  /**
   * The owner's status as the caller's routed client reads it, the one gate of every call to it: `kind` from now on,
   * changed with `becomes` (which wakes a call waiting for it), back to the real one with `restore`.
   */
  const statusIs = (kind: ComputerStatusKind) => {
    const deps = (router.client as unknown as { deps: RoutedClientDeps }).deps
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
    networking,
    events,
    router,
    client,
    statusIs,
    connection,
    dispatch,
    thread,
    qualified,
    insideOwner,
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
