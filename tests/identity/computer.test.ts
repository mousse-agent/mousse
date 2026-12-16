import { createPrivateKey, createPublicKey } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// `beforeKeyMade` runs once, inside the next key generation: a second start racing this one (R2).
// `madePrivate` lists each folder made private, and whether the key file was already there (R3).
const hooks = vi.hoisted(() => ({
  beforeKeyMade: undefined as (() => void) | undefined,
  madePrivate: [] as Array<{ directory: string; keyThere: boolean }>
}))
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>()
  const generateKeyPairSync = ((...args: Parameters<typeof actual.generateKeyPairSync>) => {
    const hook = hooks.beforeKeyMade
    hooks.beforeKeyMade = undefined
    hook?.()
    return actual.generateKeyPairSync(...args)
  }) as typeof actual.generateKeyPairSync
  return { ...actual, default: { ...actual, generateKeyPairSync }, generateKeyPairSync }
})
vi.mock('../../src/mms/data/privateAcl', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/mms/data/privateAcl')>()
  return {
    ...actual,
    ensurePrivateDirectory: (directory: string) => {
      hooks.madePrivate.push({ directory, keyThere: existsSync(join(directory, 'key.json')) })
      actual.ensurePrivateDirectory(directory)
    }
  }
})

import {
  COMPUTER_IDENTITY_FILE,
  COMPUTER_IDENTITY_STAGED_FILE,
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

function writeKey(dir: string, bytes: string): void {
  mkdirSync(dirname(join(dir, COMPUTER_IDENTITY_FILE)), { recursive: true })
  writeFileSync(join(dir, COMPUTER_IDENTITY_FILE), bytes)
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
    writeKey(dir, keyFile(vector.seed!))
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

  it('a deleted key file is lost: a status read only says so, and recover makes a new id, kept by the next start', async () => {
    const dir = profile()
    const first = await initialised(dir)
    unlinkSync(join(dir, COMPUTER_IDENTITY_FILE))
    // Reading never replaces a key (R4): only the engine's start does, with the endpoint.
    expect(await statusAfterStart(dir)).toMatchObject({ computer: first.computer, computerIdentity: 'missing' })
    expect(existsSync(join(dir, COMPUTER_IDENTITY_FILE))).toBe(false)
    const { identity, db } = open(dir)
    expect(identity.lost()).toBe(true)
    const fresh = identity.recover()
    expect(fresh.computer).not.toBe(first.computer)
    expect(recorded(db)).toBe(fresh.computer)
    expect((await statusAfterStart(dir)).computer).toBe(fresh.computer)
  })

  it('The computer reset (net.computer.reset) makes a new id from the missing state, recorded for the next start', async () => {
    const dir = profile()
    const first = await initialised(dir)
    // A key file that does not open now (a disk failing): the missing state, never a replacement.
    const failing = new ComputerIdentity({
      profileDir: dir,
      readFile: (file) => {
        if (file.endsWith('key.json')) throw Object.assign(new Error('i/o error'), { code: 'EIO' })
        return readFileSync(file, 'utf8')
      }
    })
    const net = new NetService({ profileDir: dir, computer: failing })
    cleanup.push(() => net.shutdown())
    await net.start()
    expect((net.request('net.status', {}) as NetStatus).computerIdentity).toBe('missing')
    const after = (await net.request('net.computer.reset', {})) as NetStatus
    expect(after.computer).toMatch(/^cmp_/)
    expect(after.computer).not.toBe(first.computer)
    expect(after.computerIdentity).toBeUndefined()
    await net.shutdown()
    expect(await statusAfterStart(dir)).toMatchObject({ computer: after.computer })
    expect((await statusAfterStart(dir)).computerIdentity).toBeUndefined()
  })
})

