import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ABANDONED_GATE_MS, ResourceLifecycleStore } from '../src/mms/lifecycle/ResourceLifecycleStore'
import { PROCESS_INSTANCE_ID } from '../src/mms/queue/processLiveness'

/**
 * Faults the code under test meets: `write` fails a write to an open file descriptor (the gate's owner) with that code,
 * as a full disk does, after `writesBefore` writes that still succeed; `link` fails every hard link with that code, as a file system without hard links does.
 */
const faults = vi.hoisted(() => ({
  write: undefined as string | undefined,
  writesBefore: 0,
  link: undefined as string | undefined,
  /** Fails reading this path with EACCES. */
  unreadable: undefined as string | undefined,
  /** Runs once, just before the next rename: what another process does at that moment. */
  beforeRename: undefined as (() => void) | undefined
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const fail = (code: string, call: string): never => { throw Object.assign(new Error(`${code}: simulated, ${call}`), { code, syscall: call }) }
  const mocked = {
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (faults.write && typeof args[0] === 'number' && faults.writesBefore-- <= 0) fail(faults.write, 'write')
      return actual.writeFileSync(...args)
    },
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      if (faults.unreadable && String(args[0]) === faults.unreadable) fail('EACCES', 'open')
      return actual.readFileSync(...args)
    }) as typeof actual.readFileSync,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      const hook = faults.beforeRename
      faults.beforeRename = undefined
      hook?.()
      return actual.renameSync(...args)
    },
    linkSync: (...args: Parameters<typeof actual.linkSync>) => {
      if (faults.link) fail(faults.link, 'link')
      return actual.linkSync(...args)
    }
  }
  return { ...actual, ...mocked, default: { ...actual, ...mocked } }
})

const dirs: string[] = []
beforeEach(() => { faults.write = undefined; faults.writesBefore = 0; faults.link = undefined; faults.unreadable = undefined; faults.beforeRename = undefined })
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-gate-full-disk-'))
  dirs.push(home)
  const store = new ResourceLifecycleStore({ profileId: 'profile-a', profileHome: home })
  const gateDir = join(home, 'lifecycle', 'gates', 'task')
  return { store, gateDir, gate: join(gateDir, 'gate.lock') }
}

/** A gate file as a writer that failed or died between creating it and writing its owner left it. */
function emptyGate(gate: string, ageMs: number): void {
  mkdirSync(join(gate, '..'), { recursive: true })
  writeFileSync(gate, '')
  const when = new Date(Date.now() - ageMs)
  utimesSync(gate, when, when)
}

describe('a lifecycle gate on a full disk (#3077)', () => {
  it.each([
    ['with hard links (the gate is published whole)', undefined, 0],
    // The temporary file is written; the link fails; then the write of the gate made in place fails.
    ['on a file system without hard links (the gate is made in place)', 'EPERM', 1]
  ])('leaves nothing behind when its owner cannot be written, %s', (_name, link, writesBefore) => {
    const { store, gateDir, gate } = fixture()
    faults.link = link
    faults.writesBefore = writesBefore
    faults.write = 'ENOSPC'
    expect(() => store.withGate('task', () => 'ran')).toThrow(/ENOSPC/)
    expect(existsSync(gate)).toBe(false)
    expect(readdirSync(gateDir)).toEqual([])

    // Once there is room again, the thread takes its gate as before.
    faults.write = undefined
    expect(store.withGate('task', () => 'ran')).toBe('ran')
    expect(readdirSync(gateDir)).toEqual([])
  })

  it('recovers an empty gate a failed or dead writer left, once no writer can still be writing it', () => {
    const { store, gateDir, gate } = fixture()
    emptyGate(gate, ABANDONED_GATE_MS + 1_000)
    expect(store.withGate('task', () => JSON.parse(readFileSync(gate, 'utf8')).pid)).toBe(process.pid)
    expect(readdirSync(gateDir)).toEqual([])
  })

  it('recovers a half-written gate the same way', () => {
    const { store, gate } = fixture()
    emptyGate(gate, ABANDONED_GATE_MS + 1_000)
    writeFileSync(gate, '{"pid":12')
    const when = new Date(Date.now() - ABANDONED_GATE_MS - 1_000)
    utimesSync(gate, when, when)
    expect(store.withGate('task', () => 'ran')).toBe('ran')
    expect(existsSync(gate)).toBe(false)
  })

  it('keeps a full disk as the cause when the write fails after recovering an old gate', () => {
    const { store, gateDir, gate } = fixture()
    emptyGate(gate, ABANDONED_GATE_MS + 1_000)
    // The first try finds the old gate; the disk fills up before the second.
    faults.write = 'ENOSPC'
    faults.writesBefore = 1
    expect(() => store.withGate('task', () => 'ran')).toThrow(/ENOSPC/)
    expect(readdirSync(gateDir)).toEqual([])
  })

  it('keeps an old gate protected when reading it fails: a failed read proves nothing about its owner', () => {
    const { store, gate } = fixture()
    emptyGate(gate, ABANDONED_GATE_MS + 1_000)
    faults.unreadable = gate
    expect(() => store.withGate('task', () => 'ran')).toThrow('requires recovery')
    expect(existsSync(gate)).toBe(true)
  })

  it('leaves the gate to the first of two processes recovering the same abandoned gate', () => {
    const { store, gateDir, gate } = fixture()
    emptyGate(gate, ABANDONED_GATE_MS + 1_000)
    const other = { pid: process.pid, processInstanceId: PROCESS_INSTANCE_ID, token: 'other-recoverer' }
    // Another process recovers it first, between this one's checks and its move, and holds the gate. Its gate is
    // written before the old one goes, so it is a new file even where the file system reuses a freed inode at once.
    faults.beforeRename = () => {
      writeFileSync(`${gate}.other`, JSON.stringify(other))
      renameSync(`${gate}.other`, gate)
    }
    const held = lstatSync(gate).ino
    expect(() => store.withGate('task', () => 'ran')).toThrow('requires recovery')
    expect(JSON.parse(readFileSync(gate, 'utf8'))).toEqual(other)
    expect(lstatSync(gate).ino).not.toBe(held)
    expect(readdirSync(gateDir)).toEqual(['gate.lock'])
  })

  it('keeps a recent unreadable gate protected: its writer may still be writing it', () => {
    const { store, gate } = fixture()
    emptyGate(gate, 0)
    expect(() => store.withGate('task', () => 'ran')).toThrow('requires recovery')
    expect(existsSync(gate)).toBe(true)
    expect(readFileSync(gate, 'utf8')).toBe('')
  })
})
