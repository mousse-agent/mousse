import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import type { UpdaterBackend } from './DesktopUpdater'

// Adapters over electron-updater internals (6.x), kept free of Electron so they can be tested against a fake.

/**
 * electron-updater's `quitAndInstall` returns nothing, and does nothing when an earlier call is still marked as
 * running. This reports whether the call launched the installer, from `install()`, which it calls.
 */
export function reportInstallerLaunch(autoUpdater: object): void {
  const updater = autoUpdater as unknown as {
    install: (isSilent?: boolean, isForceRunAfter?: boolean) => boolean
    quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void
  }
  if (typeof updater.install !== 'function') return
  const install = updater.install.bind(autoUpdater)
  const quitAndInstall = updater.quitAndInstall.bind(autoUpdater)
  let launched = false
  updater.install = (isSilent, isForceRunAfter) => (launched = install(isSilent, isForceRunAfter))
  ;(updater as unknown as { quitAndInstall: UpdaterBackend['quitAndInstall'] }).quitAndInstall = (isSilent, isForceRunAfter) => {
    launched = false
    quitAndInstall(isSilent, isForceRunAfter)
    return launched
  }
}

/**
 * On Windows, electron-updater takes the first installer of a feed that names none for the running architecture, so a
 * release without the arm64 installer would replace an arm64 Mousse with the x64 app, which then stays x64. This
 * counts such a release as no update.
 */
export function requireArm64Installer(autoUpdater: Pick<AppUpdater, 'isUpdateSupported'>): void {
  const isSupported = autoUpdater.isUpdateSupported
  autoUpdater.isUpdateSupported = (info) => info.files.some(({ url }) => url.endsWith('-arm64.exe')) && isSupported(info)
}

/** How long Squirrel.Mac may take to unpack and check a macOS update once the install starts. */
export const MAC_STAGE_TIMEOUT_MS = 10 * 60_000

interface SquirrelMac {
  once(event: 'update-downloaded', listener: () => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
  removeListener(event: 'update-downloaded' | 'error', listener: (...args: never[]) => void): unknown
}

/**
 * electron-updater on macOS hands the downloaded zip to Squirrel.Mac when the install starts, and Mousse quits only
 * once Squirrel has unpacked the new app and checked its signature. That can outlast the install's quit deadline, and
 * a refusal (another signer, Mousse running from a read-only disk image) arrives after `quitAndInstall` returned.
 * This makes `quitAndInstall` resolve once Squirrel has the update, so the deadline starts only then, and resolve
 * false on a refusal, which electron-updater also reports as an 'error' event that fails the install.
 *
 * Squirrel is not given the update before the install: it would then install it on any quit, without the
 * confirmation or the service stopping first.
 */
export function waitForSquirrelOnInstall(autoUpdater: object, timeoutMs = MAC_STAGE_TIMEOUT_MS): void {
  const updater = autoUpdater as unknown as {
    quitAndInstall?: () => void
    nativeUpdater?: SquirrelMac
    squirrelDownloadedUpdate?: boolean
  }
  const native = updater.nativeUpdater
  if (!native || typeof updater.quitAndInstall !== 'function') return
  const quitAndInstall = updater.quitAndInstall.bind(autoUpdater)
  ;(updater as unknown as { quitAndInstall: () => boolean | Promise<boolean> }).quitAndInstall = () => {
    // Squirrel already has it: electron-updater quits at once.
    if (updater.squirrelDownloadedUpdate) {
      quitAndInstall()
      return true
    }
    return new Promise<boolean>((resolve, reject) => {
      const settle = (outcome: boolean | Error): void => {
        clearTimeout(timer)
        native.removeListener('update-downloaded', staged)
        native.removeListener('error', refused)
        if (outcome instanceof Error) reject(outcome)
        else resolve(outcome)
      }
      const staged = (): void => settle(true)
      const refused = (): void => settle(false)
      const timer = setTimeout(() => settle(new Error('macOS did not finish preparing the update. Try again.')), timeoutMs)
      timer.unref?.()
      native.once('update-downloaded', staged)
      native.once('error', refused)
      try {
        quitAndInstall()
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}

/**
 * Whether electron-updater's download folder still holds the installer of `version` (every installer's name carries
 * its version, such as `Mousse.Setup.<version>.exe`). Downloading it again then only checks its hash.
 */
export async function isDownloadCached(autoUpdater: object, version: string): Promise<boolean> {
  try {
    const helper = await (autoUpdater as unknown as { getOrCreateDownloadHelper(): Promise<{ cacheDirForPendingUpdate: string }> }).getOrCreateDownloadHelper()
    const info = JSON.parse(readFileSync(join(helper.cacheDirForPendingUpdate, 'update-info.json'), 'utf8')) as { fileName?: unknown }
    if (typeof info.fileName !== 'string' || !info.fileName.includes(version)) return false
    return existsSync(join(helper.cacheDirForPendingUpdate, info.fileName))
  } catch {
    return false
  }
}
