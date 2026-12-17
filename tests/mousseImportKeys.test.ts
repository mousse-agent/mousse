/**
 * API keys in Mousse localstaging's first-launch import (`src/mms/profiles/mousseImport/keys.ts` and the key reader,
 * `src/main/mousseKeyReader.ts`). The normal home and its Electron data folder are real folders; the vault, the
 * keyring checks and the reader process are stand-ins whose calls are recorded. The keyring answers are hand-authored
 * from gdbus's output format and prove only Mousse's side; the PR says how the real keyrings were (not) checked.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startMousseKeyReaderInstead, type KeyReaderApp } from '../src/main/mousseKeyReader'
import { applyMousseImport } from '../src/mms/profiles/mousseImport/apply'
import {
  keyReaderRunner,
  probeLinuxKeyring,
  probeMacKeychain,
  readMousseApiKeys,
  saveImportedApiKeys,
  type EntryCheck,
  type KeyImportHost,
  type KeyReaderRun
} from '../src/mms/profiles/mousseImport/keys'
import { MOUSSE_KEY_READER_SWITCH } from '../src/shared/mousseKeyReader'
import { mousseImportSummary, type MousseImportResult } from '../src/shared/mousseImport'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

function dir(name: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), `mousse-import-keys-${name}-`)))
  cleanup.push(() => rmSync(path, { recursive: true, force: true }))
  return path
}

const CREDENTIALS = {
  anthropic: { type: 'oauth', refresh: 'rotating-refresh-token', access: 'access-token', expires: 1 },
  openrouter: { type: 'api_key', key: 'sk-or-secret' },
  groq: { type: 'api_key', key: 'gsk-secret', env: { GROQ_REGION: 'eu' } }
}
const ENCRYPTED = { __mousse_encrypted_v1: Buffer.from('v11-sealed-by-the-normal-app').toString('base64') }

/** A normal home with `auth.json` as given, and the normal app's Electron data folder. */
function normal(auth: unknown, options: { store?: string; localState?: unknown } = {}) {
  const home = dir('home')
  const userData = dir('user-data')
  if (auth !== undefined) writeFileSync(join(home, 'auth.json'), JSON.stringify(auth))
  if (options.store) writeFileSync(join(userData, 'password-store.json'), JSON.stringify({ store: options.store }))
  if (options.localState !== undefined) writeFileSync(join(userData, 'Local State'), JSON.stringify(options.localState))
  return { home, userData }
}

function sums(...roots: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const root of roots) for (const name of readdirSync(root)) out[join(root, name)] = createHash('sha256').update(readFileSync(join(root, name))).digest('hex')
  return out
}

/** The service's side with the keyring, keychain and reader recorded. */
function host(userData: string, options: { platform?: NodeJS.Platform; keyring?: EntryCheck; keychain?: EntryCheck; answer?: string | Error; plainNode?: boolean } = {}) {
  const scratchRoot = dir('scratch')
  const calls = { keyring: [] as string[], keychain: [] as string[], reader: [] as Array<KeyReaderRun & { localStateCopy?: string }> }
  const value: KeyImportHost = {
    platform: options.platform ?? 'linux',
    normalUserData: userData,
    scratchRoot,
    probeLinuxKeyring: async (store) => {
      calls.keyring.push(store)
      return options.keyring ?? 'present'
    },
    probeMacKeychain: async (service) => {
      calls.keychain.push(service)
      return options.keychain ?? 'present'
    },
    ...(options.plainNode
      ? {}
      : {
          runReader: async (run: KeyReaderRun) => {
            const copy = join(run.userData, 'Local State')
            calls.reader.push({ ...run, ...(existsSync(copy) ? { localStateCopy: readFileSync(copy, 'utf8') } : {}) })
            if (options.answer instanceof Error) throw options.answer
            return options.answer ?? `${JSON.stringify({ keys: { openrouter: { key: 'sk-or-secret' } } })}\n`
          }
        })
  }
  return { host: value, calls, scratchRoot }
}

