import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { APP_FLAVOURS } from '../../../shared/appFlavour'
import {
  apiKeysOf,
  MOUSSE_KEY_READER_APP_NAME_ENV,
  MOUSSE_KEY_READER_STORE_ENV,
  MOUSSE_KEY_READER_SWITCH,
  MOUSSE_KEY_READER_USER_DATA_ENV,
  type ImportedApiKey,
  type KeyReaderAnswer
} from '../../../shared/mousseKeyReader'
import { isElectronMainProcess } from '../../../cli/cliLaunch'
import { readPasswordStore } from '../../providers/passwordStore'
import { SECRET_ENVELOPE_KEY } from '../../providers/secretFile'

/**
 * The API keys of the normal Mousse (`type: 'api_key'` in its `<home>/auth.json`), for Mousse localstaging's
 * first-launch import. Sign-ins (`type: 'oauth'`) never come: their refresh tokens rotate, and a copy refreshed here
 * would sign the normal app out.
 *
 * A plain file (Mousse's plain Node service, or an unsigned Mac build) is read as it is. An encrypted one was sealed with
 * the normal app's vault key, which this app, under its own name, does not open. A short run of this app's binary (the
 * key reader, `src/main/mousseKeyReader.ts`) then decrypts it under the normal app's name and a throwaway data folder,
 * after a check that the vault entry is there, because Electron makes a new one when it is missing:
 * - Linux: the keyring the normal app recorded (`password-store.json`) and, in it, the entry (`probeLinuxKeyring`).
 * - Windows: a copy of the normal app's `Local State`, which holds its key sealed for this account; deleted after.
 * - macOS: the keychain item "Mousse Safe Storage". macOS asks once to let this app read it; no means no keys.
 * Anything missing or unreadable stops the key import; nothing is written for the normal app.
 */

export interface KeyImport {
  keys: Record<string, ImportedApiKey>
  /** `skipped`: no key was read, and `reason` says why. */
  state: 'brought' | 'skipped'
  reason?: string
}

export type EntryCheck = 'present' | 'missing' | 'unknown'

export interface KeyReaderRun {
  userData: string
  appName: string
  store?: string
  payload: string
}

export interface KeyImportHost {
  platform: NodeJS.Platform
  /** The normal app's Electron data folder (`<appData>/mousse`). */
  normalUserData: string
  /** Where the throwaway data folder is made. */
  scratchRoot: string
  probeLinuxKeyring(store: string): Promise<EntryCheck>
  probeMacKeychain(service: string): Promise<EntryCheck>
  /** Runs the key reader; resolves with its stdout. Undefined when this service cannot start it. */
  runReader?(run: KeyReaderRun): Promise<string>
}

/** The keyring entry a Linux keyring keeps the normal app's vault key under. */
const KWALLET_SERVICES: Readonly<Record<string, { dest: string; path: string }>> = {
  kwallet: { dest: 'org.kde.kwalletd', path: '/modules/kwalletd' },
  kwallet5: { dest: 'org.kde.kwalletd5', path: '/modules/kwalletd5' },
  kwallet6: { dest: 'org.kde.kwalletd6', path: '/modules/kwalletd6' }
}
/** Electron's builds keep the KWallet key under Chromium's names, whatever the app's name. */
export const KWALLET_FOLDER = 'Chromium Keys'
export const KWALLET_ENTRY = 'Chromium Safe Storage'
/** libsecret: Chromium's schema, with the app's name as `application`. */
export const LIBSECRET_SCHEMA = 'chrome_libsecret_os_crypt_password_v2'

const skipped = (reason: string): KeyImport => ({ keys: {}, state: 'skipped', reason })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The normal app's Electron data folder: `<appData>/mousse`, as a normal launch names it. */
export function normalUserDataFolder(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const appData = platform === 'win32'
    ? env.APPDATA || join(home, 'AppData', 'Roaming')
    : platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : env.XDG_CONFIG_HOME || join(home, '.config')
  return join(appData, APP_FLAVOURS.mousse.appName)
}

function hasWindowsKey(localState: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(localState, 'utf8')) as { os_crypt?: { encrypted_key?: unknown } }
    return typeof parsed?.os_crypt?.encrypted_key === 'string' && parsed.os_crypt.encrypted_key.length > 0
  } catch {
    return false
  }
}

/**
 * Reads the normal app's API keys from `<home>/auth.json`. Never throws: a file it cannot use, a vault entry that is
 * missing or cannot be checked, or a reader that fails is a `skipped` answer with why.
 */
