// The bench's side of a fresh phone joining a Group on a private server (mousse-client #502,
// scripts/joint-check/steps-fresh-install.mjs). It adds `fresh` to the joint world and the phone methods those scenarios
// use. The phone gets no `profile.json`: this file checks that there is none and never writes one.
//
// The address. A Join link to loopback is refused by the Spaces locator itself (spaces-core `locator/mod.rs`: a
// `SameMachine` origin only for setup; `locator/origin.rs`: DNS can't opt into loopback), so the app would end with
// "This phone doesn't connect to that address." That is why the bench notes say no app can invite on loopback. Here the
// phone reaches the server through a fault proxy on the computer's own private address (10/8, 172.16/12, 192.168/16 or
// 100.64/10, as a GitHub runner has), which the locator takes as a private network. The server stays on loopback; the
// desktop reaches it there. Its certificate names both addresses.
//
// What can't be done with what the server program and the apps offer today is `lacking`: a scenario that needs it ends
// as "not offered yet", never as passed.
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { decodeCbor, encodeCbor } from './cbor.mjs'
import { lacking, ownerKeyOf } from './joint.mjs'
import { Failed, freePort, own, plainEnv, until } from './lib.mjs'
import { connect } from 'node:net'
import { readGeneral, readGroups, readRecord } from './record.mjs'
import { Server } from './server.mjs'

export const APP = 'com.ryspa.mousse.client'
/** The phone app's Groups folder (MousseGroupsStore.root): `profile.json` only when provisioned, `local-profile` when not. */
export const ROOT = 'no_backup/mousse-groups'

const PRIVATE = [[10, 0, 8], [172, 16, 12], [192, 168, 16], [100, 64, 10]]
const inPrivate = (ip) => {
  const [a, b] = ip.split('.').map(Number)
  return PRIVATE.some(([x, y, bits]) => a === x && (bits === 8 || (b & (0xff << (16 - bits)) & 0xff) === y))
}

/** The computer's first private IPv4 address that isn't loopback, which the phone's emulator can reach. */
export function privateAddress(interfaces = networkInterfaces()) {
  for (const list of Object.values(interfaces)) {
    for (const one of list ?? []) if (one.family === 'IPv4' && !one.internal && inPrivate(one.address)) return one.address
  }
  throw new Failed('this computer has no private IPv4 address the phone could reach the server at (a Join link to loopback is refused)')
}

/** The server's own database of the Group, read alone. */
function space(data, group, sql, ...args) {
  const db = new DatabaseSync(join(data, 'spaces', group, 'space.sqlite'), { readOnly: true })
  try {
    return db.prepare(sql).all(...args)
  } finally {
    db.close()
  }
}

/** Join requests the server holds for the Group, not turned down: its own `pending` table. */
export const serverJoinRequests = (data, group) => space(data, group, 'SELECT count(*) AS n FROM pending WHERE denied = 0')[0].n

/** Whether a member of that name is in the Group and active: the server's own `members` table. */
export const serverMemberPresent = (data, group, name) =>
  space(data, group, 'SELECT count(*) AS n FROM members WHERE display = ? AND active = 1', name)[0].n > 0

/** The IDs of one member's devices, not revoked, as the desktop shortens them (first 8 hex digits). */
export const serverDeviceIds = (data, group, memberId) =>
  space(data, group, 'SELECT lower(hex(id)) AS id FROM devices WHERE hex(member_id) = ? AND NOT revoked', memberId.toUpperCase()).map((row) => row.id)

/** The devices of one member, not revoked: the server's own `devices` table. */
export const serverDevices = (data, group, memberId) =>
  space(data, group, 'SELECT count(*) AS n FROM devices WHERE hex(member_id) = ? AND NOT revoked', memberId.toUpperCase())[0].n

/** The messages of the channel, in order, as `[{ text, by }]`, from the server's own record. */
export const serverMessages = (data, group, channel) => readRecord(data, group, channel).map((row) => ({ text: row.text, by: row.sender }))