describe('a plain credential file (the plain Node service, an unsigned Mac build)', () => {
  it('brings the API keys with their variables and never a sign-in, without the vault or the reader', async () => {
    const { home, userData } = normal(CREDENTIALS)
    const { host: h, calls } = host(userData)
    const read = await readMousseApiKeys(home, h)
    expect(read).toEqual({ state: 'brought', keys: { openrouter: { key: 'sk-or-secret' }, groq: { key: 'gsk-secret', env: { GROQ_REGION: 'eu' } } } })
    expect(JSON.stringify(read)).not.toContain('rotating-refresh-token')
    expect(calls).toEqual({ keyring: [], keychain: [], reader: [] })
  })

  it('no credential file: nothing to bring', async () => {
    const { home, userData } = normal(undefined)
    await expect(readMousseApiKeys(home, host(userData).host)).resolves.toEqual({ keys: {}, state: 'brought' })
  })
})

describe('an encrypted credential file: the vault entry is checked before the reader runs', () => {
  it.each([
    ['Linux, no keyring recorded', { store: undefined }, { platform: 'linux' as const }, 'Mousse has not recorded which keyring holds its vault key.'],
    ['Linux, the keyring has no entry for Mousse', { store: 'kwallet6' }, { platform: 'linux' as const, keyring: 'missing' as const }, 'Mousse’s vault key is not in the keyring.'],
    ['Linux, the keyring cannot be asked (no session bus)', { store: 'gnome-libsecret' }, { platform: 'linux' as const, keyring: 'unknown' as const }, 'The keyring could not be checked for Mousse’s vault key.'],
    ['macOS, no "Mousse Safe Storage" item', {}, { platform: 'darwin' as const, keychain: 'missing' as const }, 'The keychain has no “Mousse Safe Storage” item.'],
    ['Windows, no key in Local State', { localState: { os_crypt: {} } }, { platform: 'win32' as const }, 'Mousse’s vault key was not found.'],
    ['a service on plain Node', { store: 'kwallet6' }, { platform: 'linux' as const, plainNode: true }, 'This Mousse service runs without the app, so it cannot open Mousse’s vault.']
  ])('%s: no key is imported and the reader never starts', async (_label, files, options, reason) => {
    const { home, userData } = normal(ENCRYPTED, files)
    const before = sums(home, userData)
    const { host: h, calls, scratchRoot } = host(userData, options)
    await expect(readMousseApiKeys(home, h)).resolves.toEqual({ keys: {}, state: 'skipped', reason })
    expect(calls.reader).toEqual([])
    expect(readdirSync(scratchRoot)).toEqual([])
    expect(sums(home, userData)).toEqual(before)
  })

  it('Linux: with the entry there, the reader runs as the normal app, on its recorded keyring, and only API keys come back', async () => {
    const { home, userData } = normal(ENCRYPTED, { store: 'kwallet6' })
    const before = sums(home, userData)
    // A reader answer with more than keys in it: only the key of each entry is kept.
    const answer = JSON.stringify({ keys: { openrouter: { key: 'sk-or-secret', refresh: 'rotating-refresh-token', type: 'oauth' } } })
    const { host: h, calls, scratchRoot } = host(userData, { answer })
    const read = await readMousseApiKeys(home, h)
    expect(read).toEqual({ state: 'brought', keys: { openrouter: { key: 'sk-or-secret' } } })
    expect(calls.keyring).toEqual(['kwallet6'])
    expect(calls.reader).toEqual([{ userData: expect.stringContaining(scratchRoot), appName: 'mousse', store: 'kwallet6', payload: ENCRYPTED.__mousse_encrypted_v1 }])
    // The throwaway data folder is gone, and nothing of the normal app changed.
    expect(readdirSync(scratchRoot)).toEqual([])
    expect(sums(home, userData)).toEqual(before)
  })

  it('macOS: the reader runs under the name of the signed app\'s keychain item', async () => {
    const { home, userData } = normal(ENCRYPTED)
    const { host: h, calls } = host(userData, { platform: 'darwin' })
    await readMousseApiKeys(home, h)
    expect(calls.keychain).toEqual(['Mousse Safe Storage'])
    expect(calls.reader.map((run) => run.appName)).toEqual(['Mousse'])
  })

  it('Windows: the reader opens a copy of Local State, deleted after; the original is unchanged', async () => {
    const localState = { os_crypt: { encrypted_key: 'RFBBUEkBAAAA' } }
    const { home, userData } = normal(ENCRYPTED, { localState })
    const before = sums(home, userData)
    const { host: h, calls, scratchRoot } = host(userData, { platform: 'win32' })
    await readMousseApiKeys(home, h)
    expect(JSON.parse(calls.reader[0]!.localStateCopy!)).toEqual(localState)
    expect(readdirSync(scratchRoot)).toEqual([])
    expect(sums(home, userData)).toEqual(before)
  })

  it.each([
    ['answers an error', JSON.stringify({ error: 'The saved keys could not be read with Mousse’s vault key.' }), 'The saved keys could not be read with Mousse’s vault key.'],
    ['fails to start or times out', new Error('spawn ENOENT'), 'Mousse’s vault could not be opened.'],
    ['answers nothing useful', 'Gtk-WARNING: noise\n', 'Mousse’s vault could not be opened.']
  ])('a reader that %s imports no key', async (_label, answer, reason) => {
    const { home, userData } = normal(ENCRYPTED, { store: 'gnome-libsecret' })
    const { host: h, scratchRoot } = host(userData, { answer })
    await expect(readMousseApiKeys(home, h)).resolves.toEqual({ keys: {}, state: 'skipped', reason })
    expect(readdirSync(scratchRoot)).toEqual([])
  })
})

