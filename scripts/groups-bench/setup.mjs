// What comes before the conversation, for each of the two kinds of server: both apps are up, Mina and Jo are in one
// Group and Mina's second device is too. Each gives who sits where, for scenario.mjs.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { addDevice, askToJoin, findHosted, makeChannel, NativeDevice, NativeSeat } from './device.mjs'
import { connected, Failed, until } from './lib.mjs'
import { readChannels, readGeneral } from './record.mjs'
import { GROUP } from './scenario.mjs'

/**
 * What the Groups client says when it is given an address on this computer but was given no root certificate for tests:
 * `node()` in mousse-spaces-client (src/groups/hosted.rs) refuses the address before it reads the pass or connects.
 */
const REFUSED = 'invalid_request'

const profileId = () => randomBytes(16).toString('hex')

/**
 * The second Group and the further channel of a run with interrupted sends (sends.mjs). They have the same two people and
 * devices as the first Group, so whatever ends up in the wrong place would be let in there.
 */
export const OTHER = 'Reef bench'
export const SIDE = 'plans'
/** The relays between the devices and the server, which such a run also has. */
const startWays = async (ways = {}) => {
  for (const way of Object.values(ways)) await way.start()
}

/** Both at once, as each is slow. When one fails, the other has settled before the failure goes on. */
async function together(...starts) {
  const done = await Promise.allSettled(starts)
  for (const { status, reason } of done) if (status === 'rejected') throw reason
}

/**
 * A private server. The Group is made with the server's command line: neither app can invite somebody to a server on
 * loopback. `up`: what the run started, which it takes down again.
 */
export async function privateGroup({ up, step, needs, place, fault, started }) {
  const { server, desktop, phone, ways } = up
  let minaFolder
  // Every device has a key of its own in each Group.
  const groups = (ways ? [GROUP, OTHER] : [GROUP]).map((name, at) => ({ name, alias: `groups-bench-${at}`, ownerKey: `mina-${at}.key`, devices: {} }))
  await step('The server gets its keys and certificate', 'bench', async () => {
    await server.prepare()
    await startWays(ways)
  })
  await together(
    step('The desktop app makes its profile', 'bench', async () => void (minaFolder = await desktop.makeProfile())),
    step('An emulator of its own starts, with the phone app', 'bench', async () => {
      await phone.start()
      started()
      await phone.install(needs.phone)
      for (const { alias, devices } of groups) devices.phone = await phone.makeKey(needs.keys, alias)
    })
  )
  await step(`Mina makes ${ways ? 'two Groups' : 'the Group'} and lets Jo in`, 'server command line', async () => {
    for (const one of groups) {
      one.devices.desktop = await server.keygen(one.ownerKey)
      Object.assign(one, await server.makeGroup({ name: one.name, owner: 'Mina', ownerKey: one.ownerKey, member: 'Jo', memberPublicKey: one.devices.phone }))
    }
    server.provision(minaFolder, { profileId: profileId(), groups: groups.map(({ group }) => group), keys: Object.fromEntries(groups.map(({ group, ownerKey }) => [group, ownerKey])), port: ways?.desktop.port })
    await phone.provision({ server, port: ways?.jo.port, profileId: profileId(), enrollments: groups.map(({ group, alias, devices }) => ({ group, alias, publicKey: devices.phone })) })
    server.provision(place('tablet'), { profileId: profileId(), groups: [] })
    await server.start()
  })
  await step("Mina's second device joins, approved from the first", 'native client', async () => {
    const first = new NativeDevice({ binary: needs.client, folder: minaFolder })
    try {
      up.tablet = new NativeDevice({ binary: needs.client, folder: place('tablet') })
      for (const { name } of groups) await addDevice({ approver: first, added: up.tablet, group: name })
      if (ways) await makeChannel(first, { group: GROUP, channel: SIDE })
    } finally {
      // The desktop app opens this folder next, and only one client may have it.
      await first.stop()
    }
    for (const one of groups) one.devices['second device'] = server.devicesOf(one).find((key) => !Object.values(one.devices).includes(key))
  })
  const [group] = groups
  if (fault === 'lost-history') {
    await server.stop()
    server.keepCopy()
    await server.start()
  }
  await step('The desktop app starts', 'desktop screen', async () => {
    await desktop.start()
    await desktop.enter()
  })
  return { group, jo: phone, devices: group.devices, groups: groups.map((one) => ({ ...one, channels: readChannels(server.data, one.group) })) }
}

