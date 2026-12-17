import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHECK_INTERVAL_MS,
  DesktopUpdater,
  FIRST_CHECK_DELAY_MS,
  FOCUS_CHECK_MIN_GAP_MS,
  RETRY_CHECK_DELAY_MS,
  type UpdaterBackend
} from '../../src/main/updates/DesktopUpdater'
import { updaterRecordFile, type UpdaterRecord, type UpdaterRecordStore } from '../../src/main/updates/updaterRecord'
import { compareVersions } from '../../src/shared/net/version'
import type { UpdateState } from '../../src/shared/updates'

type Listener = (value: never) => void

class FakeBackend implements UpdaterBackend {
  autoDownload = true
  autoInstallOnAppQuit = true
  allowPrerelease = false
  allowDowngrade = true
  fullChangelog = false
  channel: string | null = null
  /** Backend checks: a nightly build checks the stable and the nightly feed each time. */
  checks = 0
  next: Awaited<ReturnType<UpdaterBackend['checkForUpdates']>> | Error = null
  downloadResult: Promise<unknown> = Promise.resolve([])
  installs: Array<[boolean | undefined, boolean | undefined]> = []
  installError: Error | undefined
  /** Reported after quitAndInstall returns, as a failed installer spawn is. */
  lateInstallError: Error | undefined
  /** What quitAndInstall reports: false when electron-updater ignored the call. */
  launched: boolean | undefined = true
  /** Versions whose installer is still in the download folder. */
  cached = new Set<string>()
  /**
   * When set, checks answer from these releases (hand-authored after electron-updater 6.8.9's GitHub provider): the
   * stable feed has the newest stable release, the nightly feed (channel 'nightly' with prereleases) the newest
   * nightly only. A check that offers an update becomes what a download fetches; one that offers none, or fails,
   * leaves it. A feed set to an error fails with it.
   */
  releases: { stable?: string | Error; nightly?: string | Error } | undefined
  /** Runs before each check, to change the releases between the checks of one update check. */
  beforeCheck: (() => void) | undefined
  currentVersion = ''
  held: string | undefined
  downloaded: Array<string | undefined> = []
  private listeners = new Map<string, Listener[]>()

  async checkForUpdates() {
    this.checks += 1
    this.beforeCheck?.()
    if (this.releases) {
      const version = this.releases[this.channel === 'nightly' && this.allowPrerelease ? 'nightly' : 'stable']
      if (version instanceof Error) throw version
      if (!version) throw Object.assign(new Error('No published versions on GitHub'), { code: 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' })
      const isUpdateAvailable = compareVersions(version, this.currentVersion) === 1
      if (isUpdateAvailable) this.held = version
      return { isUpdateAvailable, updateInfo: { version } }
    }
    if (this.next instanceof Error) throw this.next
    return this.next
  }
  downloadUpdate() {
    if (this.releases) this.downloaded.push(this.held)
    return this.downloadResult
  }
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.installs.push([isSilent, isForceRunAfter])
    if (this.installError) this.emit('error', this.installError)
    const late = this.lateInstallError
    if (late) queueMicrotask(() => this.emit('error', late))
    return this.launched
  }
  async isDownloadCached(version: string) {
    return this.cached.has(version)
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
    return this
  }
  emit(event: string, value: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never)
  }
  offer(version: string, releaseNotes?: string, releaseName?: string) {
    this.next = { isUpdateAvailable: true, updateInfo: { version, releaseNotes, ...(releaseName ? { releaseName } : {}) } }
  }
}

function memoryStore(initial: UpdaterRecord = {}): UpdaterRecordStore & { record: UpdaterRecord } {
  return {
    record: initial,
    read() { return this.record },
    write(record) { this.record = record }
  }
}

