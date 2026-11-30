import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isDownloadCached, reportInstallerLaunch, waitForSquirrelOnInstall } from '../../src/main/updates/electronUpdaterAdapters'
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
 * electron-updater's MacUpdater, as in 6.x with autoInstallOnAppQuit off: Squirrel.Mac takes the downloaded zip only
 * when quitAndInstall asks it to, and the app quits once Squirrel has it. Its native errors are forwarded as 'error'.
 */
class FakeMacUpdater extends EventEmitter {
  nativeUpdater = Object.assign(new EventEmitter(), { checks: 0, checkForUpdates: () => void this.nativeUpdater.checks++ })
  squirrelDownloadedUpdate = false
  quits = 0
  constructor() {
    super()
    this.nativeUpdater.on('error', (error) => this.emit('error', error))
    this.nativeUpdater.on('update-downloaded', () => (this.squirrelDownloadedUpdate = true))
  }
  quitAndInstall(): void {
    if (this.squirrelDownloadedUpdate) this.quits++
    else {
      this.nativeUpdater.on('update-downloaded', () => this.quits++)
      this.nativeUpdater.checkForUpdates()
    }
  }
}

const macInstall = (updater: FakeMacUpdater) => (updater as unknown as Pick<UpdaterBackend, 'quitAndInstall'>).quitAndInstall(true, true)

describe('electron-updater adapters', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('on macOS, the install settles once Squirrel has the update, not when the call returns', async () => {
    const updater = new FakeMacUpdater()
    waitForSquirrelOnInstall(updater)
    let settled = false
    const install = Promise.resolve(macInstall(updater)).then((launched) => ((settled = true), launched))
    expect(updater.nativeUpdater.checks).toBe(1)
    await Promise.resolve()
    expect(settled).toBe(false)
    updater.nativeUpdater.emit('update-downloaded')
    await expect(install).resolves.toBe(true)
    expect(updater.quits).toBe(1)
  })

  it('on macOS, an update Squirrel refuses settles as not launched, after the error reached the updater', async () => {
    const updater = new FakeMacUpdater()
    waitForSquirrelOnInstall(updater)
    const seen: string[] = []
    updater.on('error', (error: Error) => seen.push(error.message))
    const install = macInstall(updater)
    updater.nativeUpdater.emit('error', new Error('Code signature did not match'))
    await expect(install).resolves.toBe(false)
    expect(seen).toEqual(['Code signature did not match'])
    expect(updater.quits).toBe(0)
  })

  it('on macOS, a Squirrel that never answers fails the install', async () => {
    const updater = new FakeMacUpdater()
    waitForSquirrelOnInstall(updater, 10)
    await expect(macInstall(updater)).rejects.toThrow('macOS did not finish preparing the update')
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