/**
 * The servers the phone's own client trusts, from its `client.sqlite` (mousse-spaces `9b1c77de`, profile.rs and
 * groups/servers.rs): `origin` is `https://host:port`, `fingerprint` SHA-256 of the server's 65-byte key.
 */
export const TRUSTED_SQL = 'SELECT origin, hex(fingerprint) AS fingerprint FROM trusted_servers ORDER BY added, origin'

const runAs = (phone, command, options) => phone.adb(['shell', '-T', `run-as ${APP} sh -c '${command}'`], options)

/** The servers the phone's client trusts: its database copied off the phone with `run-as`, then read alone. */
async function readTrusted(phone, localId, folder) {
  if (!localId) return []
  // A copy with its write-ahead log, so what the running app wrote last is in it too.
  const listed = (await runAs(phone, `ls ${ROOT}/${localId}`)).split(/\s+/)
  if (!listed.includes('client.sqlite')) return []
  const copy = join(folder, `kept-${randomBytes(4).toString('hex')}.sqlite`)
  try {
    for (const suffix of ['', '-wal']) {
      if (listed.includes('client.sqlite' + suffix)) writeFileSync(copy + suffix, await runAs(phone, `cat ${ROOT}/${localId}/client.sqlite${suffix}`, { encoding: 'buffer' }))
    }
    const db = new DatabaseSync(copy)
    try {
      return db.prepare(TRUSTED_SQL).all().map((row) => ({ host: /^https:\/\/(.+):\d+$/.exec(row.origin)?.[1] ?? row.origin, fingerprint: row.fingerprint.toLowerCase() }))
    } catch (error) {
      if (/no such table/.test(error.message)) return []
      throw error
    } finally {
      db.close()
    }
  } finally {
    for (const suffix of ['', '-wal', '-shm']) rmSync(copy + suffix, { force: true })
  }
}

/** What the phone app keeps, read on the phone with `run-as`: never from the bench's own notes. */
export async function phoneKept(phone, { folder } = {}) {
  const provisioned = (await runAs(phone, `test -f ${ROOT}/profile.json && echo yes || echo no`)).trim() === 'yes'
  const localId = (await runAs(phone, `cat ${ROOT}/local-profile 2>/dev/null || true`)).trim()
  const trusted = folder ? await readTrusted(phone, localId, folder) : []
  return { profile: provisioned || !!localId, provisioned, localId, trusted, benchPlaced: provisioned }
}

/** SHA-256 of the server's public key (hex, as its `keygen` gives it): the fingerprint links and the phone use. */
export const serverFingerprint = (key) => createHash('sha256').update(Buffer.from(key, 'hex')).digest('hex')

/** The prefixes of spec/locators.md, app link and paste form. */
export const LOCATOR_PREFIXES = ['mousse://spaces/connect#msc2_', 'mousse://spaces/join#msj2_', 'mousse://spaces/device#msd2_', 'msc2_', 'msj2_', 'msd2_']

/** A locator's prefix and its CBOR map. Only what the bench needs to change one field; the app's parser stays the judge. */
export function readLocator(text) {
  const prefix = LOCATOR_PREFIXES.find((one) => text.startsWith(one))
  if (!prefix) throw new Failed('not a locator of spec/locators.md')
  const bytes = Buffer.from(text.slice(prefix.length), 'base64url')
  if (bytes.toString('base64url') !== text.slice(prefix.length)) throw new Failed('a locator that is not unpadded base64url')
  return { prefix, map: decodeCbor(bytes), bytes }
}
export const writeLocator = (prefix, map) => prefix + encodeCbor(map).toString('base64url')

/** The connection map inside a locator: the setup itself, a standalone invite's field 6, or a device link's field 1. */
function connectionOf(map) {
  if (map.get(6) === 'creator') return map
  if (map.get(2) === 'standalone') return map.get(6)
  if (map.get(1) instanceof Map) return map.get(1)
  throw new Failed('a locator with no connection the bench knows')
}

