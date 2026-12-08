/**
 * One online status per computer (`docs/plans/online-status.md`): the transition as a table of state × event, and two
 * paired computers where one connecting in again is called back at once and the change is pushed.
 */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { bridgeProtocolEvent } from '../../src/main/mms/protocolEventBridge'
import { PresentationState } from '../../src/main/mms/PresentationState'
import type { NodeId } from '../../src/shared/net'
import {
  ComputerStatusBook,
  nextComputerStatus,
  unknownComputerStatus,
  type ComputerStatus,
  type ComputerStatusEvent
} from '../../src/mms/netEngine/computerStatus'
import { eventually, Fabric } from './checks/harness'

const T0 = 1_000
const T1 = 2_000

/** The starting states: each kind, made by the events that lead to it. */
function state(...events: ComputerStatusEvent[]): ComputerStatus {
  let status = unknownComputerStatus(T0)
  for (const event of events) status = nextComputerStatus(status, event, T0)
  return status
}
const STATES: Record<string, ComputerStatus> = {
  offline: state(),
  'connecting (own hello)': state({ type: 'out', link: 'opening' }),
  'connecting (its link in)': state({ type: 'in', up: true }),
  online: state({ type: 'out', link: 'ready' }, { type: 'in', up: true }),
  'update (cut off)': state({ type: 'out', link: 'ready' }, { type: 'version', cutOff: 'there' }),
  denied: state({ type: 'accepted', accepted: false }),
  // Paired one way the other way round (rule 6): never offline, whatever its links say.
  'not used (its link in)': state({ type: 'calls', calls: false }, { type: 'in', up: true }),
  'not used (not accepted)': state({ type: 'calls', calls: false }, { type: 'accepted', accepted: false }),
  'update (not used)': state({ type: 'calls', calls: false }, { type: 'version', cutOff: 'there' })
}

const EVENTS: Record<string, ComputerStatusEvent> = {
  'out ready': { type: 'out', link: 'ready' },
  'out opening': { type: 'out', link: 'opening' },
  'out down': { type: 'out', link: 'down' },
  'in up': { type: 'in', up: true },
  'in down': { type: 'in', up: false },
  'cut off there': { type: 'version', cutOff: 'there' },
  'cut off here': { type: 'version', cutOff: 'here' },
  'version agreed': { type: 'version' },
  'not accepted': { type: 'accepted', accepted: false },
  accepted: { type: 'accepted', accepted: true },
  'let in only': { type: 'calls', calls: false },
  'called again': { type: 'calls', calls: true }
}

// Each row: the kind after each event, in the order of EVENTS. `=` is "no change" (the same status back).
const TABLE: Record<string, string[]> = {
  //                            ready     opening       down          in up         in down       there           here            agreed        not acc.  accepted      in only       called
  offline: ['online', 'connecting', '=', 'connecting', '=', 'update', 'update', '=', 'denied', '=', 'not_used', '='],
  'connecting (own hello)': ['online', '=', 'offline', 'connecting', '=', 'update', 'update', '=', 'denied', '=', 'not_used', '='],
  'connecting (its link in)': ['online', 'connecting', '=', '=', 'offline', 'update', 'update', '=', 'denied', '=', 'not_used', '='],
  online: ['=', 'connecting', 'connecting', '=', 'online', 'update', 'update', '=', 'online', '=', 'not_used', '='],
  'update (cut off)': ['=', 'update', 'update', 'update', '=', '=', 'update', 'online', 'update', '=', 'update', '='],
  denied: ['online', 'denied', '=', 'denied', '=', 'update', 'update', '=', '=', 'offline', 'not_used', '='],
  'not used (its link in)': ['not_used', 'not_used', '=', '=', 'not_used', 'update', 'update', '=', 'not_used', '=', '=', 'connecting'],
  'not used (not accepted)': ['not_used', 'not_used', '=', 'not_used', '=', 'update', 'update', '=', '=', 'not_used', '=', 'denied'],
  'update (not used)': ['update', 'update', '=', 'update', '=', '=', 'update', 'not_used', 'update', '=', '=', 'update']
}

