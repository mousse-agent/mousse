// The secret store on Windows over restarts: a save must not take away access to what an earlier run stored, and a store
// an older Mousse left unreadable comes back. Real access lists on a temporary profile; every value is a dummy.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const EVERYONE = '*S-1-1-0'
/** From System32: Git Bash puts its own whoami first on the PATH. */
const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const icacls = (...args: string[]): string => execFileSync(join(system32, 'icacls.exe'), args, { encoding: 'utf8' })
const sid = (): string => /"(S-1-[\d-]+)"/.exec(execFileSync(join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }))![1]
const openTo = (path: string, sid: string): boolean => icacls(path, '/findsid', sid).includes(path)

/** An administrator's Git Bash turns on the backup privilege, which reads any file whatever its access list says. */
const readsAnything = (): boolean => {
  const folder = mkdtempSync(join(tmpdir(), 'mousse-store-probe-'))
  const file = join(folder, 'closed')
  try {
    writeFileSync(file, '')
    icacls(file, '/inheritance:r', '/Q')
    readFileSync(file)
    return true
  } catch {
    return false
  } finally {
    icacls(file, '/reset', '/Q')
    rmSync(folder, { recursive: true, force: true })
  }
}
const refusesReads = process.platform === 'win32' && !readsAnything()
if (process.platform === 'win32' && !refusesReads) console.warn('Reads are never refused in this shell: run this file from PowerShell to check that a closed store is repaired.')

describe.runIf(process.platform === 'win32')('the secret store over restarts on Windows', () => {
  let home: string
  let secrets: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mousse-store-access-'))
    secrets = join(home, 'secrets')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    try { icacls(join(home, '*'), '/reset', '/T', '/L', '/Q') } catch { /* rmSync reports what is left */ }
    rmSync(home, { recursive: true, force: true })
  })

  /** A daemon that just started: nothing is remembered about which folders were made private. */
  const start = async () => {
    vi.resetModules()
    const { SecretVault } = await import('../../src/mms/secrets/SecretVault')
    const { SecretRequests } = await import('../../src/mms/secrets/SecretRequests')
    const vault = new SecretVault({ profileRoot: home, threadAlive: () => true })
    const requests = new SecretRequests(vault)
    return {
      vault,
      /** Fills in a thread's secret card with "Save in Settings". */
      card: (name: string, value: string) => {
        void requests.request('t1', { label: name, reason: 'x', name })
        requests.answer('t1', requests.list('t1')[0].requestId, value, 'saved')
      }
    }
  }
  /** What ensurePrivateDirectory ran before the fix, on a folder that already held files. */
  const damage = () => {
    icacls(secrets, '/inheritance:r', '/grant:r', `*${sid()}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '/T', '/Q')
    expect(() => readFileSync(join(secrets, 'refs.json'))).toThrow(/EPERM|EACCES/)
  }

  it('keeps every secret when more are saved after a restart, from a card and in Settings', async () => {
    ;(await start()).card('FIRST_KEY', 'dummy-first')
    ;(await start()).card('SECOND_KEY', 'dummy-second')
    ;(await start()).vault.setKey('THIRD_KEY', 'dummy-third')
    const { vault } = await start()
    expect(['FIRST_KEY', 'SECOND_KEY', 'THIRD_KEY'].map((name) => vault.value(name))).toEqual(['dummy-first', 'dummy-second', 'dummy-third'])
    expect(vault.list().map(({ name, keep }) => [name, keep])).toEqual([['FIRST_KEY', 'saved'], ['SECOND_KEY', 'saved'], ['THIRD_KEY', 'key']])
    expect(vault.usableIn('FIRST_KEY', 't1')).toBe(true)
    // Read from the access lists too, which a shell that reads any file cannot hide.
    for (const file of ['refs.json', 'meta.json']) expect(openTo(join(secrets, file), `*${sid()}`)).toBe(true)
  })

  it.runIf(refusesReads)('reads a store an older Mousse left unreadable, before anything is saved, and saves into it', async () => {
    ;(await start()).card('FIRST_KEY', 'dummy-first')
    damage()
    const { vault, card } = await start()
    expect(vault.value('FIRST_KEY')).toBe('dummy-first')
    expect(vault.list()).toMatchObject([{ name: 'FIRST_KEY', keep: 'saved', threadId: 't1' }])
    card('SECOND_KEY', 'dummy-second')
    expect((await start()).vault.value('FIRST_KEY')).toBe('dummy-first')
  })

  it.runIf(refusesReads)('refuses to save while access cannot be repaired, keeps the stored bytes, and works once it can', async () => {
    ;(await start()).card('FIRST_KEY', 'dummy-first')
    const before = readFileSync(join(secrets, 'refs.json'))
    damage()
    const windows = process.env.SystemRoot
    vi.stubEnv('SystemRoot', join(home, 'no-windows'))
    const held = await start()
    expect(() => held.card('SECOND_KEY', 'dummy-second')).toThrow()
    vi.stubEnv('SystemRoot', windows)
    // The same daemon, on the person's next try.
    held.vault.setKey('SECOND_KEY', 'dummy-second')
    expect(held.vault.value('FIRST_KEY')).toBe(JSON.parse(before.toString()).FIRST_KEY)
    expect(held.vault.value('SECOND_KEY')).toBe('dummy-second')
  })

  it('takes other accounts off files already inside, and leaves what a link points to alone', async () => {
    const outside = join(home, 'outside')
    for (const folder of [outside, join(secrets, 'bound')]) mkdirSync(folder, { recursive: true })
    const inside = [join(secrets, 'refs.json'), join(secrets, 'bound', 'KEY')]
    for (const path of [...inside, join(outside, 'theirs.txt')]) {
      writeFileSync(path, '{}')
      icacls(path, '/grant', `${EVERYONE}:R`)
      expect(openTo(path, EVERYONE)).toBe(true)
    }
    symlinkSync(outside, join(secrets, 'link'), 'junction')
    ;(await start()).vault.setKey('FIRST_KEY', 'dummy-first')
    for (const path of inside) expect(openTo(path, EVERYONE)).toBe(false)
    expect(openTo(join(outside, 'theirs.txt'), EVERYONE)).toBe(true)
  })
})
