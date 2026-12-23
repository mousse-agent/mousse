/**
 * The end of a pairing reaches the other computer, and holds up nothing after it: two computers pair again by address
 * and code right after each removal, and a computer that was only ever reached over SSH hears that it was removed, also
 * when the one that removed it restarts at once. An end that is said late never takes a pairing made since.
 *
 * `MOUSSE_NET_HELPER=<mousse-helper>` runs it over the real helper (the SSH half then needs `MOUSSE_CHECK_TEST_SSHD`
 * and `MOUSSE_CHECK_SSH_ROUTES` too); without it the fake one answers.
 */
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { NodeId } from '../../../src/shared/net'
import type { NetEngineDirectInvite } from '../../../src/shared/netEngine/local'
import { linkState } from '../../../src/shared/netEngine/deviceState'
import { approveAll, eventually as waitFor, REAL_HELPER, type Computer, type Fabric } from './harness'
import { computer, fabricOf, sleep } from '../linkStateKit'

/** Long enough for a login that waits for its turn: a helper makes at most five in 30 s to one SSH server. */
const eventually = (check: () => void) => waitFor(check, 45_000)
const listed = (on: Computer) => on.mms.netEngine.status().devices.map((row) => `${linkState(row).kind} ${row.direction ?? 'both'}`)
const ended = (on: Computer) => (on.mms.netEngine.status().ended ?? []).map((row) => row.why)
const only = (on: Computer) => on.mms.netEngine.status().devices[0]!.node as NodeId
const remove = (on: Computer) => on.dispatch('netEngine.remove', { node: only(on) }, true)

/** A computer whose helper stops at `point` (a debug helper's test hook; the fake one has none) until `held` is deleted. */
async function heldComputer(fabric: Fabric, name: string, point: string): Promise<{ on: Computer; held: string; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'end-reaches-'))
  const held = join(dir, 'held')
  const before = process.env.MOUSSE_HELPER_TEST_HOLD
  process.env.MOUSSE_HELPER_TEST_HOLD = `${point}=${held}`
  const stop = (): void => rmSync(dir, { recursive: true, force: true })
  try {
    return { on: await computer(fabric, name), held, stop }
  } catch (error) {
    stop()
    throw error
  } finally {
    if (before === undefined) delete process.env.MOUSSE_HELPER_TEST_HOLD
    else process.env.MOUSSE_HELPER_TEST_HOLD = before
  }
}

/**
 * A computer that is `ms` behind with each pairing it lets in, as a slow or busy one is: its helper's own device list
 * (`records-follow`) and its app's read of the grants, which brings that list up to date too. What it kept of the last
 * pairing then meets the new one every time, not once in a while.
 */
async function slowComputer(fabric: Fabric, name: string, ms: number): Promise<{ on: Computer; stop: () => void }> {
  const { on, held, stop } = await heldComputer(fabric, name, 'records-follow')
  const timer = setInterval(() => {
    if (existsSync(held) && Date.now() - statSync(held).mtimeMs >= ms) rmSync(held, { force: true })
  }, 20)
  const helper = on.mms.netEngine.currentHelper()!
  const request = helper.request.bind(helper) as (...args: unknown[]) => Promise<unknown>
  helper.request = (async (op: string, ...rest: unknown[]) => {
    if (op === 'grants.list') await sleep(ms)
    return request(op, ...rest)
  }) as typeof helper.request
  return {
    on,
    stop: () => {
      clearInterval(timer)
      stop()
    }
  }
}