describe('a key file that cannot be used', () => {
  const vector = vectors.cases[0]!
  const other = vectors.cases[1]!
  const stored = JSON.parse(keyFile(vector.seed!)) as Record<string, unknown>
  // Each row: what the file holds when the next start reads it. Each is a lost key.
  const rows: Array<{ name: string; bytes: string }> = [
    { name: 'empty', bytes: '' },
    { name: 'cut short', bytes: keyFile(vector.seed!).slice(0, 40) },
    { name: 'another format version', bytes: JSON.stringify({ ...stored, v: 2 }) },
    {
      name: 'a public key that is not the private key’s',
      bytes: JSON.stringify({ ...stored, publicKey: Buffer.from(other.publicKey, 'hex').toString('base64url') })
    },
    { name: 'a valid key for another id (mismatched)', bytes: keyFile(other.seed!) }
  ]
  const lostFiles = (dir: string) =>
    readdirSync(join(dir, 'computer-identity')).filter((name) => /^key\.lost-[\d-]+\.json$/.test(name))

  it.each(rows)('$name: lost; recover sets it aside and a new key and id take its place', ({ bytes }) => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.load()).toMatchObject({ state: 'ready', computer: vector.computer })
    writeKey(dir, bytes)
    const { identity, db } = open(dir)
    expect(identity.load()).toMatchObject({ state: 'missing', recorded: vector.computer })
    expect(identity.lost()).toBe(true)
    // Loading changed nothing.
    expect(readFileSync(join(dir, COMPUTER_IDENTITY_FILE), 'utf8')).toBe(bytes)
    expect(recorded(db)).toBe(vector.computer)
    const computer = identity.recover().computer
    expect(computer).not.toBe(vector.computer)
    expect(computer).not.toBe(other.computer)
    expect(recorded(db)).toBe(computer)
    // The lost file is kept beside the new one.
    const [lost] = lostFiles(dir)
    expect(readFileSync(join(dir, 'computer-identity', lost!), 'utf8')).toBe(bytes)
    expect(open(dir).identity.id()).toBe(computer)
  })

  it('a corrupt file with nothing recorded is lost too, and recover sets it aside', () => {
    const dir = profile()
    writeKey(dir, '{')
    const { identity, db } = open(dir)
    expect(identity.load()).toEqual({ state: 'missing', recorded: null, reason: 'unreadable' })
    const fresh = identity.recover()
    expect(recorded(db)).toBe(fresh.computer)
    expect(lostFiles(dir)).toHaveLength(1)
  })

  it('a file read as no key once, then as the key (another start was writing it), keeps its id', () => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.id()).toBe(vector.computer)
    let reads = 0
    const identity = new ComputerIdentity({
      profileDir: dir,
      readFile: (file) => (file.endsWith('key.json') && reads++ === 0 ? '{"v":1,' : readFileSync(file, 'utf8'))
    })
    expect(identity.load()).toEqual({ state: 'ready', computer: vector.computer })
    expect(lostFiles(dir)).toEqual([])
  })

  it('a file moved away for a moment (a backup restore) and put back keeps its id (R2)', () => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.id()).toBe(vector.computer)
    let reads = 0
    const identity = new ComputerIdentity({
      profileDir: dir,
      readFile: (file) => {
        if (file.endsWith('key.json') && reads++ === 0) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return readFileSync(file, 'utf8')
      }
    })
    expect(identity.load()).toEqual({ state: 'ready', computer: vector.computer })
    expect(lostFiles(dir)).toEqual([])
  })

  it('recover keeps a key with the recorded id that came back since it was found lost (R2)', () => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.id()).toBe(vector.computer)
    const key = join(dir, COMPUTER_IDENTITY_FILE)
    renameSync(key, `${key}.away`)
    const { identity } = open(dir)
    expect(identity.lost()).toBe(true)
    renameSync(`${key}.away`, key)
    expect(identity.recover()).toEqual({ state: 'ready', computer: vector.computer })
    expect(lostFiles(dir)).toEqual([])
  })

  it('a new key never writes over a key file that appears while it is made: that file is set aside, kept (R2)', () => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.id()).toBe(vector.computer)
    unlinkSync(join(dir, COMPUTER_IDENTITY_FILE))
    const { identity } = open(dir)
    expect(identity.lost()).toBe(true)
    // A restore puts a key back while the new one is being made.
    hooks.beforeKeyMade = () => writeKey(dir, keyFile(other.seed!))
    const fresh = identity.recover()
    expect(fresh.computer).not.toBe(other.computer)
    const kept = readdirSync(join(dir, 'computer-identity')).filter((name) => /^key\.lost-/.test(name))
    expect(kept.map((name) => readFileSync(join(dir, 'computer-identity', name), 'utf8'))).toEqual([keyFile(other.seed!)])
  })

  it('a file that fails to open for a moment is read again and keeps its id', () => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.id()).toBe(vector.computer)
    let reads = 0
    const identity = new ComputerIdentity({
      profileDir: dir,
      readFile: (file) => {
        if (file.endsWith('key.json') && reads++ < 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return readFileSync(file, 'utf8')
      }
    })
    expect(identity.load()).toEqual({ state: 'ready', computer: vector.computer })
    expect(lostFiles(dir)).toEqual([])
  })

  it('a file that keeps failing to open is not lost: never replaced, and a later read that finds it damaged changes nothing either (R4)', () => {
    const dir = profile()
    writeKey(dir, keyFile(vector.seed!))
    expect(open(dir).identity.id()).toBe(vector.computer)
    let failing = true
    const identity = new ComputerIdentity({
      profileDir: dir,
      readFile: (file) => {
        if (failing && file.endsWith('key.json')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
        return readFileSync(file, 'utf8')
      }
    })
    expect(identity.load()).toEqual({ state: 'missing', recorded: vector.computer, reason: 'failed' })
    expect(identity.lost()).toBe(false)
    expect(() => identity.recover()).toThrow(/did not open/)
    expect(readFileSync(join(dir, COMPUTER_IDENTITY_FILE), 'utf8')).toBe(keyFile(vector.seed!))
    // Later the file opens but is damaged: reads say missing, and nothing is replaced until the engine's start.
    failing = false
    writeKey(dir, '{')
    expect(identity.id()).toBeNull()
    expect(identity.load()).toMatchObject({ state: 'missing' })
    expect(lostFiles(dir)).toEqual([])
    expect(recorded(open(dir).db)).toBe(vector.computer)
  })
})