/**
 * The managed server, with the Plus stand-in as its parent. Mina makes the Group, invites and lets in through the desktop
 * app. The phone app goes as far as it can: it signs in, finds the Group and is given a pass for it. Its Groups
 * client then refuses the server's address and never connects, so a native client has Jo's seat in the conversation.
 * `connections`: gets which programs were connected to the server.
 */
export async function managedGroup({ up, step, needs, place, fault, started, connections }) {
  const { server, plus, desktop, phone, ways } = up
  const devices = {}
  const newIn = (group, devices) => {
    const known = Object.values(devices)
    const added = server.devicesOf(group).filter((key) => !known.includes(key))
    if (added.length !== 1) throw new Failed(`the server has ${added.length} new devices in the Group, not 1`)
    return added[0]
  }
  const newDevice = () => newIn(group, devices)
  let minaFolder, group, link
  await step('The managed server starts, with the Plus stand-in as its parent', 'bench', async () => {
    await server.prepare(plus.issuer.public)
    await plus.start(server)
    await startWays(ways)
    if (ways) plus.ports = new Map([['desktop app', ways.desktop.port], ["Jo's native client", ways.jo.port]])
    await server.start()
  })
  await together(
    step('The desktop app makes its profile', 'bench', async () => {
      desktop.usePlus(plus.url)
      minaFolder = await desktop.makeProfile()
      server.provision(minaFolder, { profileId: profileId(), issuer: plus.issuer.public })
    }),
    step('An emulator of its own starts, with the phone app', 'bench', async () => {
      await phone.start()
      started()
      await phone.cutNames()
      await phone.install(needs.phone)
    })
  )
  await step('The desktop app starts', 'desktop screen', async () => {
    await desktop.start()
    await desktop.enter()
    await desktop.giveName('Mina')
  })
  await step('Mina signs in and makes the Group in the app', 'desktop screen', async () => {
    link = await desktop.makeHostedGroup(GROUP, (code) => plus.approve({ person: 'Mina', device: 'desktop app', code }))
    const space = (await plus.group()).id.toString('hex')
    group = { group: space, general: readGeneral(server.data, space) }
    devices.desktop = newDevice()
  })

  /** A native client that has no app around it, so the bench gets it the passes an app would get from Plus. */
  const client = (person, device, folder, root) => {
    server.provision(place(folder), { profileId: profileId(), issuer: plus.issuer.public, root })
    const endpoint = plus.device({ person, device })
    return { endpoint, options: { binary: needs.client, folder: place(folder), passFor: plus.passFor(endpoint) } }
  }
  const jo = client('Jo', "Jo's native client", 'jo')
  up.jo = new NativeSeat(jo.options)
  let asked, tablet
  await step("Jo's native client asks to join with the invite link", 'native client', async () => {
    up.jo.openApp()
    asked = await askToJoin(up.jo.client, { link, name: 'Jo' })
  })
  await step('Mina compares the code and lets Jo in, in the app', 'desktop screen', () => desktop.letIn('Jo', asked.comparison))
  await step("Jo's native client opens the Group", 'native client', async () => {
    await asked.finish()
    await up.jo.openChannel()
    devices[up.jo.device] = newDevice()
  })
  await step("Mina's second device finds the Group and is let in at once", 'native client', async () => {
    tablet = client('Mina', "Mina's second device", 'tablet')
    up.tablet = new NativeDevice(tablet.options)
    await findHosted(up.tablet, (await plus.list(tablet.endpoint, new Map())).get(1))
    devices['second device'] = newDevice()
  })

  await step('Jo signs in on the phone', 'phone screen', async () => {
    // Both are within its reach, so that what stops it is the app itself.
    await phone.reach(plus.port)
    await phone.reach(server.port)
    await phone.openApp()
    await phone.usePlus(plus.url)
    await phone.signIn((code) => plus.approve({ person: 'Jo', device: 'phone app', code }))
  })
  await step('The phone app finds the Group, is given a pass, and refuses the address of the server', 'phone screen', async () => {
    const code = await phone.refusedGroup(group.group)
    if (code !== REFUSED) throw new Failed(`the phone says ${code}, not ${REFUSED}`)
    const pass = plus.passes.find(({ to }) => to === 'phone app')
    if (!pass) throw new Failed('the phone app was given no pass')
    if (server.devicesOf(group).includes(pass.deviceKey)) throw new Failed('the phone app is in the Group on the managed server after all')
  })
  // The other native clients are the same program with the same kind of pass. The one difference is that they were given
  // the run's root certificate.
  await step("CONTROL: a native client without the run's root certificate refuses that address too", 'native client', async () => {
    const control = client('Jo', 'control without the root certificate', 'control', false)
    const device = new NativeDevice(control.options)
    try {
      const code = await findHosted(device, (await plus.list(control.endpoint, new Map())).get(1)).then(() => 'nothing', (error) => error.code)
      if (code !== REFUSED) throw new Failed(`it answered ${code}, not ${REFUSED}`)
    } finally {
      await device.stop()
    }
  })

  await step('At this moment the desktop app is connected to the managed server, and the phone app is not', 'connections', () => {
    // The desktop app's are of its service and what that started. All of the phone's come out of the run's own adb.
    connections['desktop app'] = connected(desktop.service.child.pid, ways?.desktop.port ?? server.port)
    connections['phone app'] = connected(phone.server.child.pid, server.port)
    if (!connections['desktop app'].includes('mousse-spaces-client')) throw new Failed('the desktop app has no connection to the managed server')
    if (connections['phone app'].length) throw new Failed('the phone app is connected to the managed server')
  })

  if (fault === 'lost-history') {
    await server.stop()
    server.keepCopy()
    await server.start()
    await until('the desktop is connected again before the fault', 60_000, async () => (plus.passes.some(({ to, boot }) => to === 'desktop app' && boot === server.boot.toString('hex')) && !(await desktop.reconnecting())) || undefined)
  }
  const groups = [{ name: GROUP, ...group, devices }]
  if (ways) {
    const other = { name: OTHER, devices: {} }
    groups.push(other)
    await step('Mina makes a second Group in the app and lets Jo in', 'desktop screen', async () => {
      const link = await desktop.makeHostedGroup(OTHER)
      other.group = (await plus.group([group.group])).id.toString('hex')
      other.devices.desktop = newIn(other, other.devices)
      const asked = await askToJoin(up.jo.client, { link, name: 'Jo' })
      await desktop.letIn('Jo', asked.comparison)
      await asked.finish()
      await up.jo.openChannel('general', OTHER)
      other.devices[up.jo.device] = newIn(other, other.devices)
    })
    await step("Mina's second device finds that Group too, and makes a channel in the first", 'native client', async () => {
      await findHosted(up.tablet, (await plus.list(tablet.endpoint, new Map())).get(1))
      other.devices['second device'] = newIn(other, other.devices)
      await makeChannel(up.tablet, { group: GROUP, channel: SIDE })
    })
  }
  return { group, jo: up.jo, devices, groups: groups.map((one) => ({ ...one, channels: readChannels(server.data, one.group) })) }
}
