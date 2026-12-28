// The bench's side of a fresh phone joining a private server (scripts/groups-bench/joint-fresh.mjs), against made-up
// parts only: the address it picks, what it reads from a server's own database, what it reads from a phone, and that what
// it can't do yet is "not offered", never an empty answer that a scenario could pass on.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { __test, addFresh, APP, FRESH_NEEDS, freshLacking, freshParts, phoneKept, privateAddress, readLocator, serverDeviceIds, serverDevices, serverFingerprint, serverJoinRequests, serverMemberPresent, withWrongFingerprint, writeLocator } from '../scripts/groups-bench/joint-fresh.mjs'
import { notOffered } from '../scripts/groups-bench/joint.mjs'

// Some are made for a whole group of tests, before any of them runs.
const made: string[] = []
afterAll(() => { for (const one of made) rmSync(one, { recursive: true, force: true }) })
const folder = () => {
  const one = mkdtempSync(join(process.env.GROUPS_BENCH_TEST_TMP ?? tmpdir(), 'joint-fresh-'))
  made.push(one)
  return one
}
const GROUP = 'a'.repeat(32)
const OWNER = 'b'.repeat(32)

/** A space database with the two tables the bench reads, as the server's schema has them. */
function serverData({ pending = [], devices = [] }: { pending?: number[]; devices?: [string, number][] }) {
  const data = folder()
  mkdirSync(join(data, 'spaces', GROUP), { recursive: true })
  const db = new DatabaseSync(join(data, 'spaces', GROUP, 'space.sqlite'))
  db.exec('CREATE TABLE pending (id BLOB PRIMARY KEY, invite BLOB NOT NULL, applicant BLOB NOT NULL, display TEXT NOT NULL, denied INTEGER NOT NULL DEFAULT 0)')
  db.exec('CREATE TABLE devices (id BLOB PRIMARY KEY, member_id BLOB NOT NULL, pub BLOB NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)')
  pending.forEach((denied, at) => db.prepare('INSERT INTO pending VALUES (?, ?, ?, ?, ?)').run(Buffer.from([at]), Buffer.from([1]), Buffer.from([at, 2]), 'Jo', denied))
  devices.forEach(([member, revoked], at) => db.prepare('INSERT INTO devices VALUES (?, ?, ?, ?)').run(Buffer.from([at]), Buffer.from(member, 'hex'), Buffer.from([at, 3]), revoked))
  db.close()
  return data
}

describe('the address the phone reaches the server at', () => {
  it('is a private IPv4 address, never loopback, link-local or public', () => {
    const nics = (...addresses: [string, boolean][]) => ({ eth: addresses.map(([address, internal]) => ({ family: 'IPv4', address, internal })) })
    expect(privateAddress(nics(['127.0.0.1', true], ['10.1.0.4', false]))).toBe('10.1.0.4')
    expect(privateAddress(nics(['169.254.1.1', false], ['8.8.8.8', false], ['192.168.5.2', false]))).toBe('192.168.5.2')
    expect(() => privateAddress(nics(['127.0.0.1', true], ['8.8.8.8', false]))).toThrow(/no private IPv4/)
  })
  it('counts 172.16/12 and 100.64/10 as private, and their neighbours not', () => {
    expect(['172.16.0.1', '172.31.9.9', '100.64.0.1', '100.127.0.1'].every(__test.inPrivate)).toBe(true)
    expect(['172.32.0.1', '172.15.0.1', '100.128.0.1', '100.63.0.1', '11.0.0.1'].some(__test.inPrivate)).toBe(false)
  })
})

describe("what the server holds, from its own database", () => {
  it('counts join requests not turned down', () => {
    expect(serverJoinRequests(serverData({}), GROUP)).toBe(0)
    expect(serverJoinRequests(serverData({ pending: [0, 1, 0] }), GROUP)).toBe(2)
  })
  it("counts the owner's devices that are not revoked, and nobody else's", () => {
    const data = serverData({ devices: [[OWNER, 0], [OWNER, 1], ['c'.repeat(32), 0], [OWNER, 0]] })
    expect(serverDevices(data, GROUP, OWNER)).toBe(2)
  })
})