/** The same link, naming another server fingerprint: each byte flipped, so never the right one and never all zero. */
export function withWrongFingerprint(text) {
  const { prefix, map } = readLocator(text)
  const connection = connectionOf(map)
  connection.set(3, Buffer.from(connection.get(3).map((byte) => byte ^ 0xff)))
  return writeLocator(prefix, map)
}

/**
 * The server set up on the private address, so its setup link, and so every invite the desktop issues, names an address
 * the phone may use. Call instead of `server.prepare()` and the first `server.start()` (Server.start checks 127.0.0.1).
 */
export async function prepareOnPrivate(server, address = privateAddress()) {
  await server.prepare(`IP:${address},IP:127.0.0.1`)
  server.host = address
  server.address = `${address}:${server.port}`
}
export async function startOnPrivate(server) {
  const [program, ...args] = [...server.limits, server.binary, ...(await server.command())]
  server.process = own(program, args, { cwd: server.folder, env: { ...plainEnv(), ...server.env }, log: server.log })
  await until('the server listens on the private address', 20_000, () => {
    if (!server.running()) throw new Failed('the server ended while starting')
    return new Promise((done) => {
      const socket = connect(server.port, server.host, () => (socket.destroy(), done(true)))
      socket.once('error', () => done(undefined))
    })
  })
}

/**
 * Once the Group is made: the server goes back to loopback on a port of its own, and a fault proxy takes its private
 * address and port, so the desktop and the phone both reach it through the proxy and every link stays right. Gives the
 * proxy (`links.server`). Stop the server before: `await server.stop()`.
 */
export async function behindProxy(server, FaultProxy) {
  const outside = { host: server.host, port: server.port }
  server.port = await freePort()
  server.address = `127.0.0.1:${server.port}`
  await server.start()
  const proxy = new FaultProxy({ target: { host: '127.0.0.1', port: server.port }, ...outside })
  await proxy.listen()
  return proxy
}

/** A second server in its own folder: never met by the phone, or the first one's TLS or signing key under another. */
async function otherServer({ like, folder, binary, log, key, cert }) {
  const other = new Server({ binary, folder, log })
  await other.prepare(`IP:${like.host},IP:127.0.0.1`)
  // Same TLS certificate, another signing key; or another certificate, the same signing key.
  if (cert === 'same') for (const name of ['leaf.der', 'leaf.p8', 'ca.pem']) copyFileSync(like.file(name), other.file(name))
  if (key === 'same') copyFileSync(like.file('server.key'), other.file('server.key'))
  return other
}

/**
 * Adds the fresh-install side to `world`. `up` as in createJointWorld; `desktop` is Mina's app, the owner of the Group on
 * `server`, which `prepareOnPrivate`, `startOnPrivate` and `behindProxy` put on the private address. Gives `world.fresh`
 * and the phone methods. Jo's phone must not be admitted or provisioned for these scenarios (see the report).
 */
