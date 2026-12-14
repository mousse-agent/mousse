import { createPrivateKey, createPublicKey } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COMPUTER_IDENTITY_FILE,
  ComputerIdentity,
  computerIdOf
} from '../../src/mms/identity/computer'
import { NetService } from '../../src/mms/net/NetService'
import { NetDatabase } from '../../src/mms/net/store/database'
import type { NetStatus } from '../../src/shared/net/local'
import vectors from '../../test-vectors/computer-id.json'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

function profile(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'computer-identity-')))
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/** A fresh `net.db` connection and identity over the profile, as a daemon start opens them. */
function open(profileDir: string): { identity: ComputerIdentity; db: NetDatabase } {
  const db = new NetDatabase({ profileDir })
  cleanup.push(() => db.close())
  return { identity: new ComputerIdentity({ profileDir }), db }
}

function recorded(db: NetDatabase): unknown {
  const table = db.database
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='net_computer_identity'")
    .get()
  return table ? db.database.prepare('SELECT computer FROM net_computer_identity').get()?.computer : undefined
}

/** A key file holding the key of an RFC 8032 seed, as `computer.ts` writes one. */
function keyFile(seedHex: string): string {
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seedHex, 'hex')]),
    format: 'der',
    type: 'pkcs8'
  })
  const publicKey = Buffer.from(String(createPublicKey(privateKey).export({ format: 'jwk' }).x), 'base64url')
  return JSON.stringify({
    v: 1,
    publicKey: publicKey.toString('base64url'),
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url')
  })
}

async function statusAfterStart(profileDir: string): Promise<NetStatus> {
  const net = new NetService({ profileDir })
  cleanup.push(() => net.shutdown())
  await net.start()
  return net.request('net.status', {}) as NetStatus
}

async function initialised(profileDir: string): Promise<NetStatus> {
  const net = new NetService({ profileDir })
  const status = (await net.request('net.init', { name: 'this computer' })) as NetStatus
  await net.shutdown()
  return status
}

describe('computer id derivation', () => {
  it.each(vectors.cases)('$name derives its vector id', ({ publicKey, computer }) => {
    expect(computerIdOf(Buffer.from(publicKey, 'hex'))).toBe(computer)
  })

  it('loads a stored fixed key under its vector id and records it', () => {
    const dir = profile()
    const vector = vectors.cases[0]!
    writeFileSync(join(dir, COMPUTER_IDENTITY_FILE), keyFile(vector.seed!))
    const { identity, db } = open(dir)
    expect(identity.load()).toEqual({ state: 'ready', computer: vector.computer })
    expect(recorded(db)).toBe(vector.computer)
  })
})

describe('with networking off', () => {
  it('makes the id at startup with no network storage, and records it once the storage opens', async () => {
    const dir = profile()
    const identity = new ComputerIdentity({ profileDir: dir })
    const id = identity.id()
    expect(id).toMatch(/^cmp_[0-9a-hjkmnp-tv-z]{26}$/)
    expect(existsSync(join(dir, 'net'))).toBe(false)
    // A service whose networking was never switched on still answers with the same id.
    const off = new NetService({ profileDir: dir, computer: identity })
    cleanup.push(() => off.shutdown())
    await off.start()
    expect((off.request('net.status', {}) as NetStatus).computer).toBe(id)
    expect(existsSync(join(dir, 'net'))).toBe(false)
    await off.shutdown()
    // Switching networking on makes `net.db`, and the id made earlier is recorded there.
    const on = await initialised(dir)
    expect(on.computer).toBe(id)
    const db = new NetDatabase({ profileDir: dir })
    cleanup.push(() => db.close())
    expect(recorded(db)).toBe(id)
  })
})