describe('the end of a pairing reaches the other computer', () => {
  const fabric = fabricOf()
  fabric.network.features.push('pair-with-ip')
  afterAll(() => fabric.close(), 240_000)

  /** Nothing but SSH leads to `on`. */
  const onlySsh = async (on: Computer): Promise<void> => {
    await on.mms.netEngine.setReach({ lan: false, tailnet: false, public: [], tunnels: [] })
    await eventually(() => expect(on.mms.netEngine.currentHelper()?.ready()).toBe(true))
  }

  /** `from` adds `to` over SSH, as its window does. */
  const addOverSsh = async (from: Computer, to: Computer, host: string): Promise<void> => {
    if (!fabric.network.sshServers.has(host)) await fabric.sshServer(host, to)
    const { routeId } = await from.dispatch('netEngine.ssh.resolve', { target: `me@${host}` }, true)
    const { sha256 } = await from.dispatch('netEngine.ssh.probe', { routeId, host }, true)
    await from.dispatch('netEngine.ssh.trust', { routeId, sha256, host }, true)
    await from.dispatch('netEngine.ssh.profiles', { routeId, host, user: 'me' }, true)
    const selector = to.mms.sshRemote()!.selectorOf(to.mms.netEngine.profileDir)
    await from.dispatch('netEngine.ssh.connect', { routeId, target: `me@${host}`, host, user: 'me', selector }, true)
  }

  it('pairs by address and code right after every removal, five times over', async () => {
    const slow = await slowComputer(fabric, 'again-a', 300)
    const [a, b] = [slow.on, await computer(fabric, 'again-b')]
    const stop = approveAll(a)
    const both = { a: ['connected in'], b: ['connected out'], ended: [] }
    const now = () => ({ a: listed(a), b: listed(b), ended: ended(b) })
    /** `b` types the address and code `a` shows; both list each other connected, and go on doing so. */
    const pair = async (round: string): Promise<void> => {
      const shown = (await a.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)) as NetEngineDirectInvite & { code: string }
      await b.dispatch('netEngine.join.direct', { address: shown.address, code: shown.code }, true)
      await eventually(() => expect({ round, ...now() }).toEqual({ round, ...both }))
      for (let looked = 0; looked < 20; looked += 1) {
        await sleep(100)
        expect({ round: `${round}, a moment later`, ...now() }).toEqual({ round: `${round}, a moment later`, ...both })
      }
    }
    try {
      await pair('first')
      for (let round = 1; round <= 5; round += 1) {
        await remove(a)
        await eventually(() => expect({ round, ...now() }).toEqual({ round, a: [], b: [], ended: ['removed_there'] }))
        await pair(`after removal ${round}`)
      }
    } finally {
      stop()
      slow.stop()
    }
  }, 240_000)

  it.each(['stays up', 'restarts right after'])('tells a computer reached over SSH alone (the one that removed it %s)', async (then) => {
    const name = then === 'stays up' ? 'up' : 'restart'
    const [a, b] = await Promise.all([computer(fabric, `ssh-${name}-a`), computer(fabric, `ssh-${name}-b`)])
    await onlySsh(a!)
    await addOverSsh(b!, a!, `end-${name}.test`)
    await eventually(() => expect([listed(a!), listed(b!)]).toEqual([['connected in'], ['connected out']]))
    if (REAL_HELPER) {
      const { peers } = (await b!.mms.netEngine.currentHelper()!.request('peers.list')) as { peers: Array<{ routes: Array<{ way: string; status: string }> }> }
      expect(peers[0]!.routes.filter(({ status }) => status === 'active').map(({ way }) => way)).toEqual(['ssh'])
    }
    await remove(b!)
    if (name === 'restart') await fabric.restartEngine(b!)
    expect(listed(b!)).toEqual([])
    await eventually(() => expect({ listed: listed(a!), ended: ended(a!) }).toEqual({ listed: [], ended: ['removed_there'] }))
  }, 240_000)

  for (const back of [false, true])
    it.each(['added it', 'was added'])(`removes a computer paired by code ${back ? 'both ways' : 'one way'} and added over SSH since, when the one that %s removes`, async (who) => {
      const name = `${back ? 'both' : 'one'}-${who === 'added it' ? 'adder' : 'added'}`
      const [a, b] = await Promise.all([computer(fabric, `code-${name}-a`), computer(fabric, `code-${name}-b`)])
      // `a` uses `b`, and `back`: the other way too. Then `b` adds `a` over SSH.
      await fabric.pair(b!, a!, { back })
      await addOverSsh(b!, a!, `code-${name}.test`)
      await eventually(() => expect([listed(a!), listed(b!)]).toEqual([['connected both'], ['connected both']]))
      const [from, other] = who === 'added it' ? [b!, a!] : [a!, b!]
      await remove(from)
      await eventually(() =>
        expect({ from: listed(from), other: listed(other), ended: ended(other) }).toEqual({ from: [], other: [], ended: ['removed_there'] })
      )
    }, 240_000)

  it.each(['over SSH', 'by code'])('keeps a pairing made over SSH right after a removal the other computer had yet to hear of (paired %s before)', async (before) => {
    const name = before === 'by code' ? 'late-code' : 'late-ssh'
    const { on: a, held, stop } = await heldComputer(fabric, `${name}-a`, 'end-word')
    const b = await computer(fabric, `${name}-b`)
    const host = `${name}.test`
    try {
      if (before === 'by code') await fabric.pair(a, b, { back: false })
      else {
        await onlySsh(a)
        await addOverSsh(b, a, host)
      }
      const both = [['connected in'], ['connected out']]
      await eventually(() => expect([listed(a), listed(b)]).toEqual(both))
      await remove(b)
      if (REAL_HELPER) await eventually(() => expect(existsSync(held)).toBe(true))
      // `a` reads that it was removed once it let `b` in again, before `b` has it back.
      fabric.network.sshLose = (request) => {
        if (request.op === 'prepare') rmSync(held, { force: true })
        return false
      }
      await addOverSsh(b, a, host)
      await eventually(() => expect([listed(a), listed(b)]).toEqual(both))
      for (let looked = 0; looked < 50; looked += 1) {
        await sleep(100)
        expect({ looked, now: [listed(a), listed(b)], ended: ended(a) }).toEqual({ looked, now: both, ended: [] })
      }
      // The new one ends as any other does.
      await remove(a)
      await eventually(() => expect([listed(a), listed(b), ended(b)]).toEqual([[], [], ['removed_there']]))
    } finally {
      fabric.network.sshLose = undefined
      stop()
    }
  }, 240_000)

  it('pairs by address again with a computer that was blocked before', async () => {
    const [a, b] = await Promise.all([computer(fabric, 'block-a'), computer(fabric, 'block-b')])
    const stop = approveAll(a!)
    const pair = async () => {
      const shown = (await a!.dispatch('netEngine.invite', { kind: 'direct', way: 'lan' }, true)) as NetEngineDirectInvite & { code: string }
      await b!.dispatch('netEngine.join.direct', { address: shown.address, code: shown.code }, true)
      await eventually(() => expect([listed(a!), listed(b!)]).toEqual([['connected in'], ['connected out']]))
    }
    try {
      await pair()
      await remove(b!)
      await eventually(() => expect([listed(a!), listed(b!)]).toEqual([[], []]))
      await b!.mms.netEngine.currentHelper()!.request('peer.unpair', { identity: a!.endpoint, block: true })
      // The helper counts in whole seconds: a join in the second of the block may have begun before it, and is refused.
      await sleep(1_500)
      await pair()
    } finally {
      stop()
    }
  }, 240_000)
})
