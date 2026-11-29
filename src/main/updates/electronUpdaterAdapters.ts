import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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

/** How long Squirrel.Mac may take to unpack and check a downloaded macOS update. */
export const MAC_STAGE_TIMEOUT_MS = 10 * 60_000

interface SquirrelMac {
  checkForUpdates(): void
  once(event: 'update-downloaded', listener: () => void): unknown
  once(event: 'error', listener: (error: Error) => void): unknown
  removeListener(event: 'update-downloaded' | 'error', listener: (...args: never[]) => void): unknown
}

/**
 * electron-updater on macOS hands the downloaded zip to Squirrel.Mac only once the install starts. Squirrel then
 * unpacks the new app and checks its signature before Mousse quits, which can outlast the install's quit deadline,
 * and a refusal (another signer, Mousse running from a read-only disk image) arrives after the install was reported
 * started. This has Squirrel take the update as the last step of the download instead: a finished download installs
 * at once, and a refused update fails the download with Squirrel's reason.
 */
export function stageMacUpdateOnDownload(autoUpdater: object, timeoutMs = MAC_STAGE_TIMEOUT_MS): void {
  const updater = autoUpdater as unknown as { downloadUpdate?: () => Promise<unknown>; nativeUpdater?: SquirrelMac }
  const native = updater.nativeUpdater
  if (!native || typeof updater.downloadUpdate !== 'function') return
  const download = updater.downloadUpdate.bind(autoUpdater)
  updater.downloadUpdate = async () => {
    // electron-updater serves the zip to Squirrel from a local server it starts when the download finishes.
    const files = await download()
    await new Promise<void>((resolve, reject) => {
      const settle = (error?: Error): void => {
        clearTimeout(timer)
        native.removeListener('update-downloaded', staged)
        native.removeListener('error', failed)
        if (error) reject(error)
        else resolve()
      }
      const staged = (): void => settle()
      const failed = (error: Error): void => settle(error)
      const timer = setTimeout(() => settle(new Error('macOS did not finish preparing the update. Try again.')), timeoutMs)
      timer.unref?.()
      native.once('update-downloaded', staged)
      native.once('error', failed)
      try {
        native.checkForUpdates()
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)))
      }
    })
    return files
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