function setup(options: { version?: string; store?: ReturnType<typeof memoryStore>; disabledReason?: string; prepareInstall?: () => Promise<void>; lock?: () => (() => void) | null } = {}) {
  vi.useFakeTimers()
  const backend = new FakeBackend()
  backend.currentVersion = options.version ?? '0.1.2-nightly.20261021.2'
  const store = options.store ?? memoryStore()
  const states: UpdateState[] = []
  const hooks = { prepared: 0, recovered: 0 }
  const updater = new DesktopUpdater({
    currentVersion: options.version ?? '0.1.2-nightly.20261021.2',
    repositoryUrl: 'https://github.com/mousse-agent/mousse',
    ...(options.disabledReason ? { disabledReason: options.disabledReason } : {}),
    store,
    loadBackend: async () => backend,
    prepareInstall: options.prepareInstall ?? (async () => { hooks.prepared += 1 }),
    recoverInstall: async () => { hooks.recovered += 1 },
    onState: (state) => states.push(state),
    ...(options.lock ? { lock: options.lock } : {}),
    now: () => Date.now(),
    random: () => 0.5
  })
  return { backend, store, states, hooks, updater }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('DesktopUpdater', () => {
  it('waits before the first check, follows the build channel and never downloads on its own', async () => {
    const { backend, updater } = setup()
    updater.start()
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS - 1)
    expect(backend.checks).toBe(0)
    backend.offer('0.1.2-nightly.20261022.3', '<ul><li>fix: a</li></ul>')
    await vi.advanceTimersByTimeAsync(1)
    expect(backend.checks).toBe(2)
    expect(backend).toMatchObject({ channel: 'nightly', allowPrerelease: true, fullChangelog: true, allowDowngrade: false, autoDownload: false, autoInstallOnAppQuit: false })
    expect(updater.getState()).toMatchObject({
      phase: 'available',
      availableVersion: '0.1.2-nightly.20261022.3',
      releaseNotes: [{ version: '0.1.2-nightly.20261022.3', items: ['fix: a'], totalItems: 1 }]
    })
    await vi.advanceTimersByTimeAsync(CHECK_INTERVAL_MS)
    expect(backend.checks).toBe(4)
    updater.dispose()
  })

  it('keeps background failures quiet and backs off, but reports a failed check the user asked for', async () => {
    const { backend, updater } = setup()
    backend.next = new Error('net::ERR_INTERNET_DISCONNECTED\nstack')
    updater.start()
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS)
    expect(updater.getState().phase).toBe('idle')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(backend.checks).toBe(4)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(backend.checks).toBe(4)
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { message: 'net::ERR_INTERNET_DISCONNECTED', during: 'check' } })
    updater.dispose()
  })

  it('treats a release without update files as up to date', async () => {
    const { backend, updater } = setup({ version: '0.1.2' })
    backend.next = Object.assign(new Error('Cannot find latest.yml'), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' })
    await updater.check(true)
    expect(backend).toMatchObject({ channel: 'latest', allowPrerelease: false, allowDowngrade: false })
    expect(updater.getState().phase).toBe('up-to-date')
    updater.dispose()
  })

  it('checks on focus only when the last check is old enough', async () => {
    const { backend, updater } = setup()
    updater.noteFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(backend.checks).toBe(0)
    await updater.check()
    updater.noteFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(backend.checks).toBe(2)
    vi.setSystemTime(Date.now() + FOCUS_CHECK_MIN_GAP_MS)
    updater.noteFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(backend.checks).toBe(4)
    updater.dispose()
  })

  it('throttles download progress and keeps a downloaded update instead of checking again', async () => {
    const { backend, states, updater } = setup()
    backend.offer('0.1.2-nightly.20261022.3')
    await updater.check()
    let finish!: () => void
    backend.downloadResult = new Promise<void>((resolve) => { finish = resolve })
    const download = updater.download()
    await vi.advanceTimersByTimeAsync(0)
    const before = states.length
    for (const percent of [1.2, 2.5, 3.9]) backend.emit('download-progress', { percent })
    expect(states.length).toBe(before)
    vi.setSystemTime(Date.now() + 1_000)
    backend.emit('download-progress', { percent: 40.6 })
    expect(states.at(-1)!.downloadPercent).toBe(40)
    finish()
    await download
    expect(updater.getState()).toMatchObject({ phase: 'downloaded', downloadPercent: 100 })
    await updater.check(true)
    expect(backend.checks).toBe(2)
    updater.dispose()
  })

  it('downloads again when the user retries after a failed download', async () => {
    const { backend, updater } = setup()
    backend.offer('0.1.2-nightly.20261022.3')
    await updater.check()
    backend.downloadResult = Promise.reject(new Error('net::ERR_CONNECTION_RESET'))
    await updater.download()
    expect(updater.getState()).toMatchObject({ phase: 'error', availableVersion: '0.1.2-nightly.20261022.3', error: { during: 'download' } })
    backend.downloadResult = Promise.resolve([])
    await updater.download()
    expect(updater.getState()).toMatchObject({ phase: 'downloaded', downloadPercent: 100 })
    expect(updater.getState().error).toBeUndefined()
  })

  it('records the install, stops the service, then installs silently and restarts', async () => {
    const { backend, store, hooks, updater } = setup()
    backend.offer('0.1.2-nightly.20261022.3')
    await updater.check()
    await updater.download()
    await updater.install()
    expect(hooks.prepared).toBe(1)
    expect(backend.installs).toEqual([[true, true]])
    expect(store.record.install).toMatchObject({ from: '0.1.2-nightly.20261021.2', to: '0.1.2-nightly.20261022.3' })
    expect(updater.getState().phase).toBe('installing')
    updater.dispose()
  })

  it.each([
    ['the service does not stop', async () => { throw new Error('The background service did not stop') }, undefined],
    ['the installer fails to start', undefined, new Error('spawn EACCES')]
  ])('recovers when %s and keeps the download for a retry', async (_case, prepareInstall, installError) => {
    const { backend, store, hooks, updater } = setup(prepareInstall ? { prepareInstall } : {})
    backend.offer('0.1.2-nightly.20261022.3')
    if (installError) backend.installError = installError
    await updater.check()
    await updater.download()
    await updater.install()
    await vi.advanceTimersByTimeAsync(0)
    expect(hooks.recovered).toBe(1)
    expect(store.record.install).toBeUndefined()
    expect(updater.getState()).toMatchObject({ phase: 'downloaded', error: { during: 'install' } })
    updater.dispose()
  })

  it('keeps the install record when the installer fails while Mousse is already quitting', async () => {
    const { backend, store, hooks, updater } = setup()
    backend.offer('0.1.2-nightly.20261022.3')
    backend.lateInstallError = new Error('spawn ENOENT')
    await updater.check()
    await updater.download()
    await updater.install()
    await vi.advanceTimersByTimeAsync(0)
    expect(hooks.recovered).toBe(0)
    expect(store.record.install).toMatchObject({ to: '0.1.2-nightly.20261022.3' })
    expect(updater.getState().phase).toBe('installing')
    updater.dispose()
  })

  it('keeps an offered update on screen through a failed check the user asked for', async () => {
    const { backend, states, updater } = setup()
    backend.offer('0.1.2-nightly.20261022.3')
    await updater.check()
    backend.next = new Error('getaddrinfo ENOTFOUND github.com')
    const before = states.length
    await updater.check(true)
    expect(states.slice(before).map((state) => state.phase)).not.toContain('checking')
    expect(updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.1.2-nightly.20261022.3' })
    updater.dispose()
  })

  it('drops stable notes that belong to another release', async () => {
    const { backend, updater } = setup({ version: '0.1.2' })
    backend.offer('0.1.3', '<ul><li>a nightly change</li></ul>', 'Mousse 0.1.4-nightly.20261101.9')
    await updater.check()
    expect(updater.getState().releaseNotes).toEqual([])
    backend.offer('0.1.3', '<ul><li>stable change</li></ul>', 'Mousse v0.1.3')
    await updater.check()
    expect(updater.getState().releaseNotes[0]!.items).toEqual(['stable change'])
    updater.dispose()
  })

  it('counts a failed background check, so focus checks resume after starting offline', async () => {
    const { backend, updater } = setup()
    backend.next = new Error('offline')
    await updater.check()
    expect(updater.getState().lastCheckedAt).toBeDefined()
    backend.offer('0.1.2-nightly.20261022.3')
    vi.setSystemTime(Date.now() + FOCUS_CHECK_MIN_GAP_MS)
    updater.noteFocus()
    await vi.advanceTimersByTimeAsync(0)
    expect(updater.getState().phase).toBe('available')
    updater.dispose()
  })

  it.each([
    ['still on the old version', '0.1.2-nightly.20261021.2', '0.1.2-nightly.20261022.3'],
    ['on the new version', '0.1.2-nightly.20261022.3', undefined]
  ])('after an install, a launch %s reports whether it applied', (_case, version, notApplied) => {
    const store = memoryStore({ channel: 'stable', install: { from: '0.1.2-nightly.20261021.2', to: '0.1.2-nightly.20261022.3', at: 1 } })
    const { updater } = setup({ version, store })
    expect(updater.getState().notAppliedVersion).toBe(notApplied)
    expect(updater.getState().channel).toBe('stable')
    expect(store.record).toEqual({ channel: 'stable' })
  })

  it('after an update did not install, checks soon and offers Restart to update for it again', async () => {
    const store = memoryStore({ install: { from: '0.1.2-nightly.20261021.2', to: '0.1.2-nightly.20261022.3', at: 1 } })
    const { backend, updater } = setup({ store })
    backend.offer('0.1.2-nightly.20261022.3')
    backend.cached.add('0.1.2-nightly.20261022.3')
    updater.start()
    await vi.advanceTimersByTimeAsync(RETRY_CHECK_DELAY_MS * 1.1)
    expect(backend.checks).toBe(2)
    expect(updater.getState()).toMatchObject({ phase: 'downloaded', availableVersion: '0.1.2-nightly.20261022.3', notAppliedVersion: '0.1.2-nightly.20261022.3' })
    await updater.install()
    expect(backend.installs).toEqual([[true, true]])
    expect(updater.getState().notAppliedVersion).toBeUndefined()
    updater.dispose()
  })

  it('offers the update that did not install, without downloading it, when its file is gone', async () => {
    const store = memoryStore({ install: { from: '0.1.2-nightly.20261021.2', to: '0.1.2-nightly.20261022.3', at: 1 } })
    const { backend, updater } = setup({ store })
    backend.offer('0.1.2-nightly.20261022.3')
    const download = vi.spyOn(backend, 'downloadUpdate')
    await updater.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(updater.getState()).toMatchObject({ phase: 'available', notAppliedVersion: '0.1.2-nightly.20261022.3' })
    expect(download).not.toHaveBeenCalled()
    updater.dispose()
  })

  it('a newer release than the one that did not install is offered, not downloaded', async () => {
    const store = memoryStore({ install: { from: '0.1.2-nightly.20261021.2', to: '0.1.2-nightly.20261022.3', at: 1 } })
    const { backend, updater } = setup({ store })
    backend.offer('0.1.2-nightly.20261023.4')
    await updater.check()
    await vi.advanceTimersByTimeAsync(0)
    expect(updater.getState().phase).toBe('available')
    updater.dispose()
  })

  it('tells main once the installer is starting, and not when it could not start or the call was ignored', async () => {
    for (const [installError, launched] of [[undefined, true], [new Error('spawn EACCES'), true], [undefined, false]] as const) {
      const started = vi.fn()
      const backend = new FakeBackend()
      backend.launched = launched
      if (installError) backend.installError = installError
      const updater = new DesktopUpdater({
        currentVersion: '0.1.2-nightly.20261021.2',
        repositoryUrl: 'https://github.com/mousse-agent/mousse',
        store: memoryStore(),
        loadBackend: async () => backend,
        prepareInstall: async () => undefined,
        recoverInstall: async () => undefined,
        onInstallStarted: started,
        onState: () => undefined
      })
      backend.offer('0.1.2-nightly.20261022.3')
      await updater.check()
      await updater.download()
      await updater.install()
      expect(started).toHaveBeenCalledTimes(installError || !launched ? 0 : 1)
      // An ignored call is a failed install: it can be tried again.
      if (!launched) expect(updater.getState()).toMatchObject({ phase: 'downloaded', error: { during: 'install', message: 'The installer did not start. Try again.' } })
      updater.dispose()
    }
  })

  it('on macOS, tells main the installer is starting only once macOS has the update, and recovers once when it refuses', async () => {
    for (const refused of [false, true]) {
      const started = vi.fn()
      let recovered = 0
      const backend = new FakeBackend()
      let finish!: (launched: boolean) => void
      // As waitForSquirrelOnInstall makes electron-updater's MacUpdater: a refusal is an 'error' event, then false.
      backend.quitAndInstall = () => new Promise<boolean>((resolve) => (finish = resolve))
      const updater = new DesktopUpdater({
        currentVersion: '0.1.2-nightly.20261021.2',
        repositoryUrl: 'https://github.com/mousse-agent/mousse',
        store: memoryStore(),
        loadBackend: async () => backend,
        prepareInstall: async () => undefined,
        recoverInstall: async () => void recovered++,
        onInstallStarted: started,
        onState: () => undefined
      })
      backend.offer('0.1.2-nightly.20261022.3')
      await updater.check()
      await updater.download()
      const install = updater.install()
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      expect(started).not.toHaveBeenCalled()
      if (refused) backend.emit('error', new Error('Code signature did not match'))
      finish(!refused)
      await install
      expect(started).toHaveBeenCalledTimes(refused ? 0 : 1)
      expect(recovered).toBe(refused ? 1 : 0)
      if (refused) expect(updater.getState()).toMatchObject({ phase: 'downloaded', error: { during: 'install', message: 'Code signature did not match' } })
      updater.dispose()
    }
  })

  it('switching channel saves the choice and checks the new channel without downgrading', async () => {
    const { backend, store, updater } = setup()
    await updater.check()
    backend.next = { isUpdateAvailable: false, updateInfo: { version: '0.1.1' } }
    await updater.setChannel('stable')
    expect(store.record.channel).toBe('stable')
    expect(backend).toMatchObject({ channel: 'latest', allowPrerelease: false, allowDowngrade: false, fullChangelog: false })
    expect(updater.getState()).toMatchObject({ channel: 'stable', phase: 'up-to-date' })
    updater.dispose()
  })

  it('a stable build follows stable even when a nightly saved the nightly channel, and refuses to switch', async () => {
    const store = memoryStore({ channel: 'nightly' })
    const { backend, updater } = setup({ version: '0.1.2', store })
    expect(updater.getState().channel).toBe('stable')
    backend.next = { isUpdateAvailable: false, updateInfo: { version: '0.1.2' } }
    await updater.check()
    expect(backend).toMatchObject({ channel: 'latest', allowPrerelease: false, allowDowngrade: false, fullChangelog: false })
    await updater.setChannel('nightly')
    expect(updater.getState().channel).toBe('stable')
    expect(backend).toMatchObject({ channel: 'latest', allowPrerelease: false })
    updater.dispose()
  })

  it.each([
    // [case, running build, newest stable release, newest nightly, offered]
    ['a nightly is offered a stable release newer than every nightly', '0.2.1-nightly.20261216.310', '0.3.0', '0.2.1-nightly.20261216.310', '0.3.0'],
    ['a nightly is offered a stable release newer than a newer nightly', '0.2.1-nightly.20261216.310', '0.3.0', '0.2.1-nightly.20261216.312', '0.3.0'],
    ['a nightly is offered a nightly newer than the stable release', '0.2.1-nightly.20261216.310', '0.3.0', '0.3.1-nightly.20261217.311', '0.3.1-nightly.20261217.311'],
    ['a nightly is offered a newer nightly before any stable release', '0.2.1-nightly.20261216.310', undefined, '0.2.1-nightly.20261216.312', '0.2.1-nightly.20261216.312'],
    ['a nightly newer than both is up to date', '0.3.1-nightly.20261217.311', '0.3.0', '0.3.1-nightly.20261217.311', undefined],
    ['a stable build is never offered a nightly', '0.3.0', '0.3.0', '0.3.1-nightly.20261217.311', undefined],
    ['a stable build is offered a newer stable release', '0.3.0', '0.3.1', '0.3.2-nightly.20261218.320', '0.3.1']
  ])('%s, and downloads that build', async (_case, version, stable, nightly, offered) => {
    const { backend, updater } = setup({ version })
    backend.releases = { ...(stable ? { stable } : {}), nightly }
    await updater.check(true)
    expect(updater.getState()).toMatchObject(offered ? { phase: 'available', availableVersion: offered } : { phase: 'up-to-date' })
    expect(backend.allowDowngrade).toBe(false)
    if (offered) {
      await updater.download()
      expect(backend.downloaded).toEqual([offered])
    }
    updater.dispose()
  })

  it('a stable build installed from the nightly channel keeps following nightlies', async () => {
    const store = memoryStore()
    const first = setup({ version: '0.2.1-nightly.20261216.310', store })
    first.backend.releases = { stable: '0.3.0', nightly: '0.2.1-nightly.20261216.310' }
    await first.updater.check(true)
    await first.updater.download()
    await first.updater.install()
    expect(first.backend.installs).toHaveLength(1)
    first.updater.dispose()

    // The next launch runs 0.3.0, and a nightly newer than it is out.
    const second = setup({ version: '0.3.0', store })
    expect(second.updater.getState()).toMatchObject({ channel: 'nightly' })
    expect(second.updater.getState().notAppliedVersion).toBeUndefined()
    second.backend.releases = { stable: '0.3.0', nightly: '0.3.1-nightly.20261217.311' }
    await second.updater.check(true)
    expect(second.updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.3.1-nightly.20261217.311' })
    second.updater.dispose()

    // Another stable build in the same user data folder, such as one installed by hand, still follows stable.
    const other = setup({ version: '0.3.1', store })
    expect(other.updater.getState()).toMatchObject({ channel: 'stable' })
    other.updater.dispose()
  })

  it('a nightly is offered nightlies when the repository has no stable release yet', async () => {
    const { backend, updater } = setup({ version: '0.2.1-nightly.20261216.310' })
    // What electron-updater 6.8.9 reports when /releases/latest answers 404.
    const noStable = Object.assign(
      new Error('Cannot parse releases feed: Error: Unable to find latest version on GitHub (https://github.com/mousse-agent/mousse/releases/latest), please ensure a production release exists: HttpError: 404'),
      { code: 'ERR_UPDATER_INVALID_RELEASE_FEED' }
    )
    backend.releases = { stable: noStable, nightly: '0.2.1-nightly.20261216.312' }
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.2.1-nightly.20261216.312' })
    backend.releases = { stable: noStable, nightly: '0.2.1-nightly.20261216.310' }
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'up-to-date' })
    updater.dispose()
  })

  it('offers and downloads the stable release when the nightly check fails after it', async () => {
    const { backend, updater } = setup({ version: '0.2.1-nightly.20261216.310' })
    backend.releases = { nightly: '0.2.1-nightly.20261216.312' }
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.2.1-nightly.20261216.312' })
    backend.releases = { stable: '0.3.0', nightly: new Error('net::ERR_INTERNET_DISCONNECTED') }
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.3.0' })
    await updater.download()
    expect(backend.downloaded).toEqual(['0.3.0'])
    updater.dispose()
  })

  it.each([
    ['a server error', Object.assign(new Error('Cannot parse releases feed: Error: Unable to find latest version on GitHub (https://github.com/mousse-agent/mousse/releases/latest), please ensure a production release exists: HttpError: 502 Bad Gateway'), { code: 'ERR_UPDATER_INVALID_RELEASE_FEED' })],
    ['a network error', new Error('net::ERR_CONNECTION_RESET')]
  ])('a failed stable check with %s is an error, not up to date, when nightly offers nothing', async (_case, failure) => {
    const { backend, updater } = setup({ version: '0.2.1-nightly.20261216.310' })
    backend.releases = { stable: failure, nightly: '0.2.1-nightly.20261216.310' }
    updater.start()
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS)
    expect(updater.getState().phase).not.toBe('up-to-date')
    expect(backend.checks).toBe(2)
    // Retried on the usual schedule.
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(backend.checks).toBe(4)
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { during: 'check' } })
    updater.dispose()
  })

  it('logs a failed nightly check and keeps the stable offer', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { backend, updater } = setup({ version: '0.2.1-nightly.20261216.310' })
    backend.releases = { stable: '0.3.0', nightly: new Error('net::ERR_CONNECTION_RESET') }
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.3.0' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Nightly update check failed'), 'net::ERR_CONNECTION_RESET')
    warn.mockRestore()
    updater.dispose()
  })

  it('reports a failed nightly check when stable offers nothing', async () => {
    const { backend, updater } = setup({ version: '0.2.1-nightly.20261216.310' })
    backend.releases = { stable: '0.2.0', nightly: new Error('net::ERR_INTERNET_DISCONNECTED') }
    await updater.check(true)
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { message: 'net::ERR_INTERNET_DISCONNECTED', during: 'check' } })
    updater.dispose()
  })

  it.each([
    ['finds nothing', undefined],
    ['fails', new Error('net::ERR_INTERNET_DISCONNECTED')]
  ])('keeps the nightly offer when stable won but its second check %s', async (_case, second) => {
    const { backend, updater } = setup({ version: '0.2.1-nightly.20261216.310' })
    backend.releases = { stable: '0.3.0', nightly: '0.2.1-nightly.20261216.312' }
    backend.beforeCheck = () => {
      if (backend.checks === 3) backend.releases = { ...(second ? { stable: second } : {}), nightly: '0.2.1-nightly.20261216.312' }
    }
    await updater.check(true)
    expect(backend.checks).toBe(3)
    expect(updater.getState()).toMatchObject({ phase: 'available', availableVersion: '0.2.1-nightly.20261216.312' })
    await updater.download()
    expect(backend.downloaded).toEqual(['0.2.1-nightly.20261216.312'])
    updater.dispose()
  })

  it.each([
    ['preparing the install fails', async () => { throw new Error('busy') }, false],
    ['the installer starts but the update does not apply', undefined, true]
  ])('a stable build following nightlies keeps following them when %s', async (_case, prepareInstall, started) => {
    const store = memoryStore({ stableFromNightly: '0.3.0' })
    const first = setup({ version: '0.3.0', store, ...(prepareInstall ? { prepareInstall } : {}) })
    expect(first.updater.getState().channel).toBe('nightly')
    first.backend.releases = { stable: '0.3.1', nightly: '0.3.1-nightly.20261217.311' }
    await first.updater.check(true)
    expect(first.updater.getState().availableVersion).toBe('0.3.1')
    await first.updater.download()
    await first.updater.install()
    expect(first.backend.installs).toHaveLength(started ? 1 : 0)
    expect(store.record.stableFromNightly).toBe('0.3.0')
    first.updater.dispose()

    // The next launch still runs 0.3.0.
    const second = setup({ version: '0.3.0', store })
    expect(second.updater.getState()).toMatchObject({ channel: 'nightly', ...(started ? { notAppliedVersion: '0.3.1' } : {}) })
    expect(store.record).toEqual({ stableFromNightly: '0.3.0' })
    second.updater.dispose()
  })

  it('does nothing when disabled', async () => {
    const { backend, updater } = setup({ disabledReason: 'Updates on macOS need a signed build.' })
    updater.start()
    await vi.advanceTimersByTimeAsync(FIRST_CHECK_DELAY_MS * 2)
    await updater.check(true)
    expect(backend.checks).toBe(0)
    expect(updater.getState()).toMatchObject({ phase: 'disabled', disabledReason: 'Updates on macOS need a signed build.' })
  })
})

