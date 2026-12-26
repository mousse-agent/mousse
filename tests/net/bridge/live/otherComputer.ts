/**
 * Another computer of the user as this one reaches it: its live views, served by the real owner side over an in-memory
 * link, and read through the real `RoutedClient`. A test decides when the link drops, when that computer goes offline
 * or restarts, and what it lets this one read.
 */
import type { LiveSubject } from '../../../../src/shared/bridge/live'
import { newId, NetError, type NodeId } from '../../../../src/shared/net'
import type { ComputerStatus } from '../../../../src/shared/netEngine/computerStatus'
import type { LiveSource, LiveViewLimits } from '../../../../src/mms/bridge/live/LiveView'
import { LiveViews } from '../../../../src/mms/bridge/live/LiveViews'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import { EngineClient } from '../../../../src/mms/netEngine/session/client'
import { EngineHost } from '../../../../src/mms/netEngine/session/host'
import { fakeLink, sayHello } from '../../../netEngine/fakeLink'

export function otherComputer(options: {
  source(subject: LiveSubject): { source: LiveSource; limits?: Partial<LiveViewLimits> }
  /** Throws unless this computer may read `subject` now. */
  may?(subject: LiveSubject): void
}) {
  const node = newId('node') as NodeId
  const reader = 'reader' as NodeId
  const make = () => new LiveViews({ source: options.source })
  let views = make()
  let client: EngineClient | undefined
  let status: ComputerStatus | undefined
  let revision = 0
  const waiting = new Set<() => void>()
  const lifetime = new AbortController()
  /** What was asked to be followed, refused or not. */
  const asked: LiveSubject[] = []
  const routed = new RoutedClient({
    session: () => {
      if (client?.state() !== 'open') throw new NetError('peer_offline')
      return client as never
    },
    status: () => status,
    changed: (_node, signal) =>
      new Promise<void>((resolve) => {
        const done = (): void => {
          waiting.delete(done)
          resolve()
        }
        waiting.add(done)
        signal.addEventListener('abort', done, { once: true })
      }),
    computer: (each) => ({ node: each, name: 'Mac mini' }),
    signal: lifetime.signal
  })
  const setStatus = (kind: ComputerStatus['kind'], more: Partial<ComputerStatus> = {}): void => {
    status = { kind, since: Date.now(), links: { out: kind === 'online' ? 'ready' : 'down', in: false }, facts: { calls: true, accepted: kind !== 'denied' }, revision: ++revision, ...more } as ComputerStatus
    for (const done of [...waiting]) done()
    routed.statusChanged(node)
  }
  const unlink = (): void => client?.connection.close('link_lost')
  setStatus('offline')
  return {
    node,
    routed,
    asked,
    setStatus,
    /** The computer is reached (again): a new connection, and its status says online. */
    async connect(): Promise<void> {
      const link = fakeLink({ ownerOnCaller: node, callerOnOwner: reader, grant: 'grant', endpoint: 'e' })
      new EngineHost(link.inbound, {
        gate: () => undefined,
        allowed: () => ({ level: 'full', isMe: true }),
        check: () => undefined,
        caller: () => ({ node: reader, grant: 'grant' }) as never,
        revoked: () => new AbortController().signal,
        name: () => 'Mac mini',
        view: (_caller: never, channel: never, subject: LiveSubject, after: never, current: () => void) => {
          asked.push(subject)
          return views.open(subject, reader, channel, after, () => {
            current()
            options.may?.(subject)
          })
        }
      } as never)
      await sayHello(link.outbound)
      client = new EngineClient(link.outbound, {} as never)
      setStatus('online')
    },
    /** The connection is lost; the computer is not known to be offline yet. */
    drop(): void {
      unlink()
      setStatus('connecting')
    },
    /** The computer is offline. */
    away(): void {
      unlink()
      setStatus('offline')
    },
    /** Mousse restarts there: every connection ends, and what the views held is gone. */
    restart(): void {
      views.close()
      views = make()
      unlink()
      setStatus('connecting')
    },
    /** Something that decides what this computer may read there changed. */
    recheck: () => views.recheck(true),
    /** What this computer reads there now. */
    reading: () => views.readBy(reader),
    close(): void {
      lifetime.abort()
      views.close()
      unlink()
    }
  }
}