describe('checking the keyring without making or opening anything', () => {
  // Hand-authored from gdbus's output format.
  function recorder(answers: Record<string, { code: number; stdout: string }>) {
    const calls: string[][] = []
    const run = async (command: string, args: readonly string[]) => {
      calls.push([command, ...args])
      const method = args[args.indexOf('--method') + 1] ?? args[0] ?? ''
      return answers[method] ?? { code: 1, stdout: '' }
    }
    return { run, calls }
  }

  it.each([
    ['libsecret: an item', 'gnome-libsecret', { 'org.freedesktop.Secret.Service.SearchItems': { code: 0, stdout: "([objectpath '/org/freedesktop/secrets/collection/login/3'], @ao [])\n" } }, 'present'],
    ['libsecret: a locked item', 'gnome-libsecret', { 'org.freedesktop.Secret.Service.SearchItems': { code: 0, stdout: "(@ao [], [objectpath '/org/freedesktop/secrets/collection/login/3'])\n" } }, 'present'],
    ['libsecret: none', 'gnome-libsecret', { 'org.freedesktop.Secret.Service.SearchItems': { code: 0, stdout: '(@ao [], @ao [])\n' } }, 'missing'],
    ['libsecret: no session bus', 'gnome-libsecret', {}, 'unknown'],
    ['KWallet 6: the entry', 'kwallet6', { 'org.kde.KWallet.localWallet': { code: 0, stdout: "('kdewallet',)\n" }, 'org.kde.KWallet.keyDoesNotExist': { code: 0, stdout: '(false,)\n' } }, 'present'],
    ['KWallet 6: no entry', 'kwallet6', { 'org.kde.KWallet.localWallet': { code: 0, stdout: "('kdewallet',)\n" }, 'org.kde.KWallet.keyDoesNotExist': { code: 0, stdout: '(true,)\n' } }, 'missing'],
    ['KWallet 6: the service does not answer', 'kwallet6', {}, 'unknown'],
    ['a keyring Mousse does not know', 'basic', {}, 'unknown']
  ])('%s', async (_label, store, answers, expected) => {
    const { run, calls } = recorder(answers)
    await expect(probeLinuxKeyring(store, run as never)).resolves.toBe(expected)
    // Only searches and existence checks: never open, read, unlock or create.
    const methods = calls.map((call) => call[call.indexOf('--method') + 1])
    for (const method of methods) expect(['org.freedesktop.Secret.Service.SearchItems', 'org.kde.KWallet.localWallet', 'org.kde.KWallet.keyDoesNotExist']).toContain(method)
    if (store === 'kwallet6' && calls.length === 2) expect(calls[1]!.slice(-3)).toEqual(['kdewallet', 'Chromium Keys', 'Chromium Safe Storage'])
    if (store === 'gnome-libsecret') expect(calls[0]!.at(-1)).toBe("{'xdg:schema': 'chrome_libsecret_os_crypt_password_v2', 'application': 'mousse'}")
  })

  it.each([[0, 'present'], [44, 'missing'], [51, 'unknown']])('macOS: security exits %i: %s, and the item is never read', async (code, expected) => {
    const calls: string[][] = []
    const run = async (command: string, args: readonly string[]) => {
      calls.push([command, ...args])
      return { code, stdout: '' }
    }
    await expect(probeMacKeychain('Mousse Safe Storage', run as never)).resolves.toBe(expected)
    expect(calls).toEqual([['/usr/bin/security', 'find-generic-password', '-s', 'Mousse Safe Storage']])
  })
})