describe('a computer status moves only by its transition', () => {
  const eventNames = Object.keys(EVENTS)
  const rows = Object.entries(TABLE).flatMap(([from, kinds]) =>
    kinds.map((kind, i) => ({ from, event: eventNames[i]!, kind }))
  )

  it('covers every state and event', () => {
    expect(Object.keys(TABLE)).toEqual(Object.keys(STATES))
    for (const kinds of Object.values(TABLE)) expect(kinds).toHaveLength(eventNames.length)
  })

  it.each(rows)('$from + $event → $kind', ({ from, event, kind }) => {
    const before = STATES[from]!
    const after = nextComputerStatus(before, EVENTS[event]!, T1)
    if (kind === '=') {
      expect(after).toBe(before)
      return
    }
    expect(after).not.toBe(before)
    expect(after.kind).toBe(kind)
    // The time of the kind moves only when the kind (and the side needing an update) does.
    const shown = (status: ComputerStatus) => (status.kind === 'update' ? `${status.kind} ${status.side}` : status.kind)
    expect(after.since).toBe(shown(after) === shown(before) ? before.since : T1)
  })

  it('names the side that needs the update, and a change of side is a change', () => {
    const there = nextComputerStatus(STATES.online!, EVENTS['cut off there']!, T1)
    expect(there).toMatchObject({ kind: 'update', side: 'there' })
    const here = nextComputerStatus(there, EVENTS['cut off here']!, T1 + 1)
    expect(here).toMatchObject({ kind: 'update', side: 'here', since: T1 + 1 })
  })

  it('is last seen when a link goes or comes, and keeps the time from disk until then', () => {
    const fromDisk = unknownComputerStatus(T0, 500)
    expect(nextComputerStatus(fromDisk, EVENTS['not accepted']!, T1).lastSeenAt).toBe(500)
    expect(nextComputerStatus(STATES.online!, EVENTS['out down']!, T1).lastSeenAt).toBe(T1)
    expect(nextComputerStatus(fromDisk, EVENTS['in up']!, T1).lastSeenAt).toBe(T1)
  })

  it('tells each listener of a real change once, and of a pairing that went away', () => {
    const book = new ComputerStatusBook(() => T1)
    const heard: Array<string | undefined> = []
    const revisions: number[] = []
    book.onChange((_node, status) => {
      heard.push(status?.kind)
      if (status) revisions.push(status.revision)
    })
    const node = 'pc' as NodeId
    const observed = (out: 'down' | 'opening' | 'ready', inbound: boolean) => ({
      links: { out, in: inbound },
      facts: { calls: true, accepted: true }
    })
    book.observe(node, observed('down', false))
    book.observe(node, observed('down', true))
    book.observe(node, observed('down', true))
    book.observe(node, observed('ready', true))
    book.remove(node)
    expect(heard).toEqual(['offline', 'connecting', 'online', undefined])
    // Each told status is numbered above the last, and never below the time it was told at, so a window can keep the
    // newest whichever way it arrived.
    expect(revisions).toEqual([T1, T1 + 1, T1 + 2])
  })
})

// Both inputs: a connection that carries calls one way (this computer must dial back; the call back is what brings
// it online) and one that carries them both ways (its own connection is used, as it already was).
describe('a computer that connects in again is called back at once', () => {
  for (const bothWays of [false, true]) {
    describe(bothWays ? 'over its own connection (calls both ways)' : 'by a dial of this computer', () => {
      const fabric = new Fabric()
      fabric.network.bothWays = bothWays
      afterAll(() => fabric.close(), 60_000)

      it('goes from offline to online without waiting for the helper to try again, and says so as it goes', async () => {
        const laptop = await fabric.computer('laptop')
        const pc = await fabric.computer('pc')
        const { callerOnOwner: pcOnLaptop, ownerOnCaller: laptopOnPc } = await fabric.pair(laptop, pc)
        await fabric.connect(pc, laptopOnPc)
        await fabric.connect(laptop, pcOnLaptop)

        // The PC's router, lists, bots and terminals hear the laptop come and go from its status, once each way.
        const services = pc.mms as unknown as {
          bridge: { peerOnline(node: NodeId): void; peerOffline(node: NodeId): void }
          peers: { nextChange(node: NodeId, signal: AbortSignal): Promise<void>; online(node: NodeId): boolean }
        }
        const wentOnline = vi.spyOn(services.bridge, 'peerOnline')
        const wentOffline = vi.spyOn(services.bridge, 'peerOffline')

        // The laptop sleeps: every connection between them is lost. The fake helpers never redial on their own, as a
        // real one waits out its time between tries.
        fabric.network.cut(laptop.endpoint, pc.endpoint)
        await eventually(() => expect(pc.mms.netEngine.computerStatus(laptopOnPc)?.kind).toBe('offline'))
        expect(wentOffline.mock.calls.filter(([node]) => node === laptopOnPc)).toHaveLength(1)
        expect(services.peers.online(laptopOnPc)).toBe(false)
        const heardFrom = pc.events.length
        // A call waiting for the laptop listens for its next change instead of asking again on a timer.
        let changed = false
        const next = services.peers.nextChange(laptopOnPc, AbortSignal.timeout(30_000)).then(() => (changed = true))

        // The laptop wakes and connects to the PC.
        await laptop.mms.netEngine.dial(pcOnLaptop)

        await eventually(() => expect(pc.mms.netEngine.online(laptopOnPc)).toBe(true), 5_000)
        await next
        expect(changed).toBe(true)
        expect(services.peers.online(laptopOnPc)).toBe(true)
        expect(wentOnline.mock.calls.filter(([node]) => node === laptopOnPc)).toHaveLength(1)
        expect(wentOffline.mock.calls.filter(([node]) => node === laptopOnPc)).toHaveLength(1)
        // The PC's windows were told each step as it happened, through main, without reading the list again.
        const told: Array<{ node: string; status?: ComputerStatus }> = []
        for (const event of pc.events.slice(heardFrom))
          bridgeProtocolEvent(
            event,
            (channel, data) => {
              if (channel === 'netEngine:computerStatus') told.push(data as { node: string; status?: ComputerStatus })
            },
            new PresentationState()
          )
        const kinds = told.filter((change) => change.node === laptopOnPc).map((change) => change.status?.kind)
        expect(kinds[0]).toBe('connecting')
        expect(kinds.at(-1)).toBe('online')
        // The Devices list reads the same status.
        const row = (await pc.dispatch('bridge.nodes', {}, true)).nodes.find(
          (candidate: { node: string }) => candidate.node === laptopOnPc
        )
        expect(row?.state).toBe('open')
        // The row carries the status itself, the newest the PC told, for a window's first read.
        expect(row?.computerStatus).toEqual(pc.mms.netEngine.computerStatus(laptopOnPc))
        expect(row?.computerStatus.kind).toBe('online')
      }, 60_000)
    })
  }
})