describe('reset', () => {
  it('makes a new key, records its id, and the next start loads it', () => {
    const dir = profile()
    const first = open(dir).identity.load()
    const { identity, db } = open(dir)
    const fresh = identity.reset()
    expect(fresh.computer).not.toBe(first.state === 'ready' ? first.computer : undefined)
    expect(identity.load()).toEqual(fresh)
    expect(recorded(db)).toBe(fresh.computer)
    expect(open(dir).identity.load()).toEqual(fresh)
    if (process.platform !== 'win32')
      expect(statSync(join(dir, COMPUTER_IDENTITY_FILE)).mode & 0o777).toBe(0o600)
  })

  // A reset is three steps: stage the new key, record its id, move the staged key into place. A stop at each step.
  const seed = vectors.cases[1]!
  const stage = (dir: string) => writeFileSync(join(dir, COMPUTER_IDENTITY_STAGED_FILE), keyFile(seed.seed!))

  it('a record that fails leaves the old key and id as they were, and no staged key', () => {
    const dir = profile()
    const { identity } = open(dir)
    const before = identity.id()
    const failing = new ComputerIdentity({
      profileDir: dir,
      record: { read: () => before, write: () => { throw new Error('database is locked') } }
    })
    expect(failing.id()).toBe(before)
    expect(() => failing.reset()).toThrow(/locked/)
    expect(existsSync(join(dir, COMPUTER_IDENTITY_STAGED_FILE))).toBe(false)
    expect(open(dir).identity.id()).toBe(before)
  })

  it('stopped after staging the new key, before its record: the next start keeps the old key and drops the staged one', () => {
    const dir = profile()
    const before = open(dir).identity.id()
    stage(dir)
    expect(open(dir).identity.load()).toEqual({ state: 'ready', computer: before })
    expect(existsSync(join(dir, COMPUTER_IDENTITY_STAGED_FILE))).toBe(false)
  })

  it('stopped after recording the new id, before the move: the next start finishes the reset with the staged key', () => {
    const dir = profile()
    const first = open(dir)
    first.identity.load()
    const db = first.db
    stage(dir)
    db.database.prepare('UPDATE net_computer_identity SET computer=?').run(seed.computer)
    const { identity } = open(dir)
    expect(identity.load()).toEqual({ state: 'ready', computer: seed.computer })
    expect(existsSync(join(dir, COMPUTER_IDENTITY_STAGED_FILE))).toBe(false)
    expect(open(dir).identity.id()).toBe(seed.computer)
  })

  it('a retry after the record committed finishes that reset instead of making a third key', () => {
    const dir = profile()
    const first = open(dir)
    first.identity.load()
    stage(dir)
    first.db.database.prepare('UPDATE net_computer_identity SET computer=?').run(seed.computer)
    expect(new ComputerIdentity({ profileDir: dir }).reset()).toEqual({ state: 'ready', computer: seed.computer })
    expect(existsSync(join(dir, COMPUTER_IDENTITY_STAGED_FILE))).toBe(false)
    expect(open(dir).identity.id()).toBe(seed.computer)
  })

  it('a reset that cannot be saved answers identity_unsaved, which the dialog can say, not an unnamed error', async () => {
    const dir = profile()
    const identity = new ComputerIdentity({ profileDir: dir, record: { read: () => null, write: () => { throw new Error('database is locked') } } })
    const net = new NetService({ profileDir: dir, computer: identity })
    cleanup.push(() => net.shutdown())
    await expect(Promise.resolve().then(() => net.request('net.computer.reset', {}))).rejects.toMatchObject({ code: 'identity_unsaved' })
  })

  it('tells its listeners the new id, so live sessions start again', () => {
    const dir = profile()
    const { identity } = open(dir)
    const heard: string[] = []
    identity.onReset((computer) => void heard.push(computer))
    const fresh = identity.reset()
    expect(heard).toEqual([fresh.computer])
  })
})