export async function readMousseApiKeys(home: string, host: KeyImportHost): Promise<KeyImport> {
  let raw: string
  try {
    raw = readFileSync(join(home, 'auth.json'), 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { keys: {}, state: 'brought' } : skipped('Mousse’s saved keys could not be read.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return skipped('Mousse’s saved keys are not readable.')
  }
  if (!isRecord(parsed) || !Object.hasOwn(parsed, SECRET_ENVELOPE_KEY)) return { keys: apiKeysOf(parsed), state: 'brought' }
  const payload = parsed[SECRET_ENVELOPE_KEY]
  if (typeof payload !== 'string' || !payload) return skipped('Mousse’s saved keys are not readable.')
  if (!host.runReader) return skipped('This Mousse service runs without the app, so it cannot open Mousse’s vault.')

  const run: KeyReaderRun = { userData: '', appName: APP_FLAVOURS.mousse.appName, payload }
  if (host.platform === 'linux') {
    const store = readPasswordStore(host.normalUserData)
    if (!store) return skipped('Mousse has not recorded which keyring holds its vault key.')
    const entry = await host.probeLinuxKeyring(store).catch((): EntryCheck => 'unknown')
    if (entry === 'missing') return skipped('Mousse’s vault key is not in the keyring.')
    if (entry !== 'present') return skipped('The keyring could not be checked for Mousse’s vault key.')
    run.store = store
  } else if (host.platform === 'darwin') {
    const service = `${APP_FLAVOURS.mousse.macKeychainName} Safe Storage`
    const entry = await host.probeMacKeychain(service).catch((): EntryCheck => 'unknown')
    if (entry === 'missing') return skipped(`The keychain has no “${service}” item.`)
    if (entry !== 'present') return skipped('The keychain could not be checked for Mousse’s vault key.')
    run.appName = APP_FLAVOURS.mousse.macKeychainName
  } else if (host.platform === 'win32') {
    if (!hasWindowsKey(join(host.normalUserData, 'Local State'))) return skipped('Mousse’s vault key was not found.')
  } else {
    return skipped('Mousse’s vault cannot be read on this system.')
  }

  mkdirSync(host.scratchRoot, { recursive: true })
  const scratch = mkdtempSync(join(host.scratchRoot, 'mousse-key-reader-'))
  try {
    run.userData = join(scratch, 'user-data')
    mkdirSync(run.userData, { recursive: true, mode: 0o700 })
    // Windows: the normal app's key, sealed for this account, read from a copy; the copy goes with the folder.
    if (host.platform === 'win32') copyFileSync(join(host.normalUserData, 'Local State'), join(run.userData, 'Local State'))
    let output: string
    try {
      output = await host.runReader(run)
    } catch {
      return skipped('Mousse’s vault could not be opened.')
    }
    const line = output.split(/\r?\n/).map((text) => text.trim()).filter(Boolean).pop()
    let answer: KeyReaderAnswer | undefined
    try {
      answer = line ? (JSON.parse(line) as KeyReaderAnswer) : undefined
    } catch {
      answer = undefined
    }
    if (!answer || !('keys' in answer)) return skipped(answer && 'error' in answer && typeof answer.error === 'string' ? answer.error : 'Mousse’s vault could not be opened.')
    // The reader answers keys only; anything else in its answer is dropped here too.
    return { keys: apiKeysOf(Object.fromEntries(Object.entries(answer.keys ?? {}).map(([id, value]) => [id, { type: 'api_key', key: value?.key, env: value?.env }]))), state: 'brought' }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Saves the keys read with this app's own vault (`ProviderAuthService.setApiKey`), each provider that has no key here
 * yet; a key added here already stays. Never throws: what was saved, or why nothing was.
 */
export async function saveImportedApiKeys(
  read: Promise<KeyImport>,
  store: {
    has(providerId: string): boolean
    save(providerId: string, key: ImportedApiKey): Promise<void>
    /** Tells the provider's entry its key changed. */
    saved?(providerId: string): Promise<void> | undefined
  }
): Promise<{ brought: number; state: 'brought' | 'skipped'; reason?: string }> {
  const keys = await read.catch((): KeyImport => skipped('Mousse’s saved keys could not be read.'))
  if (keys.state === 'skipped') return { brought: 0, state: 'skipped', ...(keys.reason ? { reason: keys.reason } : {}) }
  let brought = 0
  let failed = 0
  for (const [providerId, key] of Object.entries(keys.keys)) {
    if (store.has(providerId)) continue
    try {
      await store.save(providerId, key)
      brought += 1
      await store.saved?.(providerId)
    } catch {
      failed += 1
    }
  }
  if (failed && !brought) return { brought: 0, state: 'skipped', reason: 'This app could not save the keys: its own vault is not available.' }
  return { brought, state: 'brought' }
}

interface Run {
  code: number | null
  stdout: string
}

function runCommand(command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs: number }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: options.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    let stdout = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout })
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(options.input ?? '')
  })
}

/**
 * Whether the normal app's vault key is in `store`, asked over D-Bus without opening or unlocking anything, so nothing
 * is made: libsecret's search for Chromium's item named after the app, or KWallet's check for Chromium's entry in the
 * local wallet (it reads no secret and needs the wallet neither open nor unlocked).
 */
