// What comes before the conversation, for each of the two kinds of server: both apps are up, Mina and Jo are in one
// Group and Mina's second device is too. Each gives who sits where, for scenario.mjs.
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { addDevice, askToJoin, findHosted, NativeDevice, NativeSeat } from './device.mjs'
import { connected, Failed, until } from './lib.mjs'
import { readGeneral } from './record.mjs'
import { GROUP } from './scenario.mjs'

/**
 * What the Groups client says when it is given an address on this computer but was given no root certificate for tests:
 * `node()` in mousse-spaces-client (src/groups/hosted.rs) refuses the address before it reads the pass or connects.
 */
const REFUSED = 'invalid_request'

const profileId = () => randomBytes(16).toString('hex')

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
  const { server, desktop, phone } = up
  let minaFolder, group
  const devices = {}
  await step('The server gets its keys and certificate', 'bench', () => server.prepare())
  await together(
    step('The desktop app makes its profile', 'bench', async () => void (minaFolder = await desktop.makeProfile())),
    step('An emulator of its own starts, with the phone app', 'bench', async () => {
      await phone.start()
      started()
      await phone.install(needs.phone)
      devices.phone = await phone.makeKey(needs.keys)
    })
  )
  await step('Mina makes the Group and lets Jo in', 'server command line', async () => {
    devices.desktop = await server.keygen('mina.key')
    group = await server.makeGroup({ name: GROUP, owner: 'Mina', ownerKey: 'mina.key', member: 'Jo', memberPublicKey: devices.phone })
    server.provision(minaFolder, { profileId: profileId(), groups: [group.group], keys: { [group.group]: 'mina.key' } })
    await phone.provision({ server, profileId: profileId(), group: group.group, publicKey: devices.phone })
    server.provision(place('tablet'), { profileId: profileId(), groups: [] })
    await server.start()
  })
  await step("Mina's second device joins, approved from the first", 'native client', async () => {
    const first = new NativeDevice({ binary: needs.client, folder: minaFolder })
    try {
      up.tablet = new NativeDevice({ binary: needs.client, folder: place('tablet') })
      await addDevice({ approver: first, added: up.tablet })
    } finally {
      // The desktop app opens this folder next, and only one client may have it.
      await first.stop()
    }
    devices['second device'] = server.devicesOf(group).find((key) => !Object.values(devices).includes(key))
  })
  if (fault === 'lost-history') {
    await server.stop()
    server.keepCopy()
    await server.start()
  }
  await step('The desktop app starts', 'desktop screen', async () => {
    await desktop.start()
    await desktop.enter()
  })
  return { group, jo: phone, devices }
}

/**
 * The managed server, with the Plus stand-in as its parent. Mina makes the Group, invites and lets in through the desktop
 * app. The phone app goes as far as it can: it signs in, finds the Group and is given a pass for it. Its Groups
 * client then refuses the server's address and never connects, so a native client has Jo's seat in the conversation.
 * `connections`: gets which programs were connected to the server.
 */
export async function managedGroup({ up, step, needs, place, fault, started, connections }) {
  const { server, plus, desktop, phone } = up
  const devices = {}
  const newDevice = () => {
    const known = Object.values(devices)
    const added = server.devicesOf(group).filter((key) => !known.includes(key))
    if (added.length !== 1) throw new Failed(`the server has ${added.length} new devices in the Group, not 1`)
    return added[0]
  }
  let minaFolder, group, link
  await step('The managed server starts, with the Plus stand-in as its parent', 'bench', async () => {
    await server.prepare(plus.issuer.public)
    await plus.start(server)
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
    link = await desktop.makeHostedGroup(GROUP, async () => {
      // The desktop opens the website with the code in its address, and shows none itself.
      const [code] = await until('the desktop asks to sign in', 30_000, () => (plus.waiting().length ? plus.waiting() : undefined))
      plus.approve({ person: 'Mina', device: 'desktop app', code })
    })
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
  let asked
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
    const tablet = client('Mina', "Mina's second device", 'tablet')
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
    connections['desktop app'] = connected(desktop.service.child.pid, server.port)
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
  return { group, jo: up.jo, devices }
}