describe('review fixes', () => {
  it('records the id in the database that replaced the startup one after keychain recovery (R1)', async () => {
    const dir = profile()
    await initialised(dir)
    // Startup loads the key while the old `net.db` still records its id.
    const identity = new ComputerIdentity({ profileDir: dir })
    const id = identity.id()
    expect(id).not.toBeNull()
    // Then the network storage opens after keychain recovery set `net/` aside, with a new database.
    renameSync(join(dir, 'net'), join(dir, `net.keychain-${Date.now()}`))
    const net = new NetService({ profileDir: dir, computer: identity })
    await net.request('net.init', { name: 'after recovery' })
    await net.shutdown()
    const { db } = open(dir)
    expect(recorded(db)).toBe(id)
    // So a later start with the key file gone knows it lost a key, and its replacement is recorded there.
    unlinkSync(join(dir, COMPUTER_IDENTITY_FILE))
    const later = new ComputerIdentity({ profileDir: dir })
    expect(later.load()).toEqual({ state: 'missing', recorded: id, reason: 'absent' })
    const replaced = later.recover().computer
    expect(replaced).not.toBe(id)
    expect(recorded(open(dir).db)).toBe(replaced)
  })

  it('two starts that both find no key end with one key and one id (R2)', () => {
    const dir = profile()
    const first = new ComputerIdentity({ profileDir: dir })
    const second = new ComputerIdentity({ profileDir: dir })
    let firstId: string | null = null
    // The second start has read "no key" and is making one when the first start writes its own.
    hooks.beforeKeyMade = () => {
      firstId = first.id()
    }
    const secondId = second.id()
    expect(firstId).toMatch(/^cmp_/)
    expect(secondId).toBe(firstId)
    expect(new ComputerIdentity({ profileDir: dir }).id()).toBe(firstId)
    expect(readdirSync(dirname(join(dir, COMPUTER_IDENTITY_FILE)))).toEqual(['key.json'])
  })

  it('makes the key folder private before the key is written in it (R3)', () => {
    const dir = profile()
    hooks.madePrivate.length = 0
    new ComputerIdentity({ profileDir: dir }).load()
    expect(hooks.madePrivate).toEqual([{ directory: dirname(join(dir, COMPUTER_IDENTITY_FILE)), keyThere: false }])
  })

  it('never writes its id through a net folder that links to another profile (R4)', () => {
    const other = profile()
    const { db } = open(other)
    const dir = profile()
    symlinkSync(join(other, 'net'), join(dir, 'net'), 'dir')
    expect(() => new ComputerIdentity({ profileDir: dir }).load()).toThrow(/symlink/)
    expect(recorded(db)).toBeUndefined()
  })
})
