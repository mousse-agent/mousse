/**
 * A computer of the Mousse ID that was signed out or removed elsewhere, as a lost one is: once the account's own list
 * says so, it is Off here and what it has going ends. Signed in again, it has the mode it had, with nobody asked, and what
 * ended stays ended.
 *
 * Inputs: the list without it (after a stop too); no list to go by (the server can't be reached, the list expired, a new
 * account key, one entry unreadable, a list that changed while it was read); this computer signing out itself.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { endsOf } from '../../src/mms/access/revokeDevice'
import type { NodeId } from '../../src/shared/net'
import { give, modeHere } from '../access/modes'
import { NOTHING, WORK, withWork } from '../access/theirWork'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, peersOf } from './linkStateKit'

const OFF = { level: 'off' }

describe('a computer of the Mousse ID', () => {
  const fabric = fabricOf()
  fabric.network.features!.push('account-computers', 'account-access')
  afterAll(() => fabric.close(), 60_000)
  let grants = 14_000

  type Answer = Record<string, unknown> | (() => Record<string, unknown>)
  /** What the helper of `desk` says of the account from now on. */
  function says(desk: Computer, status: Answer, members: unknown[]) {
    desk.fake!.answer('account.status', typeof status === 'function' ? status : () => status)
    desk.fake!.answer('account.devices', () => ({ members }))
  }
  const entry = (of: Computer) => ({ kind: 'computer', endpoint: of.endpoint, identity: of.endpoint, platform: 'linux', device: 'abcd' })
  const ACTIVE = { state: 'active', account: 'me' }

  /** The account links `laptop` at `desk`. */
  async function signsIn(desk: Computer, laptop: Computer): Promise<NodeId> {
    const grant = (grants += 1)
    says(desk, ACTIVE, [entry(laptop)])
    fabric.network.accountGrants.add(String(grant))
    fabric.network.computerBindings.set(String(grant), 'a'.repeat(64))
    fabric.network.grant(desk.endpoint, laptop.endpoint, grant, 'work')
    fabric.network.forget(laptop.endpoint, desk.endpoint)
    desk.fake!.emit({ ev: 'account' })
    await eventually(() => expect(rowFor(desk, laptop)?.grant).toBe(String(grant)))
    return rowFor(desk, laptop)!.localId
  }
  /** `laptop` has Full on `desk`, and work going there. */
  async function working(name: string) {
    const [desk, laptop] = await Promise.all([computer(fabric, `${name}-desk`), computer(fabric, `${name}-laptop`)])
    const node = await signsIn(desk!, laptop!)
    give(desk!, node, 'full')
    return { desk: desk!, laptop: laptop!, node, work: await withWork(desk!.mms, node) }
  }
  /** The helper ends the account's grant, and the app reads the account again. */
  async function readsAgain(desk: Computer, laptop: Computer) {
    fabric.network.revoke(desk.endpoint, Number(rowFor(desk, laptop)!.grant))
    await desk.mms.netEngine.pairing().reconcileGrants(undefined, true)
  }

  it.each(['now', 'at the next start'])('that the account’s list no longer has is Off, and what it has going here ends: %s', async (when) => {
    const { desk, laptop, node, work } = await working(when === 'now' ? 'now' : 'start')
    says(desk, ACTIVE, [])
    if (when === 'now') await readsAgain(desk, laptop)
    else {
      fabric.network.revoke(desk.endpoint, Number(rowFor(desk, laptop)!.grant))
      const before = desk.fake
      const answers = setInterval(() => { if (desk.fake && desk.fake !== before) says(desk, ACTIVE, []) }, 5)
      await fabric.restartEngine(desk)
      says(desk, ACTIVE, [])
      clearInterval(answers)
      desk.fake!.emit({ ev: 'account' })
    }
    await eventually(() => expect(modeHere(desk, node)).toMatchObject(OFF))
    work.finish()
    await work.ended()
    expect(desk.mms.scheduled.listJobs().map((job) => [job.enabled, job.pausedReason])).toEqual([[false, 'The device it was made on no longer has Full here']])
    // Signed in again, it has Full again, and starts nothing by itself.
    await eventually(() => expect(rowFor(desk, laptop)?.state).toBe('ended'))
    if (when !== 'now') await fabric.restartEngine(desk)
    expect(modeHere(desk, node)).toMatchObject(OFF)
    const back = await signsIn(desk, laptop)
    expect(back).toBe(node)
    expect(modeHere(desk, back).level).toBe('full')
    expect(endsOf(desk.mms, [back])).toEqual(NOTHING)
    expect(desk.mms.scheduled.listJobs().map((job) => job.enabled)).toEqual([false])
  }, 90_000)

  let read = 0
  it.each<[string, Answer, (laptop: Computer) => unknown[]]>([
    ['the server can’t be reached', { state: 'error', why: 'unreachable' }, () => []],
    ['the list expired', { state: 'error', why: 'expired' }, () => []],
    ['the account has a new key, and wants a new sign-in here', { state: 'key_changed' }, () => []],
    ['one entry of the list can’t be read', ACTIVE, () => [{ kind: 'computer' }]],
    ['the list changed while it was read', () => ({ ...ACTIVE, sequence: (read += 1) }), () => []]
  ])('keeps Full, and works on, while %s', async (what, status, members) => {
    const { desk, laptop, node } = await working(what.replaceAll(/\W+/g, '-'))
    says(desk, status, members(laptop))
    await readsAgain(desk, laptop)
    expect(modeHere(desk, node).level).toBe('full')
    expect(endsOf(desk.mms, [node])).toEqual(WORK)
  }, 90_000)

  it('still has Full when this computer signed out itself, and in again', async () => {
    const { desk, laptop, node } = await working('self')
    says(desk, { state: 'signed_out' }, [])
    await readsAgain(desk, laptop)
    await eventually(() => expect(rowFor(desk, laptop)).toBeUndefined())
    expect(modeHere(desk, peersOf(desk).knownBefore(laptop.endpoint)!).level).toBe('full')
    expect(modeHere(desk, await signsIn(desk, laptop)).level).toBe('full')
  }, 90_000)

  it('let in by an Allow of the account is Off too once the list no longer has it', async () => {
    const { desk, laptop, node, work } = await working('allowed')
    peersOf(desk).update(node, { computerBinding: null } as never)
    says(desk, ACTIVE, [])
    await readsAgain(desk, laptop)
    expect(modeHere(desk, node)).toMatchObject(OFF)
    await work.finish()
    await work.ended()
    // Its pairing goes, and its mode is kept for its return.
    await eventually(() => expect(rowFor(desk, laptop)).toBeUndefined())
    await fabric.restartEngine(desk)
    const back = await signsIn(desk, laptop)
    expect(back).not.toBe(node)
    expect(modeHere(desk, back).level).toBe('full')
    expect(endsOf(desk.mms, [node, back])).toEqual(NOTHING)
  }, 90_000)
})
