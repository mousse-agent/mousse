/**
 * What a device may do here is its access in the app alone. Changing it takes effect on the next call and leaves the
 * connection up; the helper's own `owner` role (this computer's device list, and removing other devices here) is
 * given to nobody, and taken from a grant an earlier version made with it.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { newId, type NodeId } from '../../src/shared/net'
import type { Level } from '../../src/shared/people'
import { give, personHere } from '../access/people'
import { Fabric, REAL_HELPER, connectedBothWays, eventually, inviteWay, rowFor, type Computer } from './checks/harness'

/** The role of the grant `caller` holds on `host`, as `host`'s helper lists it. */
async function roleOf(host: Computer, caller: Computer): Promise<unknown> {
  const { grants } = await host.engine.request('grants.list')
  return (grants as Array<Record<string, unknown>>).find((one) => one.identity === caller.endpoint)?.role
}

let made = 0

/** A new computer; on the fake network it answers on its own address. */
function computer(fabric: Fabric, name: string): Promise<Computer> {
  if (!REAL_HELPER) {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.64.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
  }
  return fabric.computer(name)
}

/** `caller` joins `host` both ways; `host`'s window says Allow and that it is Kim's, who has `level`. Answers `caller`'s row on `host`. */
async function pairAt(host: Computer, caller: Computer, level: 'read' | 'full'): Promise<NodeId> {
  const invite = await host.dispatch('netEngine.invite', { way: inviteWay() }, true)
  const answered = new Set<string>()
  const timer = setInterval(() => {
    for (const approval of host.mms.netEngine.status().approvals)
      if (!answered.has(approval.request)) {
        answered.add(approval.request)
        void host.dispatch('netEngine.approve', { request: approval.request, yes: true, whose: { name: 'Kim', level } }, true).catch(() => undefined)
      }
  }, 25)
  try {
    await caller.dispatch('netEngine.join', { ticket: invite.uri, whose: 'me' }, true)
  } finally {
    clearInterval(timer)
  }
  return connectedBothWays(host, caller)
}

describe('what a device may do here', () => {
  const fabric = new Fabric()
  afterAll(() => fabric.close(), 60_000)

  it('changes on the next call, and the connection stays up through every change', async () => {
    const host = await computer(fabric, 'level-host')
    const laptop = await computer(fabric, 'level-laptop')
    const node = await pairAt(host, laptop, 'full')
    const there = rowFor(laptop, host)!.localId
    await fabric.connect(laptop, there)
    expect(await roleOf(host, laptop)).toBe('work')

    const client = () => laptop.mms.netEngine.client(there)
    // Two computers that just paired may each have dialled the other: wait until the one connection kept is settled.
    let { connection } = client()
    await eventually(async () => {
      connection = client().connection
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(client().connection === connection).toBe(true)
    }, 30_000)
    const call = (method: string, params: Record<string, unknown> = {}) =>
      client().rpc(method, params, { id: newId('rpc'), deadlineMs: 10_000 }).then(
        () => 'answered',
        (error: { code?: string }) => error.code
      )
    const change = async (level: Level) => {
      give(host, node, level)
      // The laptop hears of it over that same connection, so its page shows the new access at once.
      await eventually(() =>
        expect(laptop.mms.netEngine.status().devices.find((device) => device.node === there)!.access.there).toMatchObject({ kind: 'level', level })
      )
      // Long enough for a helper that cuts the connection to have said so.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(client().connection === connection && connection.isOpen()).toBe(true)
    }
    // Its terminals and messages need Full; the thread is unknown here, so no more happens.
    const threadId = newId('rpc')
    const may = async () => ({
      terminal: (await call('routed.pty.list', { threadId })) !== 'forbidden',
      work: (await call('routed.orchestrator.send', { threadId, content: 'Hello' })) !== 'forbidden',
      read: await call('routed.threads.list')
    })
    expect(await may()).toEqual({ terminal: true, work: true, read: 'answered' })
    await change('off')
    expect(await call('routed.threads.list')).toBe('forbidden')
    await change('read')
    expect(await may()).toEqual({ terminal: false, work: false, read: 'answered' })
    await change('full')
    expect(await may()).toEqual({ terminal: true, work: true, read: 'answered' })
    expect(await roleOf(host, laptop)).toBe('work')
  }, 120_000)

  it('takes the owner role from a grant an earlier version made, at the next start, and it is still the same person\'s', async () => {
    const host = await computer(fabric, 'old-host')
    const laptop = await computer(fabric, 'old-laptop')
    const node = await pairAt(host, laptop, 'full')
    const { grants } = await host.engine.request('grants.list')
    const grant = (grants as Array<Record<string, unknown>>).find((one) => one.identity === laptop.endpoint)!
    await host.engine.request('grant.set_role', { grant: grant.grant, expected_revision: grant.revision, role: 'owner' })
    expect(await roleOf(host, laptop)).toBe('owner')
    await fabric.restartEngine(host)
    await eventually(async () => expect(await roleOf(host, laptop)).toBe('work'))
    expect(personHere(host, node)).toMatchObject({ name: 'Kim', level: 'full' })
  }, 120_000)

  it.runIf(REAL_HELPER)('gives no device the list of the other devices here, or a way to remove them', async () => {
    const host = await computer(fabric, 'list-host')
    const admin = await computer(fabric, 'list-admin'),
      phone = await computer(fabric, 'list-phone')
    await pairAt(host, admin, 'full')
    await pairAt(host, phone, 'read')
    await fabric.connect(admin, rowFor(admin, host)!.localId)
    const { hosts } = await admin.engine.request('removal.plan', { identity: phone.endpoint })
    expect((hosts as Array<Record<string, unknown>>).find((one) => one.host === host.endpoint)).toBeUndefined()
    const { grants } = await host.engine.request('grants.list')
    const { grant } = (grants as Array<Record<string, unknown>>).find((one) => one.identity === phone.endpoint)!
    await expect(
      admin.engine.request('removal.confirm', { identity: phone.endpoint, name: 'phone', hosts: [{ host: host.endpoint, grant }] })
    ).rejects.toThrow()
    expect(await roleOf(host, phone)).toBe('work')
  }, 120_000)
})