export async function addFresh({ world, up, desktop, server, step }) {
  const { phone } = up
  const group = world.place.groupId
  const address = server.host
  await step('The phone has no Groups profile at all, before anything', 'phone files', async () => {
    const kept = await phoneKept(phone)
    if (kept.profile) throw new Failed(`the phone already has a Groups profile: ${JSON.stringify(kept)}`)
  })
  if (!world.links.server || world.links.server.host !== address) throw new Failed('the server is not behind a fault proxy on its private address (behindProxy)')
  const issue = async ({ expiresInMs = 60 * 60_000 } = {}) => {
    const answer = await desktop.request('groups.invite', { groupId: group, opId: randomBytes(16).toString('hex'), action: 'invite.issue', purpose: 'member', expires: Date.now() + expiresInMs })
    if (!answer?.locator) throw new Failed('the desktop issued no invite link')
    return answer.locator
  }
  let impostor
  const fresh = {
    host: address,
    /** The server's fingerprint now, as the phone keeps it: SHA-256 of its 65-byte public key. */
    fingerprint: async () => serverFingerprint(server.key),
    async link({ kind = 'join', group: which, fingerprint, expired } = {}) {
      if (kind === 'device') return fresh.deviceLink()
      if (which === 'second') return fresh.secondLink()
      if (fingerprint === 'wrong') return fresh.wrongLink()
      if (expired) {
        const locator = await issue({ expiresInMs: 10_000 })
        await new Promise((done) => setTimeout(done, 12_000))
        return locator
      }
      return issue()
    },
    /** Mina's device link, made in the desktop's own Your devices (Group settings, Advanced, Add a device). */
    async deviceLink() {
      await desktop.openChannel(world.place.group, world.place.channel)
      await desktop.click('Group settings')
      await desktop.click('Advanced')
      await desktop.click('Add a device')
      const link = await until('the desktop shows a device link', 30_000, async () => (await desktop.field('Device link')) || undefined)
      await desktop.click('Close Group settings')
      return link
    },
    secondLink: lacking('a second Group on the same server: Mina makes only one in createJointWorld; making another is a second makeServerGroup with the same setup, which the server lets only its creator do once (creator.code)'),
    /** A real invite of the desktop with only its server fingerprint changed (spec/locators.md). */
    wrongLink: async () => withWrongFingerprint(await issue()),
    joinRequests: async ({ group: which } = {}) => {
      if (which === 'second') throw new Failed('not offered yet: a second Group on the same server')
      return serverJoinRequests(server.data, group)
    },
    /** The owner lets the phone in, on the desktop, comparing the code the phone shows. */
    approve: async ({ kind = 'join' } = {}) => {
      if (kind === 'device') return approveDevice()
      const { requests = [] } = await desktop.request('groups.pending.list', { groupId: group })
      if (requests.length !== 1) throw new Failed(`the desktop lists ${requests.length} join request(s), not one`)
      const shown = (await phone.screen()).map((node) => node.name).join(' ')
      if (!shown.replace(/\s/g, '').includes(requests[0].comparison)) throw new Failed("the phone doesn't show the code the desktop lists")
      await desktop.letIn(requests[0].displayName, requests[0].comparison)
    },
    devices: async () => serverDevices(server.data, group, world.members[world.place.owner]),
    memberPresent: async (name) => serverMemberPresent(server.data, group, name),
    /** Mina removes that person in the desktop: People & requests, the person's Remove, then Remove from Group. */
    async removeMember(name) {
      await desktop.armConsent()
      await desktop.openChannel(world.place.group, world.place.channel)
      await desktop.click('Group settings')
      await desktop.click('People & requests')
      await desktop.click('Remove ' + name)
      await desktop.click('Remove from Group')
      await desktop.click('Close Group settings')
    },
    /** Mina removes the phone in Your devices: the device the approval added, as the server lists it. */
    async removeDevice() {
      const added = phoneDevice ?? (() => { throw new Failed('no device of the phone was added in this scenario') })()
      await desktop.armConsent()
      await desktop.openChannel(world.place.group, world.place.channel)
      await desktop.click('Group settings')
      await desktop.click('Advanced')
      await desktop.click('Remove device ' + added.slice(0, 8))
      await desktop.click('Close Group settings')
    },
    /** The owner's other device, the desktop, still reads the Group. */
    ownerReads: () => desktop.request('groups.info', { groupId: group }).then((info) => !!info?.revision, () => false),
    contacts: lacking("what the other server was sent beyond the handshake: the server program logs no requests the bench can count, and the link is encrypted"),
    reads: lacking("how many reads the server served the phone: the server keeps no count of them, only read positions (member_reads), which move when a person marks a message read, not when it is fetched"),
    /** Another server behind the phone's server address, until the scenario ends: key or cert 'other'. */
    async impostor({ key = 'same', cert = 'same' }) {
      const folder = join(tmpdir(), `groups-bench-impostor-${randomBytes(4).toString('hex')}`)
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      impostor = await otherServer({ like: server, folder, binary: server.binary, log: server.log, key, cert })
      await impostor.start()
      // The other server answers on loopback; the proxy on the private address now leads there.
      world.links.server.target = { host: '127.0.0.1', port: impostor.port }
      return {
        contacts: lacking("what the other server was sent beyond the handshake: the server program logs no requests the bench can count, and the link is encrypted"),
        async stop() {
          world.links.server.target = { host: '127.0.0.1', port: server.port }
          await impostor.stop()
          rmSync(folder, { recursive: true, force: true })
        },
      }
    },
    /** The real server comes back on the same address with another signing key; its data and certificate stay. */
    async rotateKey() {
      await server.stop()
      server.key = await server.keygen('server.key.next')
      copyFileSync(server.file('server.key.next'), server.file('server.key'))
      await server.start()
    },
    /** How long a check of a server stays good on the phone: REVIEWED_MS in mousse-spaces groups/servers.rs. */
    reviewTtlMs: 5 * 60_000,
  }
  /** Mina adds the phone as her device on the desktop, if it shows the code the desktop lists (SIMULATED confirmation). */
  let phoneDevice
  async function approveDevice() {
    const before = new Set(serverDeviceIds(server.data, group, world.members[world.place.owner]))
    const { requests = [] } = await desktop.request('groups.devices', { groupId: group, action: 'list' })
    if (requests.length !== 1) throw new Failed(`the desktop lists ${requests.length} device request(s), not one`)
    const code = requests[0].comparison.toUpperCase()
    const shown = (await phone.screen()).map((node) => node.name).join(' ').replace(/\s/g, '').toUpperCase()
    if (!shown.includes(code)) throw new Failed("the phone doesn't show the code the desktop lists")
    await desktop.armConsent()
    await desktop.openChannel(world.place.group, world.place.channel)
    await desktop.click('Group settings')
    await desktop.click('Advanced')
    await desktop.click('Add device with code ' + code.match(/.{1,4}/g).join(' '))
    await desktop.click('Close Group settings')
    phoneDevice = await until('the server lists the phone as a device of the owner', 30_000, () => serverDeviceIds(server.data, group, world.members[world.place.owner]).find((id) => !before.has(id)))
  }
  world.fresh = fresh
  world.server = { ...world.server, messages: ({ channelId }) => serverMessages(server.data, group, channelId) }
  phone.clearData ??= async () => {
    await phone.adb(['shell', 'pm', 'clear', APP])
    const kept = await phoneKept(phone)
    if (kept.profile) throw new Failed('the phone kept a Groups profile through pm clear')
  }
  phone.openUrl ??= (url) => phone.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', JSON.stringify(url), APP])
  phone.kept ??= () => phoneKept(phone, { folder: tmpdir() })
  // The phone alone loses its network, so the desktop, behind the same fault proxy, stays connected.
  phone.setAirplane ??= (on) => phone.shell(`cmd connectivity airplane-mode ${on ? 'enable' : 'disable'}`)
  world.freshCleanup = async () => {
    if (impostor?.running()) await impostor.stop()
  }
  return fresh
}

