/**
 * Linux keyring pinning (`src/mms/providers/passwordStore.ts`): the keyring a vault operation worked through is
 * recorded beside the vault, and every later Mousse process asks for it before Electron is ready, so a service
 * started with only part of the desktop's variables (no `KDE_SESSION_VERSION`, say) still opens the network key.
 *
 * What is recorded, as rows: the backend Electron reports × what was recorded before × whether the operation was a
 * decryption (proves saved secrets read through it) or an encryption (a new secret only).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { configureElectronContext } from '../src/cli/electronContext'
import { PASSWORD_STORE_FILE, readPasswordStore, rememberPasswordStore, usePasswordStore } from '../src/mms/providers/passwordStore'
import { resetKeyringRecorded, safeStorageCodec } from '../src/mms/providers/secretCodec'

let userData: string
beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'password-store-'))
  resetKeyringRecorded()
})
afterEach(() => rmSync(userData, { recursive: true, force: true }))

const record = (store: string) => writeFileSync(join(userData, PASSWORD_STORE_FILE), JSON.stringify({ store }))

function commandLine(given: Record<string, string> = {}) {
  const switches = new Map(Object.entries(given))
  return {
    switches,
    hasSwitch: (name: string) => switches.has(name),
    appendSwitch: (name: string, value = '') => void switches.set(name, value),
    getSwitchValue: (name: string) => switches.get(name) ?? ''
  }
}

describe('which keyring is recorded', () => {
  const rows: Array<{ backend: string; before?: string; proof: 'decrypted' | 'encrypted'; after: string | undefined }> = [
    { backend: 'kwallet6', proof: 'decrypted', after: 'kwallet6' },
    { backend: 'kwallet5', proof: 'decrypted', after: 'kwallet5' },
    { backend: 'kwallet', proof: 'decrypted', after: 'kwallet' },
    { backend: 'gnome_libsecret', proof: 'encrypted', after: 'gnome-libsecret' },
    // No keyring: nothing to pin.
    { backend: 'basic_text', proof: 'decrypted', after: undefined },
    { backend: 'unknown', proof: 'decrypted', after: undefined },
    // An encryption does not replace a keyring that saved secrets before it.
    { backend: 'kwallet', before: 'kwallet6', proof: 'encrypted', after: 'kwallet6' },
    // A decryption proves the saved secrets read through this one.
    { backend: 'gnome_libsecret', before: 'kwallet6', proof: 'decrypted', after: 'gnome-libsecret' },
    // A record nobody knows is no record.
    { backend: 'kwallet6', before: 'not-a-store', proof: 'encrypted', after: 'kwallet6' }
  ]
  it.each(rows)('$backend after $before, $proof → $after', ({ backend, before, proof, after }) => {
    if (before) record(before)
    rememberPasswordStore(backend, userData, proof)
    expect(readPasswordStore(userData)).toBe(after)
  })
})

describe('a later start asks for the recorded keyring', () => {
  it('appends --password-store on Linux', () => {
    record('kwallet6')
    const line = commandLine()
    expect(usePasswordStore(line, userData, 'linux')).toBe('kwallet6')
    expect(line.switches.get('password-store')).toBe('kwallet6')
  })

  it('leaves a keyring named on the command line, other platforms and a missing record alone', () => {
    record('kwallet6')
    const given = commandLine({ 'password-store': 'gnome-libsecret' })
    usePasswordStore(given, userData, 'linux')
    expect(given.switches.get('password-store')).toBe('gnome-libsecret')

    for (const platform of ['win32', 'darwin'] as const) {
      const line = commandLine()
      usePasswordStore(line, userData, platform)
      expect(line.hasSwitch('password-store')).toBe(false)
    }

    rmSync(join(userData, PASSWORD_STORE_FILE))
    const none = commandLine()
    usePasswordStore(none, userData, 'linux')
    expect(none.hasSwitch('password-store')).toBe(false)
  })

  it('is applied by configureElectronContext, which every app, service and CLI start runs before ready', () => {
    record('kwallet6')
    const saved = process.env.MOUSSE_ELECTRON_USER_DATA
    process.env.MOUSSE_ELECTRON_USER_DATA = userData
    try {
      const line = commandLine()
      configureElectronContext(
        {
          name: 'mousse',
          isPackaged: false,
          once: () => undefined,
          getPath: () => tmpdir(),
          setPath: () => undefined,
          commandLine: line
        },
        [],
        'linux'
      )
      expect(line.switches.get('password-store')).toBe('kwallet6')
    } finally {
      if (saved === undefined) delete process.env.MOUSSE_ELECTRON_USER_DATA
      else process.env.MOUSSE_ELECTRON_USER_DATA = saved
    }
  })
})

describe('the vault codec records the keyring that worked', () => {
  function fakeSafeStorage(backend: string, decrypts: boolean) {
    return {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(`v11${plain}`),
      decryptString: (stored: Buffer) => {
        if (!decrypts) throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.')
        return stored.toString().slice(3)
      },
      getSelectedStorageBackend: () => backend
    }
  }

  it('after a decryption that worked, on Linux', () => {
    const codec = safeStorageCodec(fakeSafeStorage('kwallet6', true), false, 'linux')
    const saved = process.env.MOUSSE_ELECTRON_USER_DATA
    process.env.MOUSSE_ELECTRON_USER_DATA = userData
    try {
      expect(codec.decrypt(Buffer.from('v11secret'))).toBe('secret')
      expect(JSON.parse(readFileSync(join(userData, PASSWORD_STORE_FILE), 'utf8'))).toEqual({ store: 'kwallet6' })
    } finally {
      if (saved === undefined) delete process.env.MOUSSE_ELECTRON_USER_DATA
      else process.env.MOUSSE_ELECTRON_USER_DATA = saved
    }
  })

  it('tries again on the next operation when the record could not be written', () => {
    const codec = safeStorageCodec(fakeSafeStorage('kwallet6', true), false, 'linux')
    const saved = process.env.MOUSSE_ELECTRON_USER_DATA
    // A file where the vault's folder should be: the record cannot be written there.
    const blocked = join(userData, 'blocked')
    writeFileSync(blocked, '')
    process.env.MOUSSE_ELECTRON_USER_DATA = blocked
    try {
      expect(codec.decrypt(Buffer.from('v11a'))).toBe('a')
      process.env.MOUSSE_ELECTRON_USER_DATA = userData
      expect(codec.decrypt(Buffer.from('v11b'))).toBe('b')
      expect(readPasswordStore(userData)).toBe('kwallet6')
    } finally {
      if (saved === undefined) delete process.env.MOUSSE_ELECTRON_USER_DATA
      else process.env.MOUSSE_ELECTRON_USER_DATA = saved
    }
  })

  it('never after a failed decryption, nor off Linux', () => {
    const saved = process.env.MOUSSE_ELECTRON_USER_DATA
    process.env.MOUSSE_ELECTRON_USER_DATA = userData
    try {
      expect(safeStorageCodec(fakeSafeStorage('kwallet', false), false, 'linux').decrypt(Buffer.from('v11x'))).toBeNull()
      expect(safeStorageCodec(fakeSafeStorage('kwallet6', true), false, 'win32').decrypt(Buffer.from('v11x'))).toBe('x')
      expect(readPasswordStore(userData)).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.MOUSSE_ELECTRON_USER_DATA
      else process.env.MOUSSE_ELECTRON_USER_DATA = saved
    }
  })
})

// Data that must never be stored under a password everyone knows (`MessageVault`): the backend as Electron names it, or
// none on Windows and macOS, where the vault is always the OS account's own.
describe('whether the OS protects the key', () => {
  it.each<[NodeJS.Platform, string | undefined, boolean, boolean]>([
    ['linux', 'gnome_libsecret', true, true],
    ['linux', 'kwallet6', true, true],
    ['linux', 'basic_text', true, false],
    ['linux', 'unknown', true, false],
    ['linux', undefined, true, false],
    ['linux', 'gnome_libsecret', false, false],
    ['win32', undefined, true, true],
    ['win32', undefined, false, false],
    ['darwin', undefined, true, true]
  ])('%s with %s, available %s: %s', (platform, backend, available, protectedByOs) => {
    const codec = safeStorageCodec(
      {
        isEncryptionAvailable: () => available,
        encryptString: (plain) => Buffer.from(plain),
        decryptString: String,
        ...(backend ? { getSelectedStorageBackend: () => backend } : {})
      },
      false,
      platform
    )
    expect(codec.osProtected?.()).toBe(protectedByOs)
  })
})
