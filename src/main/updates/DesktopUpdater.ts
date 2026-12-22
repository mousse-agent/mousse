import { compareVersions } from '../../shared/net/version'
import { channelForVersion, NO_INTEL_MAC_BUILD, type UpdateChannel, type UpdateState } from '../../shared/updates'
import { normalizeReleaseNotes, type RawReleaseNotes } from './releaseNotes'
import type { UpdaterRecord, UpdaterRecordStore } from './updaterRecord'
import type { RemoteUpdateError } from '../../shared/remoteUpdates'

/** The part of electron-updater's `AppUpdater` this module drives. */
export interface UpdaterBackend {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  allowDowngrade: boolean
  fullChangelog: boolean
  channel: string | null
  checkForUpdates(): Promise<{ isUpdateAvailable: boolean; updateInfo: { version: string; releaseName?: string | null; releaseNotes?: RawReleaseNotes } } | null>
  downloadUpdate(): Promise<unknown>
  /**
   * False when this call did not launch the installer (electron-updater ignores a second call). A promise when the
   * installer needs time before Mousse quits (macOS): it settles once the install is under way or has failed.
   */
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): boolean | void | Promise<boolean | void>
  /** Whether the installer of `version` is already downloaded and intact, so downloading it again only checks it. */
  isDownloadCached?(version: string): Promise<boolean>
  on(event: 'download-progress', listener: (progress: { percent: number }) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

export const FIRST_CHECK_DELAY_MS = 15_000
/** The first check after an update did not install. */
export const RETRY_CHECK_DELAY_MS = 3_000
export const CHECK_INTERVAL_MS = 30 * 60_000
/** A window regaining focus checks again only when the last check is at least this old. */
export const FOCUS_CHECK_MIN_GAP_MS = 10 * 60_000
const RETRY_BASE_MS = 5 * 60_000
const RETRY_MAX_MS = 2 * 60 * 60_000
const PROGRESS_EMIT_MS = 1_000
/** Shown while another Mousse sharing this install is downloading or installing an update. */
export const BUSY_MESSAGE = 'Another Mousse that shares this install is updating it.'

/** Failures that mean there is nothing to update to, such as a release without update files. */
const NOTHING_TO_UPDATE = new Set([
  'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND',
  'ERR_UPDATER_NO_PUBLISHED_VERSIONS',
  'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'
])

export interface DesktopUpdaterOptions {
  currentVersion: string
  /** `https://github.com/<owner>/<repo>`, for release links. */
  repositoryUrl: string
  /** Set when this build cannot update itself. */
  disabledReason?: string
  store: UpdaterRecordStore
  /** Loads electron-updater on first use, so startup never pays for it. */
  loadBackend: () => Promise<UpdaterBackend>
  /** Frees the executable for the installer: disconnects clients and stops the background service. */
  prepareInstall: () => Promise<void>
  /** Undoes `prepareInstall` after the installer could not start. */
  recoverInstall: () => Promise<void>
  /** The installer process is starting and Mousse is quitting for it. */
  onInstallStarted?: () => void
  /**
   * One update at a time per install folder, whichever home or computer started it (`installFolderLock`). Taken
   * for a download and an install; null when another Mousse sharing the install is updating it.
   */
  lock?: (purpose: 'download' | 'install') => (() => void) | null
  onState: (state: UpdateState) => void
  now?: () => number
  random?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

type CheckResult = Awaited<ReturnType<UpdaterBackend['checkForUpdates']>>

/**
 * A stable build follows stable, even when a nightly saved a nightly choice in the same user data folder, unless it
 * was installed while following nightlies. A nightly build may follow stable when that was chosen.
 */
function channelFor(currentVersion: string, record: UpdaterRecord): UpdateChannel {
  if (channelForVersion(currentVersion) === 'stable' && record.stableFromNightly !== currentVersion) return 'stable'
  return record.channel ?? 'nightly'
}

function isNothingToUpdate(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && NOTHING_TO_UPDATE.has(code)
}

/**
 * A repository without a stable release: electron-updater 6.8.9 wraps the 404 from /releases/latest as an unreadable
 * feed, so only the message tells it apart from a network or server failure.
 */
function isNoStableRelease(error: unknown): boolean {
  if (isNothingToUpdate(error)) return true
  const message = error instanceof Error ? error.message : ''
  return /Unable to find latest version on GitHub[\s\S]*HttpError: 404\b/.test(message)
}

function errorMessage(error: unknown): string {
  // electron-updater on an Intel Mac, when the feed names only the Apple silicon files.
  if (process.platform === 'darwin' && process.arch === 'x64' && (error as { code?: unknown } | null)?.code === 'ERR_UPDATER_NO_FILES_PROVIDED')
    return NO_INTEL_MAC_BUILD
  const text = error instanceof Error ? error.message : String(error)
  const firstLine = text.split('\n')[0]!.trim()
  return firstLine.length > 200 ? `${firstLine.slice(0, 199)}…` : firstLine
}

/**
 * Checks GitHub Releases for a newer build on the chosen channel, downloads it when asked and
 * hands over to the installer. Checks run 15 s after start, then every 30 min (with jitter), and
 * back off up to 2 h after failures. One action runs at a time.
 */
export class DesktopUpdater {
  private state: UpdateState
  private backendPromise: Promise<UpdaterBackend> | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private timer: unknown = null
  private failures = 0
  /** 'started' once the installer process is launching; Mousse quits right after. */
  private installStep: 'none' | 'starting' | 'started' = 'none'
  private lastProgressEmit = 0
  private installRelease: (() => void) | null = null
  private disposed = false
  private readonly now: () => number
  private readonly random: () => number
  private readonly setTimer: (callback: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(private readonly options: DesktopUpdaterOptions) {
    this.now = options.now ?? Date.now
    this.random = options.random ?? Math.random
    this.setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms).unref())
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout))
    const { install, ...kept } = options.store.read()
    let notAppliedVersion: string | undefined
    if (install) {
      // Still on the version the installer was meant to replace: the update did not apply.
      if (install.from === options.currentVersion && install.to !== options.currentVersion) notAppliedVersion = install.to
      // A stable build installed from the nightly channel keeps following nightlies, once it is running.
      if (install.fromNightly && install.to === options.currentVersion) kept.stableFromNightly = options.currentVersion
      options.store.write(kept)
    }
    this.state = {
      phase: options.disabledReason ? 'disabled' : 'idle',
      currentVersion: options.currentVersion,
      channel: channelFor(options.currentVersion, kept),
      ...(options.disabledReason ? { disabledReason: options.disabledReason } : {}),
      releaseNotes: [],
      omittedReleaseCount: 0,
      ...(notAppliedVersion ? { notAppliedVersion } : {})
    }
  }

  getState(): UpdateState {
    return this.state
  }

  start(): void {
    // After an update did not install, its retry is offered soon after the window opens.
    if (this.state.phase !== 'disabled') this.schedule(this.state.notAppliedVersion ? RETRY_CHECK_DELAY_MS : FIRST_CHECK_DELAY_MS)
  }

  /** A window gained focus. Checks when the last check is old enough. */
  noteFocus(): void {
    const last = this.state.lastCheckedAt
    if (this.disposed || this.state.phase === 'disabled' || last === undefined) return
    if (this.now() - last >= FOCUS_CHECK_MIN_GAP_MS) void this.check()
  }

  /** Checks now. A check the user asked for shows its progress and any failure. */
  check(manual = false): Promise<UpdateState> {
    return this.enqueue(() => this.runCheck(manual))
  }

  download(): Promise<UpdateState> {
    return this.enqueue(() => this.runDownload())
  }

  install(): Promise<UpdateState> {
    return this.enqueue(() => this.runInstall())
  }

  /**
   * Downloads exactly `version` for another computer's request (#476): fails, never downloads another, when this
   * build can't update itself, the feed offers another version, or another version is already downloaded.
   */
  prepareExact(version: string): Promise<{ ok: true } | { ok: false; error: RemoteUpdateError }> {
    return this.enqueue(async () => {
      if (this.disposed || this.state.phase === 'disabled') return { ok: false as const, error: 'not_accepting' as const }
      if (this.state.phase === 'installing') return { ok: false as const, error: 'busy' as const }
      if (this.state.phase !== 'downloaded') {
        await this.runCheck(false)
        if (this.state.availableVersion !== version) return { ok: false as const, error: 'version_unavailable' as const }
        await this.runDownload()
        if (this.state.phase === 'error' && this.state.error?.message === BUSY_MESSAGE) return { ok: false as const, error: 'busy' as const }
      }
      if (this.state.phase !== 'downloaded') return { ok: false as const, error: 'download_failed' as const }
      // A download kept from earlier is another version: never installed in its place.
      return this.state.availableVersion === version ? { ok: true as const } : { ok: false as const, error: 'version_unavailable' as const }
    })
  }

  /** Installs `version` only: the one `prepareExact` downloaded. Anything else is refused. */
  installExact(version: string): Promise<{ ok: true } | { ok: false; error: RemoteUpdateError }> {
    return this.enqueue(async () => {
      if (this.state.phase !== 'downloaded' || this.state.availableVersion !== version)
        return { ok: false as const, error: 'version_unavailable' as const }
      const after = await this.runInstall()
      if (after.phase === 'installing') return { ok: true as const }
      return { ok: false as const, error: after.error?.message === BUSY_MESSAGE ? ('busy' as const) : ('install_failed' as const) }
    })
  }

  setChannel(channel: UpdateChannel): Promise<UpdateState> {
    return this.enqueue(async () => {
      if (['disabled', 'downloading', 'installing'].includes(this.state.phase)) return this.state
      if (channelFor(this.options.currentVersion, { ...this.options.store.read(), channel }) !== channel) return this.state
      this.options.store.write({ ...this.options.store.read(), channel })
      this.update({ channel, phase: 'idle' }, ['availableVersion', 'downloadPercent', 'error'])
      if (this.backendPromise) this.applyChannel(await this.backendPromise)
      return this.runCheck(true)
    })
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== null) this.clearTimer(this.timer)
    this.timer = null
  }

  private async runCheck(manual: boolean): Promise<UpdateState> {
    // A downloaded update stays ready; a newer one is offered after it is installed.
    if (this.disposed || ['disabled', 'downloading', 'downloaded', 'installing'].includes(this.state.phase)) return this.state
    // An update already offered stays on screen while a check runs, whatever the check finds.
    const offered = this.state.availableVersion !== undefined && (this.state.phase === 'available' || this.state.phase === 'error')
    if (manual && !offered) this.update({ phase: 'checking' }, ['error'])
    try {
      const backend = await this.loadBackend()
      const result = await this.checkNewest(backend)
      this.failures = 0
      const info = result?.isUpdateAvailable ? result.updateInfo : undefined
      if (!info) {
        this.update({ phase: 'up-to-date', lastCheckedAt: this.now(), releaseNotes: [], omittedReleaseCount: 0 }, ['availableVersion', 'error', 'pullRequests'])
      } else {
        // A single note belongs to the release the feed matched; drop it when that is another release.
        const matched = typeof info.releaseNotes !== 'string' || !info.releaseName || info.releaseName.includes(info.version)
        const notes = normalizeReleaseNotes(matched ? info.releaseNotes : null, info.version, this.options.repositoryUrl)
        this.update({ phase: 'available', availableVersion: info.version, lastCheckedAt: this.now(), ...notes }, ['error'])
        // The update that did not install last time is offered with Restart to update straight away when its file is
        // still on disk, where downloading only checks it. Without the file it is offered like any update.
        if (info.version === this.state.notAppliedVersion && (await backend.isDownloadCached?.(info.version).catch(() => false))) {
          void this.download()
        }
      }
      this.schedule(CHECK_INTERVAL_MS)
    } catch (error) {
      if (isNothingToUpdate(error)) {
        this.failures = 0
        this.update({ phase: 'up-to-date', lastCheckedAt: this.now() }, ['availableVersion', 'error'])
        this.schedule(CHECK_INTERVAL_MS)
      } else {
        this.failures += 1
        this.schedule(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1)))
        // Background failures stay out of the UI (offline is normal); an offered update stays offered.
        if (!manual) console.warn(`Update check failed (retrying later): ${errorMessage(error)}`)
        if (manual && !offered) this.update({ phase: 'error', lastCheckedAt: this.now(), error: { message: errorMessage(error), during: 'check' } })
        else this.update({ lastCheckedAt: this.now(), ...(this.state.phase === 'checking' ? { phase: 'idle' as const } : {}) })
      }
    }
    return this.state
  }

  private async runDownload(): Promise<UpdateState> {
    // A failed download is retried from its error; a failed check or install is not a download.
    const retry = this.state.phase === 'error' && this.state.error?.during === 'download'
    if (this.state.phase !== 'available' && !retry) return this.state
    const release = this.takeLock('download')
    if (release === null) {
      this.update({ phase: 'error', error: { message: BUSY_MESSAGE, during: 'download' } }, ['downloadPercent'])
      return this.state
    }
    this.lastProgressEmit = this.now()
    this.update({ phase: 'downloading', downloadPercent: 0 }, ['error'])
    try {
      await (await this.loadBackend()).downloadUpdate()
      this.update({ phase: 'downloaded', downloadPercent: 100 })
    } catch (error) {
      this.update({ phase: 'error', error: { message: errorMessage(error), during: 'download' } }, ['downloadPercent'])
    } finally {
      release()
    }
    return this.state
  }

  private async runInstall(): Promise<UpdateState> {
    const target = this.state.availableVersion
    if (this.state.phase !== 'downloaded' || !target) return this.state
    // Held until Mousse quits for the installer; let go when the install fails.
    const release = this.takeLock('install')
    if (release === null) {
      this.update({ error: { message: BUSY_MESSAGE, during: 'install' } })
      return this.state
    }
    this.installRelease = release
    this.update({ phase: 'installing' }, ['error', 'notAppliedVersion'])
    const record = this.options.store.read()
    const fromNightly = this.state.channel === 'nightly' && channelForVersion(target) === 'stable' ? { fromNightly: true as const } : {}
    this.options.store.write({ ...record, install: { from: this.state.currentVersion, to: target, at: this.now(), ...fromNightly } })
    try {
      const backend = await this.loadBackend()
      await this.options.prepareInstall()
      // Silent install, then start the new version. A failure here arrives as an 'error' event:
      // during this call when nothing could start, or just after it while Mousse is quitting.
      this.installStep = 'starting'
      const result = backend.quitAndInstall(true, true)
      // Awaited only when it is a promise: a failure reported just after a synchronous call comes while Mousse quits.
      const launched = result instanceof Promise ? await result : result
      // Still 'starting' unless the call itself reported a failure.
      if (this.installStep === 'starting') {
        // electron-updater ignores a call while an earlier one is marked as running (after its installer failed
        // late); nothing launched, and it clears the mark, so the next try works.
        if (launched === false) throw new Error('The installer did not start. Try again.')
        this.installStep = 'started'
        this.options.onInstallStarted?.()
      }
    } catch (error) {
      await this.failInstall(error)
    }
    return this.state
  }

  private async failInstall(error: unknown): Promise<void> {
    this.installStep = 'none'
    this.installRelease?.()
    this.installRelease = null
    const { install: _install, ...kept } = this.options.store.read()
    this.options.store.write(kept)
    try {
      await this.options.recoverInstall()
    } catch (recoverError) {
      console.error('Update install recovery failed:', errorMessage(recoverError))
    }
    // The download is still on disk; installing again retries.
    this.update({ phase: 'downloaded', error: { message: errorMessage(error), during: 'install' } })
  }

  /** The install folder's lock: a release function, a no-op without a lock, or null while another holds it. */
  private takeLock(purpose: 'download' | 'install'): (() => void) | null {
    if (!this.options.lock) return () => undefined
    try {
      return this.options.lock(purpose)
    } catch (error) {
      // A lock that can't be read or written never stops updates.
      console.warn('Update lock unavailable:', errorMessage(error))
      return () => undefined
    }
  }

  private loadBackend(): Promise<UpdaterBackend> {
    this.backendPromise ??= this.options.loadBackend().then((backend) => {
      backend.autoDownload = false
      backend.autoInstallOnAppQuit = false
      backend.on('download-progress', ({ percent }) => this.onProgress(percent))
      // electron-updater also rejects the call that failed; this listener only has to catch
      // installer failures, which have no call to reject.
      backend.on('error', (error) => {
        if (this.state.phase !== 'installing') return
        if (this.installStep === 'started') {
          console.error('The update installer failed to start:', errorMessage(error))
          return
        }
        this.installStep = 'none'
        void this.failInstall(error)
      })
      this.applyChannel(backend)
      return backend
    })
    this.backendPromise.catch(() => {
      this.backendPromise = null
    })
    return this.backendPromise
  }

  private applyChannel(backend: UpdaterBackend): void {
    this.useFeed(backend, this.state.channel)
  }

  /** Points the backend at the stable or the nightly releases. */
  private useFeed(backend: UpdaterBackend, feed: UpdateChannel): void {
    const nightly = feed === 'nightly'
    backend.channel = nightly ? 'nightly' : 'latest'
    backend.allowPrerelease = nightly
    backend.fullChangelog = this.state.channel === 'nightly'
    // Setting the channel turns downgrades on. Moving from a nightly to stable therefore waits
    // for a stable release newer than this build instead of going back, which could leave saved
    // data newer than the app can read.
    backend.allowDowngrade = false
  }

  /**
   * Stable follows stable releases only. Nightly gets the newest build of either kind: electron-updater's nightly
   * feed skips stable releases, so both feeds are checked and the higher version wins.
   */
  private async checkNewest(backend: UpdaterBackend): Promise<CheckResult> {
    if (this.state.channel === 'stable') {
      this.useFeed(backend, 'stable')
      return backend.checkForUpdates()
    }
    const check = async (feed: UpdateChannel): Promise<{ result?: CheckResult; error?: unknown }> => {
      this.useFeed(backend, feed)
      try {
        return { result: await backend.checkForUpdates() }
      } catch (error) {
        return { error }
      }
    }
    const offerOf = (outcome: { result?: CheckResult }) => (outcome.result?.isUpdateAvailable ? outcome.result : null)
    // A failed stable check never stops the nightly one; it fails the whole check only when nightly offers nothing.
    const stable = await check('stable')
    const nightly = await check('nightly')
    const stableOffer = offerOf(stable)
    const nightlyOffer = offerOf(nightly)
    // The backend downloads what its last check that offered an update found, so the result returned must be that one.
    if (stableOffer && nightlyOffer && compareVersions(stableOffer.updateInfo.version, nightlyOffer.updateInfo.version) === 1) {
      // The nightly check came last: check stable again. If that finds nothing now, the backend still holds the nightly.
      return offerOf(await check('stable')) ?? nightlyOffer
    }
    if (nightlyOffer) return nightlyOffer
    if (stableOffer) {
      // The stable offer is valid and is what the backend holds; a newer nightly, if any, shows on the next check.
      if ('error' in nightly && !isNothingToUpdate(nightly.error)) {
        console.warn('Nightly update check failed; offering the stable release:', errorMessage(nightly.error))
      }
      return stableOffer
    }
    if ('error' in nightly && !isNothingToUpdate(nightly.error)) throw nightly.error
    // Without a stable answer, a newer stable release may exist: not up to date.
    if ('error' in stable && !isNoStableRelease(stable.error)) throw stable.error
    if ('error' in nightly) throw nightly.error
    return nightly.result ?? null
  }

  private onProgress(percent: number): void {
    if (this.state.phase !== 'downloading') return
    const rounded = Math.max(0, Math.min(100, Math.floor(percent)))
    if (rounded === this.state.downloadPercent) return
    const now = this.now()
    if (now - this.lastProgressEmit < PROGRESS_EMIT_MS && rounded < 100) {
      this.state = { ...this.state, downloadPercent: rounded }
      return
    }
    this.lastProgressEmit = now
    this.update({ downloadPercent: rounded })
  }

  private schedule(baseMs: number): void {
    if (this.disposed) return
    if (this.timer !== null) this.clearTimer(this.timer)
    const ms = Math.round(baseMs * (0.9 + this.random() * 0.2))
    this.timer = this.setTimer(() => {
      this.timer = null
      void this.check()
    }, ms)
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const run = this.queue.then(action, action)
    this.queue = run.catch(() => undefined)
    return run
  }

  private update(patch: Partial<UpdateState>, clear: Array<keyof UpdateState> = []): void {
    const next: UpdateState = { ...this.state, ...patch }
    for (const key of clear) delete next[key]
    this.state = next
    this.options.onState(next)
  }
}
