// The bench's side of a fresh phone joining a private server (scripts/groups-bench/joint-fresh.mjs), against made-up
// parts only: the address it picks, what it reads from a server's own database, what it reads from a phone, and that what
// it can't do yet is "not offered", never an empty answer that a scenario could pass on.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { __test, addFresh, APP, freshLacking, phoneKept, privateAddress, serverDevices, serverJoinRequests, TRUSTED_SQL } from '../scripts/groups-bench/joint-fresh.mjs'

const folder = () => {
  const made = mkdtempSync(join(process.env.GROUPS_BENCH_TEST_TMP ?? tmpdir(), 'joint-fresh-'))
  onTestFinished(() => rmSync(made, { recursive: true, force: true }))
  return made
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
  const server = { host: '10.1.0.4', data: serverData({}), spki: 'f1', port: 1 }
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
  it("names what isn't offered yet, and those parts fail rather than answer", async () => {
    const one: Record<string, any> = world('10.1.0.4')
    const phone: Record<string, any> = { ...cleanPhone }
    await addFresh({ world: one, up: { phone }, desktop, server, step })
    const missing = freshLacking(one).join('\n')
    for (const part of ['deviceLink', 'secondLink', 'wrongLink', 'reads']) expect(missing).toContain(`fresh.${part}:`)
    await expect(one.fresh.reads()).rejects.toThrow(/not offered yet/)
    await expect(one.fresh.link({ kind: 'device' })).rejects.toThrow(/not offered yet/)
    expect(one.fresh.reviewTtlMs).toBeUndefined()
    if (TRUSTED_SQL === null) expect(phone.kept.lacking).toMatch(/which servers the phone trusts/)
  })
  it('reads join requests and devices from the server, and its fingerprint from the server itself', async () => {
    const one: Record<string, any> = world('10.1.0.4')
    await addFresh({ world: one, up: { phone: { ...cleanPhone } }, desktop, server, step })
    expect(await one.fresh.joinRequests({})).toBe(0)
    expect(await one.fresh.devices()).toBe(0)
    expect(await one.fresh.fingerprint()).toBe('f1')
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