/** The world parts each fresh-install action uses (joint.mjs NEEDS takes these in). */
export const FRESH_NEEDS = {
  'fresh.clean-app': ['phone.clearData', 'phone.kept', 'fresh.fingerprint', 'fresh.devices'],
  'fresh.type': ['phone.typeInto'],
  'fresh.impostor': ['fresh.impostor'],
  'fresh.rotate-key': ['fresh.rotateKey'],
  'fresh.wait-review': ['fresh.reviewTtlMs'],
  'fresh.approve': ['fresh.approve'],
  'phone.kept': ['phone.kept'],
  'server.join-requests': ['fresh.joinRequests'],
  'server.devices': ['fresh.devices'],
  'server.reads': ['fresh.reads'],
  'server.messages': ['server.messages'],
  'impostor.contacts': ['fresh.contacts'],
  'fresh.remove-member': ['fresh.removeMember'],
  'fresh.remove-device': ['fresh.removeDevice', 'fresh.deviceLink'],
  'fresh.phone-offline': ['phone.setAirplane'],
  'fresh.phone-online': ['phone.setAirplane'],
  'server.member': ['fresh.memberPresent'],
  'owner.keeps-access': ['fresh.ownerReads'],
}

/** The parts an action needs by its arguments, which NEEDS can't say: which link, and a device approval. */
export function freshParts(steps) {
  const parts = []
  for (const [action, args = {}] of steps) {
    if (action === 'fresh.open-link') parts.push(args.kind === 'device' ? 'fresh.deviceLink' : args.group === 'second' ? 'fresh.secondLink' : args.fingerprint === 'wrong' ? 'fresh.wrongLink' : 'fresh.link')
    if (action === 'fresh.approve' && args.kind === 'device') parts.push('fresh.deviceLink')
    if (action === 'server.join-requests' && args.group === 'second') parts.push('fresh.secondLink')
  }
  return parts
}

