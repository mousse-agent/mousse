import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Which keyring Chromium keeps the vault key in on Linux (`--password-store`), the same in every Mousse process.
 *
 * Chromium picks the keyring from the desktop environment variables of the process: `XDG_CURRENT_DESKTOP=KDE` with
 * `KDE_SESSION_VERSION=6` gives KWallet 6, the same without the version gives KWallet 4's D-Bus path, which Plasma 6
 * no longer serves. A service started by a process that lost one variable (an app relaunched by an update, a command
 * run from a tool's shell) then can't decrypt what the others saved: the network key reads as locked and networking
 * stays off. So the keyring that worked is recorded in the vault's folder (`userData`), and each later start asks for
 * it before Electron is ready. A switch given on the command line (the headless display switches) wins.
 */

/** In the vault's folder (Electron's `userData`), beside Chromium's own `Local State`. */
export const PASSWORD_STORE_FILE = 'password-store.json'

/** `safeStorage.getSelectedStorageBackend()` → the `--password-store` value that selects it. */
const STORE_OF_BACKEND: Readonly<Record<string, string>> = {
  gnome_libsecret: 'gnome-libsecret',
  kwallet: 'kwallet',
  kwallet5: 'kwallet5',
  kwallet6: 'kwallet6'
}
const STORES = new Set(Object.values(STORE_OF_BACKEND))

/** The `--password-store` value for a backend Electron reports; none for `basic_text` or `unknown` (no keyring). */
export function passwordStoreOf(backend: string): string | undefined {
  return Object.hasOwn(STORE_OF_BACKEND, backend) ? STORE_OF_BACKEND[backend] : undefined
}

/** The keyring recorded for the vault in `userData`, when one is. */
export function readPasswordStore(userData: string): string | undefined {
  try {
    const store = (JSON.parse(readFileSync(join(userData, PASSWORD_STORE_FILE), 'utf8')) as { store?: unknown })?.store
    return typeof store === 'string' && STORES.has(store) ? store : undefined
  } catch {
    return undefined
  }
}

interface SwitchLine {
  hasSwitch(name: string): boolean
  appendSwitch(name: string, value?: string): void
}

/**
 * Before Electron is ready (Linux): asks for the recorded keyring, unless the command line names one. Answers the
 * keyring asked for, if any.
 */
export function usePasswordStore(
  commandLine: SwitchLine,
  userData: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  if (platform !== 'linux' || commandLine.hasSwitch('password-store')) return undefined
  const store = readPasswordStore(userData)
  if (store) commandLine.appendSwitch('password-store', store)
  return store
}

/**
 * A vault operation just worked through `backend` (Linux): it is recorded for the next starts. A decryption proves
 * the saved secrets read through it, so it replaces another record; an encryption only fills in a missing one, since
 * secrets saved before may have gone through the recorded keyring. Answers whether the record now stands as it should
 * (written, or nothing to write); false when writing failed, so a later operation tries again.
 */
export function rememberPasswordStore(backend: string, userData: string | undefined, proven: 'decrypted' | 'encrypted'): boolean {
  const store = passwordStoreOf(backend)
  if (!store || !userData) return true
  const recorded = readPasswordStore(userData)
  if (recorded === store || (recorded && proven === 'encrypted')) return true
  const file = join(userData, PASSWORD_STORE_FILE)
  const text = `${JSON.stringify({ store })}\n`
  try {
    mkdirSync(userData, { recursive: true })
  } catch {
    return false
  }
  if (proven === 'encrypted' && !existsSync(file)) {
    // Only when there is none, in one step: a record another process made meanwhile stands.
    try {
      writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException)?.code === 'EEXIST'
    }
  }
  const temporary = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text, { mode: 0o600 })
    renameSync(temporary, file)
    return true
  } catch {
    return false
  }
}