describe('starting the reader', () => {
  it('runs this binary in its reader mode, the dev entry first, with the throwaway folder and none of this app\'s home, data folder or credentials', async () => {
    const runs: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv; input?: string }> = []
    const runner = keyReaderRunner(
      {
        electronMain: true,
        execPath: '/opt/electron',
        argv: ['/opt/electron', __filename],
        defaultApp: true,
        platform: 'linux',
        env: { PATH: '/usr/bin', HOME: '/home/me', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus', MOUSSE_HOME: '/home/me/.mousse-localstaging', MOUSSE_ELECTRON_USER_DATA: '/x', ANTHROPIC_API_KEY: 'agent-secret' }
      },
      async (command, args, options) => {
        runs.push({ command, args, env: options.env, input: options.input })
        return { code: 0, stdout: '{"keys":{}}\n' }
      }
    )!
    await runner({ userData: '/tmp/reader/user-data', appName: 'mousse', store: 'kwallet6', payload: 'cGF5bG9hZA==' })
    expect(runs).toEqual([{
      command: '/opt/electron',
      args: [__filename, MOUSSE_KEY_READER_SWITCH, '--ozone-platform=headless', '--disable-gpu'],
      env: { PATH: '/usr/bin', HOME: '/home/me', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus', MOUSSE_KEY_READER_USER_DATA: '/tmp/reader/user-data', MOUSSE_KEY_READER_APP_NAME: 'mousse', MOUSSE_KEY_READER_STORE: 'kwallet6' },
      input: 'cGF5bG9hZA=='
    }])
  })

  it('a service on plain Node has no reader', () => {
    expect(keyReaderRunner({ electronMain: false, execPath: '/usr/bin/node', argv: [], defaultApp: false, platform: 'linux', env: {} })).toBeUndefined()
  })
})

describe('the reader process', () => {
  function fakeApp() {
    const steps: string[] = []
    let ready!: () => void
    const whenReady = new Promise<void>((resolve) => (ready = resolve))
    const app: KeyReaderApp & { exited?: number } = {
      name: 'mousse-localstaging',
      setPath: (name, value) => steps.push(`setPath ${name} ${value}`),
      commandLine: { appendSwitch: (name, value) => steps.push(`switch ${name}=${value}`) },
      disableHardwareAcceleration: () => steps.push('no gpu'),
      whenReady: () => {
        steps.push(`whenReady (name ${app.name})`)
        return whenReady
      },
      exit: (code) => {
        app.exited = code
      }
    }
    return { app, steps, ready: () => ready() }
  }
  const env = { MOUSSE_KEY_READER_USER_DATA: '/tmp/reader/user-data', MOUSSE_KEY_READER_APP_NAME: 'mousse', MOUSSE_KEY_READER_STORE: 'kwallet6' }

  it('is not the reader without its switch', () => {
    const { app, steps } = fakeApp()
    expect(startMousseKeyReaderInstead(app, () => ({ decryptString: () => '' }), { argv: ['electron', '.'], env })).toBe(false)
    expect(steps).toEqual([])
  })

  it('takes the normal app\'s name, the throwaway folder and the keyring before ready, decrypts once, and answers API keys only', async () => {
    const { app, steps, ready } = fakeApp()
    const lines: string[] = []
    const decrypted: string[] = []
    const vault = {
      decryptString: (data: Buffer) => {
        decrypted.push(data.toString())
        return JSON.stringify(CREDENTIALS)
      },
      encryptString: () => {
        throw new Error('the reader must never encrypt')
      }
    }
    expect(startMousseKeyReaderInstead(app, () => vault, { argv: ['electron', MOUSSE_KEY_READER_SWITCH], env, readInput: async () => Buffer.from('sealed').toString('base64'), write: (line) => lines.push(line) })).toBe(true)
    expect(steps).toEqual(['setPath userData /tmp/reader/user-data', 'switch password-store=kwallet6', 'no gpu', 'whenReady (name mousse)'])
    ready()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(decrypted).toEqual(['sealed'])
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ keys: { openrouter: { key: 'sk-or-secret' }, groq: { key: 'gsk-secret', env: { GROQ_REGION: 'eu' } } } }])
    expect(lines.join('')).not.toContain('rotating-refresh-token')
    expect(app.exited).toBe(0)
  })

  it('a vault that cannot decrypt is answered without its own message', async () => {
    const { app, ready } = fakeApp()
    const lines: string[] = []
    startMousseKeyReaderInstead(app, () => ({ decryptString: () => { throw new Error('Error while decrypting the ciphertext: key sk-or-secret') } }), { argv: [MOUSSE_KEY_READER_SWITCH], env, readInput: async () => 'eA==', write: (line) => lines.push(line) })
    ready()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(lines.map((line) => JSON.parse(line))).toEqual([{ error: 'The saved keys could not be read with Mousse’s vault key.' }])
  })

  it('without its folder or name it stops before touching anything', async () => {
    const { app, steps } = fakeApp()
    const lines: string[] = []
    startMousseKeyReaderInstead(app, () => ({ decryptString: () => '' }), { argv: [MOUSSE_KEY_READER_SWITCH], env: {}, write: (line) => lines.push(line) })
    expect(steps).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(app.exited).toBe(1)
  })
})

