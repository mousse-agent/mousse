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
import { randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lacking } from './joint.mjs'
import { Failed, freePort, own, plainEnv, until } from './lib.mjs'
import { connect } from 'node:net'
import { readRecord } from './record.mjs'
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

/** The devices of one member, not revoked: the server's own `devices` table. */
export const serverDevices = (data, group, memberId) =>
  space(data, group, 'SELECT count(*) AS n FROM devices WHERE hex(member_id) = ? AND NOT revoked', memberId.toUpperCase())[0].n

/** The messages of the channel, in order, as `[{ text, by }]`, from the server's own record. */
export const serverMessages = (data, group, channel) => readRecord(data, group, channel).map((row) => ({ text: row.text, by: row.sender }))

/**
 * How the phone's own client lists the servers it trusts, from its database (`{ host, fingerprint }` rows), or null while
 * nobody has named its table. The Rust client keeps them there (MousseLocalProfile: "the client keeps the servers it
 * trusts in its own database"); until this is set, `phone.kept` is not offered rather than reporting none.
 */
export const TRUSTED_SQL = null

const runAs = (phone, command, options) => phone.adb(['shell', '-T', `run-as ${APP} sh -c '${command}'`], options)

/** The servers the phone's client trusts: its database copied off the phone with `run-as`, then read alone. */
async function readTrusted(phone, localId, folder) {
  if (!localId) return []
  const names = (await runAs(phone, `ls ${ROOT}/${localId}`)).split(/\s+/).filter((name) => name.endsWith('.sqlite'))
  const rows = []
  for (const name of names) {
    const copy = join(folder, `${localId}-${name}`)
    writeFileSync(copy, await runAs(phone, `cat ${ROOT}/${localId}/${name}`, { encoding: 'buffer' }))
    const db = new DatabaseSync(copy, { readOnly: true })
    try {
      rows.push(...db.prepare(TRUSTED_SQL).all().map((row) => ({ host: row.host, fingerprint: row.fingerprint })))
    } catch (error) {
      if (!/no such table/.test(error.message)) throw error
    } finally {
      db.close()
      rmSync(copy, { force: true })
    }
  }
  return rows
}

/** What the phone app keeps, read on the phone with `run-as`: never from the bench's own notes. */
export async function phoneKept(phone, { folder } = {}) {
  const provisioned = (await runAs(phone, `test -f ${ROOT}/profile.json && echo yes || echo no`)).trim() === 'yes'
  const localId = (await runAs(phone, `cat ${ROOT}/local-profile 2>/dev/null || true`)).trim()
  const trusted = TRUSTED_SQL && folder ? await readTrusted(phone, localId, folder) : []
  return { profile: provisioned || !!localId, provisioned, localId, trusted, benchPlaced: provisioned }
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
    /** The fingerprint the server shows now: its certificate's SPKI, as the server program computes it. */
    fingerprint: async () => server.spki,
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
    deviceLink: lacking("a device link for the owner's own phone: the desktop has only list, approve and revoke in Your devices (src/renderer/components/groups/GroupDevices.tsx), and no app makes the link the phone's Add this phone reads"),
    secondLink: lacking('a second Group on the same server: Mina makes only one in createJointWorld; making another is a second makeServerGroup with the same setup, which the server lets only its creator do once (creator.code)'),
    wrongLink: lacking("a link naming a wrong fingerprint: the bench doesn't write locators itself, and the desktop only issues correct ones. An impostor behind the address (fresh.impostor) shows the phone the same thing"),
    joinRequests: async ({ group: which } = {}) => {
      if (which === 'second') throw new Failed('not offered yet: a second Group on the same server')
      return serverJoinRequests(server.data, group)
    },
    /** The owner lets the phone in, on the desktop, comparing the code the phone shows. */
    approve: async ({ kind = 'join' } = {}) => {
      if (kind !== 'join') return fresh.deviceLink()
      const { requests = [] } = await desktop.request('groups.pending.list', { groupId: group })
      if (requests.length !== 1) throw new Failed(`the desktop lists ${requests.length} join request(s), not one`)
      const shown = (await phone.screen()).map((node) => node.name).join(' ')
      if (!shown.replace(/\s/g, '').includes(requests[0].comparison)) throw new Failed("the phone doesn't show the code the desktop lists")
      await desktop.letIn(requests[0].displayName, requests[0].comparison)
    },
    devices: async () => serverDevices(server.data, group, world.members[world.place.owner]),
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
    reviewTtlMs: undefined,
  }
  world.fresh = fresh
  world.server = { ...world.server, messages: ({ channelId }) => serverMessages(server.data, group, channelId) }
  phone.clearData ??= async () => {
    await phone.adb(['shell', 'pm', 'clear', APP])
    const kept = await phoneKept(phone)
    if (kept.profile) throw new Failed('the phone kept a Groups profile through pm clear')
  }
  phone.openUrl ??= (url) => phone.adb(['shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', JSON.stringify(url), APP])
  phone.kept ??= TRUSTED_SQL
    ? () => phoneKept(phone, { folder: tmpdir() })
    : lacking("which servers the phone trusts: its client keeps them in its own database under no_backup/mousse-groups/<local profile>, and the bench doesn't know that table yet (TRUSTED_SQL)")
  world.freshCleanup = async () => {
    if (impostor?.running()) await impostor.stop()
  }
  return fresh
}

/** The parts of the fresh world that aren't offered yet, by name, as notOffered names them. */
export function freshLacking(world) {
  return Object.entries(world.fresh ?? {}).filter(([, part]) => part?.lacking).map(([name, part]) => `fresh.${name}: ${part.lacking}`)
}

export const __test = { inPrivate }
