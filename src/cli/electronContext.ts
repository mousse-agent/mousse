import { homedir } from 'os'
import { join, resolve } from 'path'
import { parseArgs } from './parseArgs'
import { addToSwitchList, type SwitchCommandLine } from '../shared/chromiumSwitches'
import { MAC_KEYCHAIN_NAME, markOwnMacKeychainItem, teamSignedMacApp } from '../mms/providers/secretCodec'
import { usePasswordStore } from '../mms/providers/passwordStore'

/**
 * The folder the desktop keeps apps' data in, as Electron's `app.getPath('appData')` names it: for a process that is not
 * Electron (a service started with Node) to find the app's own folder (`resolveElectronUserData`).
 */
export function desktopAppData(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (platform === 'win32') return env.APPDATA || join(home, 'AppData', 'Roaming')
  if (platform === 'darwin') return join(home, 'Library', 'Application Support')
  return env.XDG_CONFIG_HOME || join(home, '.config')
}

/** Resolve before app.ready: safeStorage and Chromium share this vault context. */
export function resolveElectronUserData(
  appData: string,
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = [],
  defaultHome = join(homedir(), '.mousse')
): string {
  if (env.MOUSSE_ELECTRON_USER_DATA) return resolve(env.MOUSSE_ELECTRON_USER_DATA)
  const home = parseArgs(argv).globals.homeDir || env.MOUSSE_HOME
  // Explicit global home must use the same vault as a normal installed launch.
  const canonical = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  if (!home || canonical(home) === canonical(defaultHome)) return join(appData, 'mousse')
  return join(resolve(home), 'electron-user-data')
}

interface NamedApp {
  name: string
  readonly isPackaged: boolean
  once(event: 'will-finish-launching', listener: () => void): unknown
}

/**
 * A signed macOS build keeps secrets in a keychain item of its own, which it creates itself and so
 * opens without asking. Electron names the item after the app when it starts, and the item named after
 * "mousse" was made by earlier unsigned builds: it trusts only them, so every process of a signed build
 * that opened it asked for the login password. The app runs under `MAC_KEYCHAIN_NAME` until Electron has
 * read the name, then gets its own name back. Data saved through the old item is set aside by each store
 * (`savedElsewhere`), and only once the name is known to have taken: Electron reads it before
 * `will-finish-launching`, so a switch made after that event never marks the item as the build's own.
 * Call before `app` is ready, while the entry module first runs, in every process that uses the keychain.
 */
export function useOwnMacKeychainItem(
  app: NamedApp,
  signed: () => boolean = () => process.platform === 'darwin' && app.isPackaged && teamSignedMacApp(),
  mark: () => void = markOwnMacKeychainItem
): void {
  if (!signed()) return
  const name = app.name
  app.name = MAC_KEYCHAIN_NAME
  app.once('will-finish-launching', () => {
    app.name = name
    mark()
  })
}

export function configureElectronContext(
  app: NamedApp & {
    getPath(name: 'appData' | 'userData'): string
    setPath(name: 'userData', value: string): void
    commandLine: Pick<SwitchCommandLine, 'appendSwitch'> & { hasSwitch(name: string): boolean }
  },
  argv: string[] = [],
  platform: NodeJS.Platform = process.platform
): void {
  useOwnMacKeychainItem(app)
  const userData = resolveElectronUserData(app.getPath('appData'), process.env, argv)
  app.setPath('userData', userData)
  // Linux: the keyring this vault's secrets went through, whatever desktop variables this process inherited.
  usePasswordStore(app.commandLine, userData, platform)
  // GUI bootstrap and service start normalize MOUSSE_HOME later. Preserve the
  // already selected vault when spawning their headless Electron child.
  process.env.MOUSSE_ELECTRON_USER_DATA = userData
}

const NETWORK_SERVICE_IN_PROCESS = 'NetworkServiceInProcess2'

/**
 * The CLI and the daemon run in Electron for safeStorage only: they open no window and make no request
 * through Chromium's network stack. Left to its defaults, Electron still starts a GPU process and a
 * network service process for them (together about 70 MB of private memory and 230 MB of working set
 * for a daemon on Windows). This runs both inside the main process and turns GPU use off. On macOS each
 * would also show a second Mousse icon in the Dock beside the app's, so it hides that. Call before
 * `app` is ready.
 */
export function configureWindowlessElectron(app: {
  disableHardwareAcceleration(): void
  commandLine: SwitchCommandLine
  dock?: { hide(): void }
}): void {
  app.dock?.hide()
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('in-process-gpu')
  addToSwitchList(app.commandLine, 'enable-features', NETWORK_SERVICE_IN_PROCESS)
}

function needsFlush(stream: NodeJS.WriteStream | undefined): boolean {
  return Boolean(stream && !stream.destroyed && stream.writable && stream.writableLength > 0)
}

function flushStream(stream: NodeJS.WriteStream): Promise<boolean> {
  if (!needsFlush(stream)) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const done = (flushed: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.removeListener('close', onClose)
      stream.removeListener('error', onError)
      resolve(flushed)
    }
    const onClose = (): void => done(true)
    const onError = (): void => done(!needsFlush(stream))
    const timer = setTimeout(() => done(!needsFlush(stream)), 1000)
    timer.unref?.()
    stream.once('close', onClose)
    stream.once('error', onError)
    try {
      stream.write('', () => done(true))
    } catch {
      done(!needsFlush(stream))
    }
  })
}

/**
 * Exit immediately once buffered CLI output has flushed so lingering handles cannot keep Electron alive.
 * If buffered output fails to flush within the safety timeout, exit nonzero instead of reporting success.
 */
export function finishElectronCli(
  app: { quit(): void; exit(code: number): void },
  exitCode: string | number | null | undefined = process.exitCode,
  streams: readonly NodeJS.WriteStream[] = [process.stdout, process.stderr]
): void {
  const code = Number(exitCode) || 0
  const pending = streams.filter(needsFlush)
  if (!pending.length) {
    app.exit(code)
    return
  }
  void Promise.all(pending.map(flushStream)).then(
    (results) => app.exit(results.every(Boolean) ? code : code || 1),
    () => app.exit(code || 1)
  )
}