describe('saving with this app\'s own vault', () => {
  it('saves keys for providers without one, keeps a key added here, and tells each entry', async () => {
    const saved: string[] = []
    const told: string[] = []
    const result = await saveImportedApiKeys(Promise.resolve({ state: 'brought', keys: { openrouter: { key: 'a' }, groq: { key: 'b' } } }), {
      has: (id) => id === 'groq',
      save: async (id) => { saved.push(id) },
      saved: async (id) => { told.push(id) }
    })
    expect(result).toEqual({ brought: 1, state: 'brought' })
    expect(saved).toEqual(['openrouter'])
    expect(told).toEqual(['openrouter'])
  })

  it('a vault that cannot save here is said, and a skipped read passes its reason on', async () => {
    await expect(saveImportedApiKeys(Promise.resolve({ state: 'brought', keys: { openrouter: { key: 'a' } } }), { has: () => false, save: async () => { throw new Error('encryption unavailable') } }))
      .resolves.toEqual({ brought: 0, state: 'skipped', reason: 'This app could not save the keys: its own vault is not available.' })
    await expect(saveImportedApiKeys(Promise.resolve({ state: 'skipped', keys: {}, reason: 'Mousse’s vault key is not in the keyring.' }), { has: () => false, save: async () => undefined }))
      .resolves.toEqual({ brought: 0, state: 'skipped', reason: 'Mousse’s vault key is not in the keyring.' })
  })

  it('the import reports the keys and goes on when they fail', async () => {
    const root = dir('profile')
    mkdirSync(join(root, 'p'))
    const plan = { from: { home: root, profileId: 'x', profileRoot: root }, settings: {}, instances: [], projects: [], skills: [], wallpapers: [], extensions: [] }
    const base = { profileRoot: join(root, 'p'), setSettings: () => undefined, openProject: () => undefined }
    await expect(applyMousseImport(plan, { ...base, importApiKeys: async () => ({ brought: 2, state: 'brought' }) })).resolves.toMatchObject({ settings: true, keys: { brought: 2, state: 'brought' } })
    await expect(applyMousseImport(plan, { ...base, importApiKeys: async () => { throw new Error('boom') } })).resolves.toMatchObject({ settings: true, keys: { brought: 0, state: 'skipped' } })
  })
})

describe('the command line says what happened to the keys', () => {
  const result = (keys: MousseImportResult['keys']): MousseImportResult => ({ settings: true, providers: { brought: ['pi:openrouter'], notBrought: [] }, projects: { brought: 0, missing: 0 }, skills: { brought: [], alreadyHere: [] }, wallpapers: 0, extensions: { brought: [], notBrought: [] }, keys })
  it.each([
    [{ brought: 1, state: 'brought' as const }, 'Brought settings and look, 1 provider, 1 API key. Sign in again where a provider asks.'],
    [{ brought: 0, state: 'skipped' as const, reason: 'Mousse’s vault key is not in the keyring.' }, 'Brought settings and look, 1 provider. API keys stayed in Mousse: Mousse’s vault key is not in the keyring. Sign in or add keys where a provider asks.']
  ])('%o', (keys, line) => {
    expect(mousseImportSummary(result(keys))).toBe(line)
  })
})
