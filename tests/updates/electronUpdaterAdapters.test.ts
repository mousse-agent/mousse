import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isDownloadCached, reportInstallerLaunch, stageMacUpdateOnDownload } from '../../src/main/updates/electronUpdaterAdapters'
import type { UpdaterBackend } from '../../src/main/updates/DesktopUpdater'

/** electron-updater's BaseUpdater install path, as in 6.x: a second call is ignored until the first one clears. */
class FakeBaseUpdater {
  quitAndInstallCalled = false
  spawned = 0
  install(_isSilent?: boolean, _isForceRunAfter?: boolean): boolean {
    if (this.quitAndInstallCalled) return false
    this.quitAndInstallCalled = true
    this.spawned += 1
    return true
  }
  quitAndInstall(isSilent = false, isForceRunAfter = false): void {
    const installed = this.install(isSilent, isForceRunAfter)
    if (!installed) this.quitAndInstallCalled = false
  }
}

/**
 * electron-updater's MacUpdater, as in 6.x with autoInstallOnAppQuit off: the download ends by serving the zip to
 * Squirrel.Mac, which takes it only on checkForUpdates; quitAndInstall quits at once only after Squirrel has it.
 */
class FakeMacUpdater {
  nativeUpdater = Object.assign(new EventEmitter(), { checks: 0, checkForUpdates: () => void this.nativeUpdater.checks++ })
  squirrelDownloadedUpdate = false
  quitNow = 0
  waitedForSquirrel = 0
  constructor() {
    this.nativeUpdater.on('update-downloaded', () => (this.squirrelDownloadedUpdate = true))
  }
  async downloadUpdate(): Promise<string[]> {
    return ['/cache/Mousse-1.0.0-arm64-mac.zip']
  }
  quitAndInstall(): void {
    if (this.squirrelDownloadedUpdate) this.quitNow++
    else this.waitedForSquirrel++
  }
}

describe('electron-updater adapters', () => {
  it('on macOS, a download ends once Squirrel has the update, so the install quits at once', async () => {
    const updater = new FakeMacUpdater()
    stageMacUpdateOnDownload(updater)
    let done = false
    const download = updater.downloadUpdate().then((files) => ((done = true), files))
    await vi.waitFor(() => expect(updater.nativeUpdater.checks).toBe(1))
    expect(done).toBe(false)
    updater.nativeUpdater.emit('update-downloaded')
    await expect(download).resolves.toEqual(['/cache/Mousse-1.0.0-arm64-mac.zip'])
    updater.quitAndInstall()
    expect(updater).toMatchObject({ quitNow: 1, waitedForSquirrel: 0 })
  })

  it('on macOS, an update Squirrel refuses fails the download with its reason', async () => {
    const updater = new FakeMacUpdater()
    stageMacUpdateOnDownload(updater)
    const download = updater.downloadUpdate()
    await vi.waitFor(() => expect(updater.nativeUpdater.checks).toBe(1))
    updater.nativeUpdater.emit('error', new Error('Code signature did not match'))
    await expect(download).rejects.toThrow('Code signature did not match')
    expect(updater.nativeUpdater.listenerCount('error')).toBe(0)
  })

  it('on macOS, a Squirrel that never answers fails the download', async () => {
    const updater = new FakeMacUpdater()
    stageMacUpdateOnDownload(updater, 10)
    await expect(updater.downloadUpdate()).rejects.toThrow('macOS did not finish preparing the update')
  })

  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('reports whether quitAndInstall launched the installer', () => {
    const updater = new FakeBaseUpdater()
    reportInstallerLaunch(updater)
    const backend = updater as unknown as Pick<UpdaterBackend, 'quitAndInstall'>
    expect(backend.quitAndInstall(true, true)).toBe(true)
    // The installer failed late and Mousse carried on: electron-updater still marks the first call as running.
    expect(backend.quitAndInstall(true, true)).toBe(false)
    // That ignored call cleared the mark, so the next try launches again.
    expect(backend.quitAndInstall(true, true)).toBe(true)
    expect(updater.spawned).toBe(2)
  })

  it('knows whether the installer of a version is still in the download folder', async () => {
    const pending = mkdtempSync(join(tmpdir(), 'mousse-updater-pending-'))
    dirs.push(pending)
    const updater = { getOrCreateDownloadHelper: async () => ({ cacheDirForPendingUpdate: pending }) }
    expect(await isDownloadCached(updater, '0.1.3-nightly.20261111.64')).toBe(false)
    writeFileSync(join(pending, 'update-info.json'), JSON.stringify({ fileName: 'Mousse.Setup.0.1.3-nightly.20261111.64.exe', sha512: 'x' }))
    expect(await isDownloadCached(updater, '0.1.3-nightly.20261111.64')).toBe(false)
    writeFileSync(join(pending, 'Mousse.Setup.0.1.3-nightly.20261111.64.exe'), 'installer')
    expect(await isDownloadCached(updater, '0.1.3-nightly.20261111.64')).toBe(true)
    expect(await isDownloadCached(updater, '0.1.3-nightly.20261112.65')).toBe(false)
    expect(await isDownloadCached({}, '0.1.3-nightly.20261111.64')).toBe(false)
  })
})
