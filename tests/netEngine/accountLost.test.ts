/**
 * A computer of the Mousse ID that was signed out or removed elsewhere, as a lost one is: once the account's own list
 * says so, it is nobody's here and what it has going ends. Signed in again, it is whose it was, with nobody asked, and
 * what ended stays ended.
 *
 * Inputs: the list without it (after a stop too); no list to go by (the server can't be reached, the list expired, a new
 * account key, one entry unreadable, a list that changed while it was read); this computer signing out itself.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { endsOf } from '../../src/mms/access/revokePerson'
import { ME } from '../../src/shared/accessByPerson'
import type { NodeId } from '../../src/shared/net'
import { own, personHere } from '../access/people'
import { NOTHING, WORK, withWork } from '../access/theirWork'
import { eventually, rowFor, type Computer } from './checks/harness'
import { computer, fabricOf, peersOf } from './linkStateKit'

const NOBODY = { name: '', level: 'off' }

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
  /** `laptop` is the owner's own on `desk`, and has work going there. */
  async function working(name: string) {
    const [desk, laptop] = await Promise.all([computer(fabric, `${name}-desk`), computer(fabric, `${name}-laptop`)])
    const node = await signsIn(desk!, laptop!)
    own(desk!, node)
    return { desk: desk!, laptop: laptop!, node, work: await withWork(desk!.mms, node) }
  }
  /** The helper ends the account's grant, and the app reads the account again. */
  async function readsAgain(desk: Computer, laptop: Computer) {
    fabric.network.revoke(desk.endpoint, Number(rowFor(desk, laptop)!.grant))
    await desk.mms.netEngine.pairing().reconcileGrants(undefined, true)
  }

  it.each(['now', 'at the next start'])('that the account’s list no longer has is nobody’s, and what it has going here ends: %s', async (when) => {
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
    await eventually(() => expect(personHere(desk, node)).toMatchObject(NOBODY))
    work.finish()
    await work.ended()
    expect(desk.mms.scheduled.listJobs().map((job) => [job.enabled, job.pausedReason])).toEqual([[false, 'The device it was made on no longer has Full here']])
    // Signed in again, it is its owner's again, and starts nothing by itself.
    await eventually(() => expect(rowFor(desk, laptop)?.state).toBe('ended'))
    if (when !== 'now') await fabric.restartEngine(desk)
    expect(personHere(desk, node)).toMatchObject(NOBODY)
    const back = await signsIn(desk, laptop)
    expect(back).toBe(node)
    expect(personHere(desk, back).id).toBe(ME)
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
  ])('stays its owner’s, and works on, while %s', async (what, status, members) => {
    const { desk, laptop, node } = await working(what.replaceAll(/\W+/g, '-'))
    says(desk, status, members(laptop))
    await readsAgain(desk, laptop)
    expect(personHere(desk, node).id).toBe(ME)
    expect(endsOf(desk.mms, [node])).toEqual(WORK)
  }, 90_000)

  it('is still its owner’s when this computer signed out itself, and in again', async () => {
    const { desk, laptop, node } = await working('self')
    says(desk, { state: 'signed_out' }, [])
    await readsAgain(desk, laptop)
    await eventually(() => expect(rowFor(desk, laptop)).toBeUndefined())
    expect(personHere(desk, peersOf(desk).placedBefore(laptop.endpoint)!).id).toBe(ME)
    expect(personHere(desk, await signsIn(desk, laptop)).id).toBe(ME)
  }, 90_000)

  it('let in by an Allow of the account is nobody’s too once the list no longer has it', async () => {
    const { desk, laptop, node, work } = await working('allowed')
    peersOf(desk).update(node, { computerBinding: null } as never)
    says(desk, ACTIVE, [])
    await readsAgain(desk, laptop)
    expect(personHere(desk, node)).toMatchObject(NOBODY)
    await work.finish()
    await work.ended()
    // Its pairing goes, and whose it was is kept for its return.
    await eventually(() => expect(rowFor(desk, laptop)).toBeUndefined())
    await fabric.restartEngine(desk)
    const back = await signsIn(desk, laptop)
    expect(back).not.toBe(node)
    expect(personHere(desk, back).id).toBe(ME)
    expect(endsOf(desk.mms, [node, back])).toEqual(NOTHING)
  }, 90_000)
})
