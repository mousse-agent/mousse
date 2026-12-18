import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, userInfo } from 'node:os'
import { join, posix, win32 } from 'node:path'

/**
 * Which Mousse app a process belongs to. `mousse` is the normal app. `localstaging` is a second, permanent install
 * that runs beside it on the same computer and is rebuilt from combined pull requests. It has its own name, home,
 * Electron data folder, keychain entry, service names and computer name, no updater and no `mousse://` handler, so
 * the two apps never share state and never act for each other.
 *
 * An installed app's own package.json (`mousseFlavour`, written when localstaging is built) decides, so an inherited
 * MOUSSE_FLAVOUR never turns one installed app into the other; a development run and plain Node read MOUSSE_FLAVOUR.
 * {@link currentAppFlavour} answers the same from any module at any time, even while the bundle's shared chunks are
 * still being evaluated. {@link applyAppFlavour} (the main entry's first import) then sets the home, the app name
 * and MOUSSE_FLAVOUR for child processes.
 */
export type AppFlavourId = 'mousse' | 'localstaging'

export interface AppFlavour {
  readonly id: AppFlavourId
  /** Window titles, the tray, dialogs. */
  readonly displayName: string
  /**
   * Electron's `app.name`. It names safeStorage's key entry with libsecret (GNOME) and, through `macKeychainName`, on a
   * signed Mac; Windows keeps the key in each app's own data folder. KWallet is the exception: Chromium stores the key
   * under the fixed entry "Chromium Safe Storage", so both apps read the one that exists, and neither ever replaces it.
   */
  readonly appName: string
  /** The home under the user's home folder when MOUSSE_HOME is not set. */
  readonly homeDirName: string
  /** A team-signed macOS build keeps its key in the keychain item "<macKeychainName> Safe Storage". */
  readonly macKeychainName: string
  /** Whether this app registers itself for `mousse://` links. */
  readonly registersScheme: boolean
  readonly systemdService: string
  readonly launchdLabel: string
  readonly windowsTask: string
  /** Added to the computer name other devices see, so the two apps on one computer are told apart. */
  readonly computerNameSuffix: string
  readonly defaultWebhookPort: number
  /** Why this app never updates itself; undefined when it can. */
  readonly updatesOffReason?: string
}

export const APP_FLAVOURS: Readonly<Record<AppFlavourId, AppFlavour>> = Object.freeze({
  mousse: Object.freeze({
    id: 'mousse',
    displayName: 'Mousse',
    appName: 'mousse',
    homeDirName: '.mousse',
    macKeychainName: 'Mousse',
    registersScheme: true,
    systemdService: 'mousse-mms',
    launchdLabel: 'com.ryspa.mousse.mms',
    windowsTask: 'MousseMMS',
    computerNameSuffix: '',
    defaultWebhookPort: 18790
  }),
  localstaging: Object.freeze({
    id: 'localstaging',
    displayName: 'Mousse localstaging',
    appName: 'mousse-localstaging',
    homeDirName: '.mousse-localstaging',
    macKeychainName: 'Mousse localstaging',
    registersScheme: false,
    systemdService: 'mousse-localstaging-mms',
    launchdLabel: 'com.ryspa.mousse.localstaging.mms',
    windowsTask: 'MousseLocalstagingMMS',
    computerNameSuffix: ' localstaging',
    defaultWebhookPort: 18890,
    updatesOffReason: 'Mousse localstaging is updated by the localstaging script, not by the app.'
  })
})

export class AppFlavourRefused extends Error {}

/** The flavour a value names; undefined for none. An unknown name is refused rather than read as the normal app. */
export function parseAppFlavour(value: unknown): AppFlavourId | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (value === 'mousse' || value === 'localstaging') return value
  throw new AppFlavourRefused(`Unknown Mousse app flavour ${JSON.stringify(value)}. Expected "mousse" or "localstaging".`)
}

/** What an installed app's flavour is read from: Electron's `app`. */
export interface PackagedApp {
  readonly isPackaged: boolean
  getAppPath(): string
}

/** `mousseFlavour` in the app's own package.json; undefined when there is none or it cannot be read. */
export function packageFlavourOf(app: PackagedApp): unknown {
  try {
    return (JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as { mousseFlavour?: unknown }).mousseFlavour
  } catch {
    return undefined
  }
}

/** An installed app's flavour (no field means Mousse); undefined when this process is not an installed Electron app. */
export function installedAppFlavour(app: PackagedApp | undefined): AppFlavourId | undefined {
  if (!app?.isPackaged) return undefined
  return parseAppFlavour(packageFlavourOf(app)) ?? 'mousse'
}