/**
 * The world of the fresh-install scenarios: the server on the private address, Mina's Group made in the desktop app, and
 * the phone app installed with nothing in it. Jo isn't admitted and the phone gets no profile. Bea and Cy aren't started.
 */
export async function createFreshWorld({ up, needs, step, FaultProxy }) {
  const { server, desktop, phone } = up
  let minaFolder, group
  await step('The server gets its keys and a certificate for the private address, and waits for its creator', 'bench', async () => {
    server.pairCreator = true
    await prepareOnPrivate(server)
  })
  await Promise.all([
    step('The desktop app makes its profile', 'bench', async () => {
      minaFolder = await desktop.makeProfile()
      server.provision(minaFolder, { profileId: randomBytes(16).toString('hex'), groups: [] })
    }),
    step('An emulator of its own starts, with the phone app and nothing in it', 'bench', async () => {
      await phone.start()
      await phone.install(needs.phone)
    }),
  ])
  await step(`Mina makes ${FRESH_GROUP} on the server in the desktop app, at its private address`, 'desktop screen', async () => {
    const before = new Set(readGroups(server.data))
    await startOnPrivate(server)
    const setup = await server.creatorCode()
    await desktop.start()
    await desktop.enter()
    await desktop.makeServerGroup(FRESH_GROUP, setup)
    group = await until('the server holds the new Group', 60_000, () => readGroups(server.data).find((one) => !before.has(one)))
  })
  const place = { group: FRESH_GROUP, groupId: group, channel: 'general', channelId: readGeneral(server.data, group), me: 'Jo', owner: 'Mina' }
  const members = {}
  await step('The server goes behind a fault proxy at its private address; the desktop starts again', 'bench', async () => {
    await desktop.stop()
    await server.stop()
    writeFileSync(server.file('mina-owner.key'), ownerKeyOf(minaFolder, group), { mode: 0o600 })
    members.Mina = /^owner ([0-9a-f]{32}) /m.exec(await server.cli(server.data, 'mina-owner.key', group, 'show'))?.[1]
    if (!members.Mina) throw new Failed("the server command line names no owner of Mina's Group")
    up.links = { computer: undefined, server: await behindProxy(server, FaultProxy) }
    await desktop.start()
    await desktop.enterAgain()
  })
  const world = { phone, links: up.links, place, members, server: {}, offers: { routes: [], features: [] } }
  await addFresh({ world, up, desktop, server, step })
  return world
}

export const FRESH_GROUP = 'Tide fresh'

/** The parts of the fresh world that aren't offered yet, by name, as notOffered names them. */
export function freshLacking(world) {
  return Object.entries(world.fresh ?? {}).filter(([, part]) => part?.lacking).map(([name, part]) => `fresh.${name}: ${part.lacking}`)
}

export const __test = { inPrivate }