describe('what the phone kept, read on the phone', () => {
  const phone = (files: Record<string, string>) => ({
    asked: [] as string[][],
    async adb(args: string[]) {
      this.asked.push(args)
      const command = args.at(-1) ?? ''
      if (command.includes('test -f')) return files['profile.json'] !== undefined ? 'yes\n' : 'no\n'
      if (command.includes('local-profile')) return files['local-profile'] ?? ''
      return ''
    },
  })
  it('a clean app has no profile; one made by the app has its local profile; one made by the bench is said to be', async () => {
    expect(await phoneKept(phone({}))).toMatchObject({ profile: false, provisioned: false, benchPlaced: false })
    expect(await phoneKept(phone({ 'local-profile': 'abc\n' }))).toMatchObject({ profile: true, provisioned: false, localId: 'abc', benchPlaced: false })
    expect(await phoneKept(phone({ 'profile.json': '{}' }))).toMatchObject({ profile: true, provisioned: true, benchPlaced: true })
  })
  it('reads only, as the app, and never writes a profile', async () => {
    const one = phone({})
    await phoneKept(one)
    for (const args of one.asked) {
      expect(args.join(' ')).toContain(`run-as ${APP}`)
      expect(args.join(' ')).not.toMatch(/cat >|tee |> *no_backup|cp |mv /)
    }
  })
})