describe('updaterRecordFile', () => {
  let directory: string | undefined
  afterEach(() => {
    if (directory) rmSync(directory, { recursive: true, force: true })
    directory = undefined
  })

  it('round-trips the record and reads a missing or damaged file as empty', () => {
    directory = mkdtempSync(join(tmpdir(), 'mousse-updates-'))
    const path = join(directory, 'nested', 'updates.json')
    const store = updaterRecordFile(path)
    expect(store.read()).toEqual({})
    store.write({ channel: 'nightly', stableFromNightly: '0.3.0', install: { from: 'a', to: 'b', at: 2, fromNightly: true } })
    expect(store.read()).toEqual({ channel: 'nightly', stableFromNightly: '0.3.0', install: { from: 'a', to: 'b', at: 2, fromNightly: true } })
    writeFileSync(path, '{"channel":"beta","install":{"from":1}}')
    expect(store.read()).toEqual({})
    writeFileSync(path, 'not json')
    expect(store.read()).toEqual({})
  })
})

describe('DesktopUpdater for another computer\'s request', () => {
  it('downloads and installs only the exact version asked for', async () => {
    const { backend, updater, hooks } = setup({ version: '0.1.2' })
    backend.offer('0.1.4')
    // The feed offers another: nothing is downloaded.
    expect(await updater.prepareExact('0.1.3')).toEqual({ ok: false, error: 'version_unavailable' })
    expect(updater.getState().phase).toBe('available')
    expect(await updater.prepareExact('0.1.4')).toEqual({ ok: true })
    // A download of another version is never installed in its place.
    expect(await updater.installExact('0.1.3')).toEqual({ ok: false, error: 'version_unavailable' })
    expect(hooks.prepared).toBe(0)
    backend.offer('0.1.5')
    expect(await updater.prepareExact('0.1.5')).toEqual({ ok: false, error: 'version_unavailable' })
    expect(await updater.installExact('0.1.4')).toEqual({ ok: true })
    expect(backend.installs).toHaveLength(1)
  })

  it('does not download while another Mousse sharing the install holds its lock', async () => {
    const { backend, updater } = setup({ version: '0.1.2', lock: () => null })
    const download = vi.spyOn(backend, 'downloadUpdate')
    backend.offer('0.1.4')
    expect(await updater.prepareExact('0.1.4')).toEqual({ ok: false, error: 'busy' })
    expect(download).not.toHaveBeenCalled()
  })

  it('refuses in a build that cannot update itself', async () => {
    const { updater } = setup({ disabledReason: 'Updates on macOS need a signed build.' })
    expect(await updater.prepareExact('0.1.4')).toEqual({ ok: false, error: 'not_accepting' })
  })
})
