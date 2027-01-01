/** What `linkJourneys.test.ts` and `waysOffJourneys.test.ts` share: pairs of computers, and how both sides are read. */
import { expect } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import { linkState } from '../../../src/shared/netEngine/deviceState'
import { computer, fabricOf, sleep } from '../linkStateKit'
import { eventually as waitFor, REAL_HELPER, type Computer } from './harness'

export const eventually = (check: () => void | Promise<void>) => waitFor(check, 20_000)
const endpoints = (list: unknown): string[] =>
  (Array.isArray(list) ? list : []).map((item: { identity: string }) => item.identity)

/** Everything `on` keeps of `other`: what its window lists, and what its helper lets in and knows to dial. */
export async function sees(on: Computer, other: Computer) {
  const { devices, ended } = on.mms.netEngine.status()
  const helper = on.mms.netEngine.currentHelper()!
  const [grants, peers] = await Promise.all([helper.request('grants.list'), helper.request('peers.list')])
  return {
    listed: devices.map((row) => `${linkState(row).kind} ${row.direction ?? 'both'}`),
    ended: (ended ?? []).map((row) => [row.name, row.why]),
    letsIn: endpoints(grants.grants).filter((identity) => identity === other.endpoint).length,
    dials: endpoints(peers.peers).filter((identity) => identity === other.endpoint).length
  }
}
export const NOTHING = { listed: [], ended: [], letsIn: 0, dials: 0 }
const BOTH_WAYS = { listed: ['connected both'], ended: [], letsIn: 1, dials: 1 }

export function journeys() {
  const fabric = fabricOf()
  fabric.network.features!.push('grant-ways')
  fabric.network.strict = true

  async function paired(name: string) {
    const [a, b] = await Promise.all([computer(fabric, `${name}-a`), computer(fabric, `${name}-b`)])
    // `b` joins `a`'s invitation, and lets it in too.
    const { callerOnOwner: bOnA, ownerOnCaller: aOnB } = await fabric.pair(a!, b!)
    return { a: a!, b: b!, bOnA, aOnB }
  }
  /** A call from `from` to `node` is served. */
  async function works(from: Computer, node: NodeId): Promise<void> {
    await fabric.connect(from, node)
    expect(await from.dispatch('projects.open', { node, path: fabric.folder() })).toBeTruthy()
  }
  /** Both use each other, on one row on each side, and calls go through both ways. */
  async function bothWork(a: Computer, b: Computer): Promise<void> {
    await eventually(async () => {
      expect(await sees(a, b)).toEqual(BOTH_WAYS)
      expect(await sees(b, a)).toEqual(BOTH_WAYS)
    })
    for (const from of [a, b]) {
      const node = from.mms.netEngine.status().devices[0]!.node as NodeId
      // Two computers just paired dial each other at the same time, and the helpers keep one of the connections: a call
      // on the other one is lost with it. Only that loss is asked again.
      let lost = 0
      await works(from, node).catch(async function again(error: { code?: string }): Promise<void> {
        if (error.code !== 'computer_offline' || (lost += 1) > 3) throw error
        await sleep(500)
        return works(from, node).catch(again)
      })
    }
  }
  const remove = (on: Computer, node: NodeId) => on.dispatch('netEngine.remove', { node }, true)
  /** `b` uses `a`, on one row on each side, and its calls go through. */
  async function oneWorks(a: Computer, b: Computer): Promise<void> {
    // The helper connects again by itself; the fake one only when asked.
    if (!REAL_HELPER) await fabric.connect(b, b.mms.netEngine.status().devices[0]!.node as NodeId)
    await eventually(async () => {
      expect(await sees(b, a)).toEqual({ listed: ['connected out'], ended: [], letsIn: 0, dials: 1 })
      expect(await sees(a, b)).toEqual({ listed: ['connected in'], ended: [], letsIn: 1, dials: 0 })
    })
    const node = b.mms.netEngine.status().devices[0]!.node as NodeId
    await works(b, node)
  }

  return { fabric, paired, works, bothWork, oneWorks, remove }
}
