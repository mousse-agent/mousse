/**
 * The helper keeps a device's routes, ways and link; the app shows them and keeps no copy. With two services that each
 * run a helper of their own:
 * - what the helper changed by itself is on the page, and the app's database never holds a route or a way;
 * - lowering what a device may do keeps its connection, and ends a terminal the new level doesn't allow;
 * - after a save the helper could not finish, the page shows what the helper has, before anyone hears of the failure;
 * - whatever a helper refuses is said in a sentence.
 *
 * `MOUSSE_NET_HELPER=<mousse-helper>` runs it over the real helper (a debug build: its saves can be made to fail);
 * without it the fake one answers.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { NetDatabase } from '../../../src/mms/net/store/database'
import { accessPreset } from '../../../src/shared/net/accessPresets'
import { PROJECT_SHELL_AGENT_ID } from '../../../src/shared/types'
import type { NodeId } from '../../../src/shared/net'
import { computer, device, fabricOf } from '../linkStateKit'
import { eventually, inviteWay, REAL_HELPER, type Computer } from './harness'

// Every helper started here fails its saves while this file is there: `late` once the new content is in place.
const marks = mkdtempSync(join(tmpdir(), 'saves-fail-'))
const failing = join(marks, 'now')
process.env.MOUSSE_HELPER_TEST_PEERS_SAVE_FAILS = failing

const TAILNET = 'tcp://100.101.7.9:47100'

describe('the helper owns a device’s routes, ways and link', () => {
  const fabric = fabricOf()
  afterAll(async () => {
    await fabric.close()
    rmSync(marks, { recursive: true, force: true })
  }, 120_000)

  async function paired(name: string): Promise<{ a: Computer; b: Computer; bOnA: NodeId; aOnB: NodeId }> {
    const [a, b] = await Promise.all([computer(fabric, `${name}-a`), computer(fabric, `${name}-b`)])
    const { callerOnOwner: bOnA, ownerOnCaller: aOnB } = await fabric.pair(a!, b!)
    await eventually(() => expect(device(a!, bOnA)?.state).toBe('connected'))
    return { a: a!, b: b!, bOnA, aOnB }
  }

  /** What `on`'s helper has of `other`. */
  async function record(on: Computer, other: Computer) {
    const { peers } = (await on.engine.request('peers.list')) as {
      peers: Array<{ identity: string; ways: string[]; peer_gen: number; route_gen: number; routes: Array<{ destination: string; status: string }> }>
    }
    return peers.find((peer) => peer.identity === other.endpoint)!
  }

  /** Every text in `on`'s networking database. */
  function saved(on: Computer): string {
    const { database } = (on.mms.netEngine as unknown as { started: { rt: { db: NetDatabase } } }).started.rt.db
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
    return tables
      .map(({ name }) => {
        const columns = database.prepare(`PRAGMA table_info("${String(name)}")`).all().map((column) => String(column.name))
        return JSON.stringify([name, columns, database.prepare(`SELECT * FROM "${String(name)}"`).all()], (_key, value) => (typeof value === 'bigint' ? String(value) : value))
      })
      .join('\n')
  }

  it('shows what the helper changed by itself, and saves no route or way of its own', async () => {
    const { a, b, bOnA } = await paired('own')
    const before = await record(a, b)
    // Straight to the helper, with nothing of it told to the app.
    await a.engine.request('peer.route.add', {
      identity: b.endpoint,
      target: TAILNET,
      op_id: '0123456789abcdef0123456789abcdef',
      peer_gen: before.peer_gen,
      route_gen: before.route_gen,
      allow_offline: true
    })
    await eventually(() => expect(device(a, bOnA)?.routes?.map((route) => route.key)).toContain(TAILNET))
    await a.engine.request('peer.set_ways', { identity: b.endpoint, ways: before.ways.filter((way) => way !== 'tailnet') })
    await eventually(() => expect(device(a, bOnA)?.waysOff).toEqual(['tailnet']))
    // Changes made in the app are saved by the helper alone as well.
    await a.dispatch('netEngine.way.set', { node: bOnA, way: 'tunnel', on: false }, true)
    expect(device(a, bOnA)?.waysOff).toEqual(expect.arrayContaining(['tailnet', 'tunnel']))
    expect(saved(a)).not.toContain('100.101.7.9')
    expect(saved(a)).not.toMatch(/"(addresses|ways_off|reach|offered|typed|not_accepted|account_grant)"/)
    await a.dispatch('netEngine.route.remove', { node: bOnA, destination: TAILNET }, true)
    expect(device(a, bOnA)?.routes?.map((route) => route.key)).not.toContain(TAILNET)
  }, 90_000)

  it('keeps the connection when a device may do less here, and ends the terminal it may no longer have', async () => {
    const { a, b, bOnA, aOnB } = await paired('level')
    const shells = fabric.shells(a)
    await a.dispatch('bridge.policy', { node: bOnA, ...accessPreset('full').fields }, true)
    await fabric.connect(b, aOnB)
    const opened = await b.dispatch('projects.open', { node: aOnB, path: fabric.folder() })
    const projectId = (opened.project ?? opened).id
    const created = await b.dispatch('threads.create', { node: aOnB, name: 'Level', projectId })
    const threadId = (created.thread ?? created).id
    const { ptyId } = await b.dispatch('pty.create', { threadId, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-level` })
    const attached = () => b.mms.bridge.router.terminals.state().some((term) => term.ptyId === ptyId && term.attached)
    await eventually(() => expect(attached()).toBe(true))
    expect(shells).toHaveLength(1)

    const connection = () => (b.mms.netEngine.client(aOnB) as unknown as { connection: { id: string; isOpen(): boolean } }).connection
    // Two computers that just paired may each have dialled the other: the one kept is settled first.
    let kept = connection()
    await eventually(async () => {
      kept = connection()
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(connection() === kept).toBe(true)
    }, 30_000)
    await a.dispatch('bridge.policy', { node: bOnA, ...accessPreset('view').fields }, true)
    await eventually(() => expect(attached()).toBe(false))
    // Long enough for a helper that cuts the connection to have done so.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(connection() === kept && kept.isOpen()).toBe(true)
    await expect(b.dispatch('pty.create', { threadId, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-again` })).rejects.toThrow()
    // It still reads, over that same connection.
    expect(await b.dispatch('thread.snapshot', { threadId })).toBeTruthy()
  }, 90_000)

  it.runIf(REAL_HELPER).each([
    // The helper saved nothing, or has the change and could not make it last.
    ['before', []],
    ['late', ['tailnet']]
  ])('shows what the helper has once a save failed (%s)', async (when, off) => {
    const { a, b, bOnA } = await paired(`save-${when}`)
    writeFileSync(failing, when)
    let shown: unknown
    const failure = await a
      .dispatch('netEngine.way.set', { node: bOnA, way: 'tailnet', on: false }, true)
      .then(() => undefined, (error: Error) => {
        // Read as the failure is heard: no moment shows anything else.
        shown = device(a, bOnA)?.waysOff ?? []
        return error
      })
      .finally(() => rmSync(failing, { force: true }))
    const { ways } = await record(a, b)
    expect(failure?.message).toBe("Networking couldn't save that. Try again.")
    expect(shown).toEqual(off)
    expect(ways.includes('tailnet')).toBe(!off.length)
  }, 60_000)

  it('says every refusal in a sentence, never by its code', async () => {
    const { a, bOnA } = await paired('words')
    const own = await a.dispatch('netEngine.invite', { way: inviteWay() }, true)
    const on = (method: string, params: Record<string, unknown>) => a.dispatch(method, params, true)
    await on('netEngine.way.set', { node: bOnA, way: 'tailnet', on: false })
    const refused: Array<[string, Promise<unknown>]> = [
      ['its own invitation', on('netEngine.join', { ticket: own.uri })],
      ['a damaged link', on('netEngine.join', { ticket: own.uri.slice(0, -9) })],
      ['no address', on('netEngine.address.add', { node: bOnA, address: 'nowhere' })],
      ['an address never dialled', on('netEngine.address.add', { node: bOnA, address: 'tcp://0.0.0.0:47100' })],
      ['a way that is off', on('netEngine.address.add', { node: bOnA, address: TAILNET })],
      ['nothing answers there', on('netEngine.address.add', { node: bOnA, address: 'tcp://127.0.0.1:9' })],
      ['Direct QUIC without a relay', on('netEngine.address.add', { node: bOnA, address: 'quic' })],
      ['a route it doesn’t have', on('netEngine.route.choose', { node: bOnA, key: 'tcp://192.168.99.9:47100' })]
    ]
    const said = await Promise.all(refused.map(async ([what, run]) => [what, await run.then(() => 'nothing refused', (error: Error) => error.message)]))
    for (const [what, text] of said) {
      expect(text, what).not.toBe('nothing refused')
      expect(text, what).toMatch(/^[^\s_]+( [^\s_]+)+[.?]$/)
    }
  }, 90_000)
})