export async function probeLinuxKeyring(store: string, run = runCommand): Promise<EntryCheck> {
  const gdbus = (dest: string, path: string, method: string, ...args: string[]) =>
    run('gdbus', ['call', '--session', '--dest', dest, '--object-path', path, '--method', method, ...args], { timeoutMs: 5000 })
  if (store === 'gnome-libsecret') {
    const found = await gdbus('org.freedesktop.secrets', '/org/freedesktop/secrets', 'org.freedesktop.Secret.Service.SearchItems',
      `{'xdg:schema': '${LIBSECRET_SCHEMA}', 'application': '${APP_FLAVOURS.mousse.appName}'}`)
    if (found.code !== 0) return 'unknown'
    // `([objectpath '/org/freedesktop/secrets/collection/login/3'], @ao [])`: any item, unlocked or locked, is the entry.
    return /'\//.test(found.stdout) ? 'present' : 'missing'
  }
  const kwallet = KWALLET_SERVICES[store]
  if (!kwallet) return 'unknown'
  const wallet = await gdbus(kwallet.dest, kwallet.path, 'org.kde.KWallet.localWallet')
  const name = wallet.code === 0 ? /\('([^']*)',?\)/.exec(wallet.stdout.trim())?.[1] : undefined
  if (!name) return 'unknown'
  const absent = await gdbus(kwallet.dest, kwallet.path, 'org.kde.KWallet.keyDoesNotExist', name, KWALLET_FOLDER, KWALLET_ENTRY)
  if (absent.code !== 0) return 'unknown'
  if (/\(true,?\)/.test(absent.stdout)) return 'missing'
  return /\(false,?\)/.test(absent.stdout) ? 'present' : 'unknown'
}

/** Whether the keychain has `service`, without reading it (no `-w`), so macOS does not ask. */
export async function probeMacKeychain(service: string, run = runCommand): Promise<EntryCheck> {
  const found = await run('/usr/bin/security', ['find-generic-password', '-s', service], { timeoutMs: 5000 })
  if (found.code === 0) return 'present'
  // 44: errSecItemNotFound.
  return found.code === 44 ? 'missing' : 'unknown'
}

/** Variables the key reader keeps: what Electron and the keyring need, nothing of this app's home or data folder. */
const READER_ENV = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'MOUSSE_FLAVOUR']

/**
 * Starts the key reader the way this service was started (in development the app's entry script comes first, as for
 * the applet preview host). Undefined on a service running on plain Node: it has no app to start.
 */
export function keyReaderRunner(
  host: { electronMain: boolean; execPath: string; argv: readonly string[]; defaultApp: boolean; platform: NodeJS.Platform; env: NodeJS.ProcessEnv } = {
    electronMain: isElectronMainProcess(),
    execPath: process.execPath,
    argv: process.argv,
    defaultApp: Boolean((process as NodeJS.Process & { defaultApp?: boolean }).defaultApp),
    platform: process.platform,
    env: process.env
  },
  run = runCommand
): ((reader: KeyReaderRun) => Promise<string>) | undefined {
  if (!host.electronMain) return undefined
  let entry = host.defaultApp ? host.argv[1] : undefined
  if (entry && basename(entry) === 'index.js' && basename(dirname(entry)) === 'cli') entry = join(dirname(dirname(entry)), 'main', 'index.js')
  if (entry && !existsSync(entry)) return undefined
  return async (reader) => {
    const env: NodeJS.ProcessEnv = {}
    for (const key of READER_ENV) if (host.env[key] !== undefined) env[key] = host.env[key]
    env[MOUSSE_KEY_READER_USER_DATA_ENV] = reader.userData
    env[MOUSSE_KEY_READER_APP_NAME_ENV] = reader.appName
    if (reader.store) env[MOUSSE_KEY_READER_STORE_ENV] = reader.store
    const args = [...(entry ? [entry] : []), MOUSSE_KEY_READER_SWITCH, ...(host.platform === 'linux' ? ['--ozone-platform=headless', '--disable-gpu'] : [])]
    // macOS may ask the person to let this app read the keychain item: the wait is theirs.
    const result = await run(host.execPath, args, { env, input: reader.payload, timeoutMs: host.platform === 'darwin' ? 120_000 : 30_000 })
    return result.stdout
  }
}

/** The key import as this service runs it. */
export function liveKeyImportHost(): KeyImportHost {
  return {
    platform: process.platform,
    normalUserData: normalUserDataFolder(),
    scratchRoot: tmpdir(),
    probeLinuxKeyring: (store) => probeLinuxKeyring(store),
    probeMacKeychain: (service) => probeMacKeychain(service),
    runReader: keyReaderRunner()
  }
}