describe('the fresh world', () => {
  const world = (proxyHost: string) => ({ place: { groupId: GROUP, owner: 'Mina' }, members: { Mina: OWNER }, links: { server: { host: proxyHost } } })
  const desktop = { request: async () => ({}) }
  const server = { host: '10.1.0.4', data: serverData({}), key: '04' + '11'.repeat(64), port: 1 }
  const step = async (_name: string, _seen: string, act: () => Promise<unknown>) => act()
  const cleanPhone = { adb: async (args: string[]) => ((args.at(-1) ?? '').includes('test -f') ? 'no' : '') }

  it("refuses a phone that has a profile already, before anything else", async () => {
    const provisioned = { adb: async (args: string[]) => ((args.at(-1) ?? '').includes('test -f') ? 'yes' : '') }
    const one = world('10.1.0.4')
    await expect(addFresh({ world: one, up: { phone: provisioned }, desktop, server, step })).rejects.toThrow(/already has a Groups profile/)
  })
  it('refuses a server that is not behind a fault proxy on its private address', async () => {
    await expect(addFresh({ world: world('127.0.0.1'), up: { phone: { ...cleanPhone } }, desktop, server, step })).rejects.toThrow(/fault proxy on its private address/)
  })
  it("names what isn't offered yet, exactly those, and they fail rather than answer", async () => {
    const one: Record<string, any> = world('10.1.0.4')
    await addFresh({ world: one, up: { phone: { ...cleanPhone } }, desktop, server, step })
    expect(freshLacking(one).map((line) => line.split(':')[0]).sort()).toEqual(['fresh.contacts', 'fresh.reads', 'fresh.secondLink'])
    await expect(one.fresh.reads()).rejects.toThrow(/not offered yet/)
    await expect(one.fresh.contacts()).rejects.toThrow(/not offered yet/)
    expect(one.fresh.reviewTtlMs).toBe(300_000)
  })
  it('reads join requests and devices from the server, and its fingerprint from the server itself', async () => {
    const one: Record<string, any> = world('10.1.0.4')
    await addFresh({ world: one, up: { phone: { ...cleanPhone } }, desktop, server, step })
    expect(await one.fresh.joinRequests({})).toBe(0)
    expect(await one.fresh.devices()).toBe(0)
    expect(await one.fresh.fingerprint()).toBe(serverFingerprint(server.key))
    expect(one.fresh.host).toBe('10.1.0.4')
  })
  it('approves only one listed request, and only when the phone shows its code', async () => {
    const one: Record<string, any> = world('10.1.0.4')
    let letIn = 0
    const lists = { request: async () => ({ requests: [{ displayName: 'Ana', comparison: '1234AB' }] }), letIn: async () => void letIn++ }
    const phone = { ...cleanPhone, screen: async () => [{ name: 'Your request is waiting' }, { name: '1234 AB' }] }
    await addFresh({ world: one, up: { phone }, desktop: lists, server, step })
    await one.fresh.approve({})
    expect(letIn).toBe(1)
    const other = { ...phone, screen: async () => [{ name: '9999 ZZ' }] }
    const two: Record<string, any> = world('10.1.0.4')
    await addFresh({ world: two, up: { phone: other }, desktop: lists, server, step })
    await expect(two.fresh.approve({})).rejects.toThrow(/doesn't show the code/)
    expect(letIn).toBe(1)
  })
})

/** spec/locators.md's own valid vectors (spec/vectors/locators.tsv at mousse-spaces 9b1c77de): case, CBOR, paste, app link. */
const VECTORS = [
  ['setup', 'a5010202781968747470733a2f2f7465616d2e6578616d706c653a38343433035820444444444444444444444444444444444444444444444444444444444444444404626361066763726561746f72', 'msc2_pQECAngZaHR0cHM6Ly90ZWFtLmV4YW1wbGU6ODQ0MwNYIEREREREREREREREREREREREREREREREREREREREREREBGJjYQZnY3JlYXRvcg', 'mousse://spaces/connect#msc2_pQECAngZaHR0cHM6Ly90ZWFtLmV4YW1wbGU6ODQ0MwNYIEREREREREREREREREREREREREREREREREREREREREREBGJjYQZnY3JlYXRvcg'],
  ['local', 'a60102027668747470733a2f2f3132372e302e302e313a383434330358204444444444444444444444444444444444444444444444444444444444444444046473706b690558205555555555555555555555555555555555555555555555555555555555555555066763726561746f72', 'msc2_pgECAnZodHRwczovLzEyNy4wLjAuMTo4NDQzA1ggREREREREREREREREREREREREREREREREREREREREREQEZHNwa2kFWCBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQZnY3JlYXRvcg', 'mousse://spaces/connect#msc2_pgECAnZodHRwczovLzEyNy4wLjAuMTo4NDQzA1ggREREREREREREREREREREREREREREREREREREREREREQEZHNwa2kFWCBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQZnY3JlYXRvcg'],
  ['standalone', 'a60102026a7374616e64616c6f6e65035011111111111111111111111111111111045022222222222222222222222222222222051b0000018bd01c568006a60102027468747470733a2f2f3139322e3136382e312e31300358204444444444444444444444444444444444444444444444444444444444444444046473706b69055820555555555555555555555555555555555555555555555555555555555555555506646a6f696e', 'msj2_pgECAmpzdGFuZGFsb25lA1ARERERERERERERERERERERBFAiIiIiIiIiIiIiIiIiIiIiBRsAAAGL0BxWgAamAQICdGh0dHBzOi8vMTkyLjE2OC4xLjEwA1ggREREREREREREREREREREREREREREREREREREREREREQEZHNwa2kFWCBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQZkam9pbg', 'mousse://spaces/join#msj2_pgECAmpzdGFuZGFsb25lA1ARERERERERERERERERERERBFAiIiIiIiIiIiIiIiIiIiIiBRsAAAGL0BxWgAamAQICdGh0dHBzOi8vMTkyLjE2OC4xLjEwA1ggREREREREREREREREREREREREREREREREREREREREREQEZHNwa2kFWCBVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVQZkam9pbg'],
  ['managed', 'a5010202676d616e61676564035011111111111111111111111111111111045022222222222222222222222222222222051b0000018bd01c5680', 'msj2_pQECAmdtYW5hZ2VkA1ARERERERERERERERERERERBFAiIiIiIiIiIiIiIiIiIiIiBRsAAAGL0BxWgA', 'mousse://spaces/join#msj2_pQECAmdtYW5hZ2VkA1ARERERERERERERERERERERBFAiIiIiIiIiIiIiIiIiIiIiBRsAAAGL0BxWgA'],
  ['device', 'a401a50102027668747470733a2f2f5b666430303a3a355d3a383434330358204444444444444444444444444444444444444444444444444444444444444444046263610669616464446576696365025011111111111111111111111111111111035033333333333333333333333333333333041b0000018bcfe9fbe0', 'msd2_pAGlAQICdmh0dHBzOi8vW2ZkMDA6OjVdOjg0NDMDWCBERERERERERERERERERERERERERERERERERERERERERARiY2EGaWFkZERldmljZQJQEREREREREREREREREREREQNQMzMzMzMzMzMzMzMzMzMzMwQbAAABi8_p--A', 'mousse://spaces/device#msd2_pAGlAQICdmh0dHBzOi8vW2ZkMDA6OjVdOjg0NDMDWCBERERERERERERERERERERERERERERERERERERERERERARiY2EGaWFkZERldmljZQJQEREREREREREREREREREREQNQMzMzMzMzMzMzMzMzMzMzMwQbAAABi8_p--A'],
]

describe('locators, as spec/locators.md writes them', () => {
  it.each(VECTORS)('reads and writes the %s vector byte for byte, as paste and as app link', (_name, hex, paste, uri) => {
    for (const text of [paste, uri]) {
      const { prefix, map, bytes } = readLocator(text)
      expect(bytes.toString('hex')).toBe(hex)
      expect(writeLocator(prefix, map)).toBe(text)
    }
  })
  it.each(VECTORS.filter(([name]) => name !== 'managed'))('a wrong fingerprint changes only that field of the %s vector', (_name, _hex, paste) => {
    const before = readLocator(paste).map
    const after = readLocator(withWrongFingerprint(paste)).map
    const connection = (map: Map<number, any>) => (map.get(6) === 'creator' ? map : map.get(2) === 'standalone' ? map.get(6) : map.get(1))
    const was = connection(before).get(3) as Buffer
    const now = connection(after).get(3) as Buffer
    expect(now.length).toBe(32)
    expect(now.equals(was)).toBe(false)
    expect(now.every((byte, at) => byte === (was[at] ^ 0xff))).toBe(true)
    connection(after).set(3, was)
    expect(writeLocator('msc2_', after)).toBe(writeLocator('msc2_', before))
  })
  it('refuses what is not a locator, or not unpadded base64url', () => {
    expect(() => readLocator('https://example.com')).toThrow(/not a locator/)
    expect(() => readLocator(VECTORS[0][2] + '=')).toThrow(/base64url/)
  })
})

describe('what a fresh scenario needs, as notOffered reads it', () => {
  it('each link kind needs its own part, and a device approval the device link', () => {
    expect(freshParts([['fresh.open-link', {}], ['fresh.open-link', { kind: 'device' }], ['fresh.open-link', { group: 'second' }], ['fresh.open-link', { fingerprint: 'wrong' }], ['fresh.approve', { kind: 'device' }]]))
      .toEqual(['fresh.link', 'fresh.deviceLink', 'fresh.secondLink', 'fresh.wrongLink', 'fresh.deviceLink'])
  })
  it('a scenario reading what the server served is not offered, one without that check is', () => {
    const world = { fresh: { reads: Object.assign(async () => 0, { lacking: 'no count' }), joinRequests: async () => 0, fingerprint: async () => 'f', devices: async () => 0, link: async () => '' }, phone: { clearData: async () => {}, kept: async () => ({}) } }
    const base = [['fresh.clean-app'], ['fresh.open-link'], ['server.join-requests', { count: 0 }], ['phone.kept', { trusted: 0 }]]
    expect(notOffered({ kind: 'fresh', steps: base }, {}, world)).toEqual([])
    expect(notOffered({ kind: 'fresh', steps: [...base, ['server.reads', { count: 0 }]] }, {}, world)).toEqual(['fresh.reads: no count'])
  })
  it('every action the steps name has its parts', () => {
    expect(Object.keys(FRESH_NEEDS)).toEqual(expect.arrayContaining(['fresh.clean-app', 'phone.kept', 'server.join-requests', 'server.reads', 'impostor.contacts']))
  })
})

describe('losing access after a fresh join, as the server holds it', () => {
  function withMembers(rows: [string, number][]) {
    const data = serverData({ devices: [[OWNER, 0], [OWNER, 1], [OWNER, 0]] })
    const db = new DatabaseSync(join(data, 'spaces', GROUP, 'space.sqlite'))
    db.exec("CREATE TABLE members (id BLOB PRIMARY KEY, display TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)")
    rows.forEach(([name, active], at) => db.prepare("INSERT INTO members VALUES (?, ?, 'member', ?)").run(Buffer.from([at]), name, active))
    db.close()
    return data
  }
  it('a removed member is no longer present; one of the same name who is active is', () => {
    expect(serverMemberPresent(withMembers([['Jo', 0]]), GROUP, 'Jo')).toBe(false)
    expect(serverMemberPresent(withMembers([['Jo', 0], ['Mina', 1]]), GROUP, 'Mina')).toBe(true)
    expect(serverMemberPresent(withMembers([]), GROUP, 'Jo')).toBe(false)
  })
  it("lists only the owner's devices that are not revoked, by the hex ID the desktop shortens", () => {
    expect(serverDeviceIds(withMembers([]), GROUP, OWNER)).toEqual(['00', '02'])
  })
  it('each removal scenario needs its desktop control and the server reading, and the phone its airplane mode', () => {
    for (const [action, part] of [['fresh.remove-member', 'fresh.removeMember'], ['fresh.remove-device', 'fresh.removeDevice'], ['server.member', 'fresh.memberPresent'], ['owner.keeps-access', 'fresh.ownerReads'], ['fresh.phone-offline', 'phone.setAirplane']]) {
      expect((FRESH_NEEDS as Record<string, string[]>)[action]).toContain(part)
    }
    expect(notOffered({ kind: 'fresh', steps: [['fresh.remove-device'], ['owner.keeps-access']] }, {}, { fresh: { deviceLink: async () => '' } })).toEqual(['the bench has no fresh.removeDevice', 'the bench has no fresh.ownerReads'])
  })
})