describe('net.status.computer', () => {
  it('keeps the same id across restarts, in an owner-only file', async () => {
    const dir = profile()
    const first = await initialised(dir)
    expect(first.computer).toMatch(/^cmp_[0-9a-hjkmnp-tv-z]{26}$/)
    const again = await statusAfterStart(dir)
    expect(again.computer).toBe(first.computer)
    expect(again.computerIdentity).toBeUndefined()
    if (process.platform !== 'win32')
      expect(statSync(join(dir, COMPUTER_IDENTITY_FILE)).mode & 0o777).toBe(0o600)
  })

  it('keeps the id when a lost keychain sets the network storage aside', async () => {
    const dir = profile()
    const first = await initialised(dir)
    // What `setAsideKeychainNetwork` does when the keychain lost the network keys: the whole `net/` folder, with its
    // database and the recorded id, goes aside and a new network identity (and endpoint) is made.
    renameSync(join(dir, 'net'), join(dir, `net.keychain-${Date.now()}`))
    const after = await initialised(dir)
    expect(after.self?.node).not.toBe(first.self?.node)
    expect(after.computer).toBe(first.computer)
  })

  it('reports the recorded id as missing when the key file is gone, and makes no key', async () => {
    const dir = profile()
    const first = await initialised(dir)
    unlinkSync(join(dir, COMPUTER_IDENTITY_FILE))
    const status = await statusAfterStart(dir)
    expect(status).toMatchObject({ computer: first.computer, computerIdentity: 'missing' })
    expect(existsSync(join(dir, COMPUTER_IDENTITY_FILE))).toBe(false)
  })
})

describe('a key file that cannot be used', () => {
  const vector = vectors.cases[0]!
  const other = vectors.cases[1]!
  const stored = JSON.parse(keyFile(vector.seed!)) as Record<string, unknown>
  // Each row: what the file holds when the next start reads it, and why it is refused.
  const rows: Array<{ name: string; bytes: string; reason: 'unreadable' | 'mismatch' }> = [
    { name: 'empty', bytes: '', reason: 'unreadable' },
    { name: 'cut short', bytes: keyFile(vector.seed!).slice(0, 40), reason: 'unreadable' },
    { name: 'another format version', bytes: JSON.stringify({ ...stored, v: 2 }), reason: 'unreadable' },
    {
      name: 'a public key that is not the private key’s',
      bytes: JSON.stringify({ ...stored, publicKey: Buffer.from(other.publicKey, 'hex').toString('base64url') }),
      reason: 'unreadable'
    },
    { name: 'a valid key for another id', bytes: keyFile(other.seed!), reason: 'mismatch' }
  ]

  it.each(rows)('$name: missing with the recorded id, file untouched', ({ bytes, reason }) => {
    const dir = profile()
    writeFileSync(join(dir, COMPUTER_IDENTITY_FILE), keyFile(vector.seed!))
    expect(open(dir).identity.load()).toMatchObject({ state: 'ready', computer: vector.computer })
    writeFileSync(join(dir, COMPUTER_IDENTITY_FILE), bytes)
    const { identity, db } = open(dir)
    expect(identity.load()).toEqual({ state: 'missing', recorded: vector.computer, reason })
    expect(readFileSync(join(dir, COMPUTER_IDENTITY_FILE), 'utf8')).toBe(bytes)
    expect(recorded(db)).toBe(vector.computer)
  })

  it('a corrupt file with nothing recorded is still never replaced', () => {
    const dir = profile()
    writeFileSync(join(dir, COMPUTER_IDENTITY_FILE), '{')
    const { identity, db } = open(dir)
    expect(identity.load()).toEqual({ state: 'missing', recorded: null, reason: 'unreadable' })
    expect(readFileSync(join(dir, COMPUTER_IDENTITY_FILE), 'utf8')).toBe('{')
    expect(recorded(db)).toBeUndefined()
  })
})

describe('reset', () => {
  it('makes a new key, records its id, and the next start loads it', () => {
    const dir = profile()
    const first = open(dir).identity.load()
    unlinkSync(join(dir, COMPUTER_IDENTITY_FILE))
    const { identity, db } = open(dir)
    expect(identity.load()).toMatchObject({ state: 'missing', reason: 'absent' })
    const fresh = identity.reset()
    expect(fresh.computer).not.toBe(first.state === 'ready' ? first.computer : undefined)
    expect(identity.load()).toEqual(fresh)
    expect(recorded(db)).toBe(fresh.computer)
    expect(open(dir).identity.load()).toEqual(fresh)
    if (process.platform !== 'win32')
      expect(statSync(join(dir, COMPUTER_IDENTITY_FILE)).mode & 0o777).toBe(0o600)
  })
})