let installed: { id: AppFlavourId | undefined } | undefined
function thisInstalledAppFlavour(): AppFlavourId | undefined {
  if (installed) return installed.id
  let app: PackagedApp | undefined
  if (process.versions.electron) {
    try {
      // Shared by the main bundle (ESM), the CLI and workers: resolve Electron without an ambient `require`. In a
      // worker or with ELECTRON_RUN_AS_NODE there is no `app`, and MOUSSE_FLAVOUR, set by the parent, answers.
      const electron = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)('electron') as { app?: PackagedApp }
      app = typeof electron === 'object' ? electron.app : undefined
    } catch {
      app = undefined
    }
  }
  installed = { id: installedAppFlavour(app) }
  return installed.id
}

/** This process's flavour: an installed app's own, else MOUSSE_FLAVOUR, else Mousse. */
export function currentAppFlavour(env: NodeJS.ProcessEnv = process.env): AppFlavour {
  return APP_FLAVOURS[thisInstalledAppFlavour() ?? parseAppFlavour(env.MOUSSE_FLAVOUR) ?? 'mousse']
}

/** The home this flavour uses when MOUSSE_HOME is not set. */
export function defaultMousseHome(flavour: AppFlavour = currentAppFlavour(), home: string = homedir()): string {
  return join(home, flavour.homeDirName)
}

function accountHome(): string | undefined {
  try {
    return userInfo().homedir
  } catch {
    return undefined
  }
}

interface HomeCheck {
  platform?: NodeJS.Platform
  /** `$HOME`'s folder. */
  homedir?: string
  /** The account's home from the user database, which a changed `$HOME` does not move. */
  accountHomedir?: string
}

function canonical(path: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return win32.resolve(path).replace(/[\\/]+$/, '').toLowerCase()
  return posix.resolve(path).replace(/\/+$/, '')
}

function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts)
}

/** Whether `path` is the normal app's home, `~/.mousse`, found through `$HOME` or through the user database. */
export function isNormalMousseHome(path: string, check: HomeCheck = {}): boolean {
  const platform = check.platform ?? process.platform
  const homes = [check.homedir ?? homedir(), check.accountHomedir ?? accountHome()].filter((home): home is string => !!home)
  const target = canonical(path, platform)
  return homes.some((home) => canonical(joinFor(platform, home, APP_FLAVOURS.mousse.homeDirName), platform) === target)
}

/** Refuses a home this flavour must never open: localstaging never opens the normal app's profile. */
export function assertFlavourHome(home: string, flavour: AppFlavour = currentAppFlavour(), check: HomeCheck = {}): void {
  if (flavour.id === 'localstaging' && isNormalMousseHome(home, check)) {
    throw new AppFlavourRefused(
      `Mousse localstaging never opens ${home}: that is the normal Mousse home. Leave MOUSSE_HOME unset to use ${join(check.homedir ?? homedir(), flavour.homeDirName)}.`
    )
  }
}

export interface ApplyAppFlavourInput extends HomeCheck {
  env: NodeJS.ProcessEnv
  /** Electron's app: an installed one's package.json decides the flavour, and its name is set before ready so
   * safeStorage and the keychain use this flavour's entry. Without it, MOUSSE_FLAVOUR decides. */
  app?: PackagedApp & { name: string }
  /** Electron's appData folder: the normal app's data folder is `<appData>/mousse`. */
  appData?: string
}

/**
 * Records this process's flavour for child processes in MOUSSE_FLAVOUR. For localstaging it also sets the home when
 * none is given, refuses the normal app's home and Electron data folder, turns updates off and sets the app name.
 * Throws {@link AppFlavourRefused}.
 */
export function applyAppFlavour(input: ApplyAppFlavourInput): AppFlavour {
  const { env } = input
  const id = installedAppFlavour(input.app) ?? parseAppFlavour(env.MOUSSE_FLAVOUR) ?? 'mousse'
  const flavour = APP_FLAVOURS[id]
  env.MOUSSE_FLAVOUR = id
  if (id !== 'localstaging') return flavour

  const platform = input.platform ?? process.platform
  const home = env.MOUSSE_HOME || defaultMousseHome(flavour, input.homedir ?? homedir())
  assertFlavourHome(home, flavour, input)
  env.MOUSSE_HOME = home
  if (env.MOUSSE_ELECTRON_USER_DATA && input.appData
    && canonical(env.MOUSSE_ELECTRON_USER_DATA, platform) === canonical(joinFor(platform, input.appData, APP_FLAVOURS.mousse.appName), platform)) {
    throw new AppFlavourRefused(`Mousse localstaging never uses ${env.MOUSSE_ELECTRON_USER_DATA}: that is the normal Mousse data folder.`)
  }
  env.MOUSSE_DISABLE_UPDATES = '1'
  if (input.app) input.app.name = flavour.appName
  return flavour
}
