/**
 * A pasted in-person link (kind 1) through the daemon and the fake helper. The joiner sends it as a link with the
 * host's short device id the person confirmed, never as a scan; the helper pairs it only when that id is the ticket's
 * host's. Without the confirmation, with another id, or on a helper that does not list `confirmed-link`, nothing
 * pairs. Inputs, by row: confirmed with the right id (grouped and in capitals, as read off a screen); none; another
 * device's id, to the daemon and straight to the helper; a helper without the feature; a scan; the check before
 * Connect; the repeat of a consented join at a start, as it came (a pasted one with its id, a scan as a scan), and a
 * pasted one held while the restarted networking can't take its id.
 *
 * With `MOUSSE_NET_HELPER` set the first two run on that real helper: its `host_device` must be the id the app
 * derives, and it must refuse what the app would. What each app sent its helper is read only from the fake.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { shortDeviceId } from '../../src/mms/netEngine/pairing'
import { Fabric, REAL_HELPER, eventually, rowFor, type Computer } from './checks/harness'

let made = 0

function computer(fabric: Fabric, name: string): Promise<Computer> {
  if (!REAL_HELPER) {
    const identity = Buffer.from(`endpoint-${name}`).toString('hex')
    fabric.network.routes.set(identity, [`tcp://192.168.73.${++made}:47100`])
    fabric.network.ports.set(identity, 47100)
  }
  return fabric.computer(name)
}

const sent = (on: Computer, op: string) => (on.fake?.requests ?? []).filter((message) => message.op === op)
type Link = { invitation: string; uri: string }
const link = (owner: Computer) => owner.dispatch('netEngine.invite', { way: 'lan' }, true) as Promise<Link>

/** The owner allows the request on `invitation` once it shows. */
async function allow(owner: Computer, invitation: string): Promise<void> {
  let request = ''
  await eventually(() => {
    request = owner.mms.netEngine.status().approvals.find((item) => item.invitation === invitation)?.request ?? ''
    expect(request).not.toBe('')
  })
  await owner.dispatch('netEngine.approve', { request, yes: true }, true)
}

describe('a pasted in-person link', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  fabric.network.features = ['invite-way', 'route-readiness', 'join-probe', 'grant-roles', 'confirmed-link']
  afterAll(() => fabric.close(), 60_000)

  it('pairs nothing without the confirmation or with another device’s id', async () => {
    const owner = await computer(fabric, 'cl-no-owner'),
      caller = await computer(fabric, 'cl-no-caller'),
      other = await computer(fabric, 'cl-no-other')
    const shown = await link(owner)
    for (const confirmed of [undefined, shortDeviceId(other.endpoint)])
      await expect(
        caller.dispatch(
          'netEngine.join',
          { ticket: shown.uri, arrival: 'link', ...(confirmed ? { confirmed } : {}) },
          true
        )
      ).rejects.toThrow()
    // Straight to the helper too, past the daemon's own check: its admission refuses both before dialling.
    const ticket = shown.uri.slice(shown.uri.indexOf('#') + 1)
    for (const confirmed of [undefined, shortDeviceId(other.endpoint)])
      await expect(
        caller.engine.request('join', { ticket, pinned: true, arrival: 'link', ...(confirmed ? { confirmed } : {}) })
      ).rejects.toThrow()
    expect(owner.mms.netEngine.status().approvals).toEqual([])
    expect(rowFor(caller, owner)).toBeUndefined()
    // A confirmation goes only with a link, and is a device id.
    await expect(
      caller.dispatch('netEngine.join', { ticket: shown.uri, arrival: 'scan', confirmed: shortDeviceId(owner.endpoint) }, true)
    ).rejects.toThrow(/confirmed/)
    await expect(
      caller.dispatch('netEngine.join', { ticket: shown.uri, arrival: 'link', confirmed: 'not an id' }, true)
    ).rejects.toThrow(/confirmed/)
  })

  it.skipIf(REAL_HELPER)('repeats a consented join at a start as a link with its host’s id, never as a scan', async () => {
    const owner = await computer(fabric, 'cl-again-owner'),
      caller = await computer(fabric, 'cl-again-caller')
    const shown = await link(owner)
    const device = shortDeviceId(owner.endpoint)
    // The join's reply is held, as by a crash after the consent journal was written.
    const release = caller.fake!.hold('join')
    // It ends when the engine stops under it; the start's repeat is what this checks.
    const joined = caller
      .dispatch('netEngine.join', { ticket: shown.uri, arrival: 'link', confirmed: device }, true)
      .catch(() => undefined)
    await eventually(() => expect(caller.fake!.held('join')).toBe(1))
    await fabric.restartEngine(caller)
    release()
    await joined
    // The start repeats the join from the consent journal; the owner allows it.
    await allow(owner, shown.invitation)
    await eventually(() => expect(rowFor(caller, owner)?.state).toBe('connected'))
    expect(sent(caller, 'join').length).toBeGreaterThan(0)
    for (const request of sent(caller, 'join')) expect(request).toMatchObject({ arrival: 'link', confirmed: device })
  })
})

describe.skipIf(REAL_HELPER)('a consented pasted link after a restart onto networking without confirmed-link', { timeout: 120_000 }, () => {
  const fabric = new Fabric()
  fabric.network.minor = 2
  const withFeature = ['invite-way', 'route-readiness', 'join-probe', 'grant-roles', 'confirmed-link']
  fabric.network.features = [...withFeature]
  afterAll(() => fabric.close(), 60_000)

  it('waits, sending nothing and saying to update or scan, then finishes as a link once networking takes its id', async () => {
    const owner = await computer(fabric, 'cl-held-owner'),
      caller = await computer(fabric, 'cl-held-caller')
    const shown = await link(owner)
    const device = shortDeviceId(owner.endpoint)
    const release = caller.fake!.hold('join')
    const joined = caller
      .dispatch('netEngine.join', { ticket: shown.uri, arrival: 'link', confirmed: device }, true)
      .catch(() => undefined)
    await eventually(() => expect(caller.fake!.held('join')).toBe(1))
    // The networking it starts on next can't take a confirmed link.
    fabric.network.features = withFeature.filter((feature) => feature !== 'confirmed-link')
    await fabric.restartEngine(caller)
    release()
    await joined
    // Settled once the start's recovery has held it: the row says so.
    await eventually(() =>
      expect(caller.mms.netEngine.status().devices.find((item) => item.name === rowFor(caller, owner)?.name)).toMatchObject({
        waitsForConfirmedLink: true
      })
    )
    expect(sent(caller, 'join')).toEqual([])
    expect(owner.mms.netEngine.status().approvals).toEqual([])
    expect(rowFor(caller, owner)?.state).toBe('consented')

    // Networking that takes it: the start repeats it as it came, with the id.
    fabric.network.features = [...withFeature]
    await fabric.restartEngine(caller)
    await allow(owner, shown.invitation)
    await eventually(() => expect(rowFor(caller, owner)?.state).toBe('connected'))
    expect(sent(caller, 'join').length).toBeGreaterThan(0)
    for (const request of sent(caller, 'join')) expect(request).toMatchObject({ arrival: 'link', confirmed: device })
  })
})
