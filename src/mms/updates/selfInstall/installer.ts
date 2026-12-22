import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RemoteUpdateError, RemoteUpdateStep } from '../../../shared/remoteUpdates'
import { NO_INTEL_MAC_BUILD } from '../../../shared/updates'
import { takeInstallFolderLock } from '../../../main/updates/installFolderLock'
import { downloadVerified, DownloadError, fetchText } from './download'
import { readReleaseRecord, writeReleaseRecord, type ReleaseRecord } from './integrity'
import { prune, readJournal, STAGING_PREFIX, writeJournal, type SwitchKind, type SwitchRequest, type UpdateJournal } from './linuxLayout'
import { checksumFor, checksumsName, refuseTarget, releaseFeed, type ReleaseFeed } from './releaseAssets'
import type { InstallTarget } from './target'

/**
 * The folder the install lock is keyed by: the one the desktop app locks for its own updates (the folder of its
 * executable), so the app and this service never update one install at once. Linux's layout has no desktop updater
 * of its own; its root is the stable name.
 */
export function lockFolderOf(target: InstallTarget): string {
  switch (target.platform) {
    case 'linux':
      return target.root
    case 'darwin':
      return join(target.app, 'Contents', 'MacOS')
    case 'win32':
      return target.shape === 'portable' ? dirname(target.exe) : target.installDir
  }
}

let lockDirectoryCache: string | undefined

/**
 * Where lock files go, as the desktop app finds it (`app.getPath('temp')`): on macOS the user's temporary folder
 * (`DARWIN_USER_TEMP_DIR`, whatever `TMPDIR` a login agent has), on Windows `TMP` before `TEMP`.
 */
export function lockDirectory(): string {
  if (lockDirectoryCache) return lockDirectoryCache
  let found = tmpdir()
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 5000 }).trim()
      if (out.startsWith('/')) found = out
    } catch {
      // The fallback is TMPDIR, the same folder in a normal session.
    }
  } else if (process.platform === 'win32') found = process.env.TMP || process.env.TEMP || found
  return (lockDirectoryCache = found)
}

export type Outcome = { ok: true } | { ok: false; error: RemoteUpdateError; detail: string }
export type Report = { step?: (step: RemoteUpdateStep) => void; percent?: (percent: number) => void }

const MAX_ASSET_BYTES = 1024 * 1024 * 1024
const MAX_SUMS_BYTES = 256 * 1024
/** The install lock's stale age: a handoff that holds it longer than this is gone. */
export const LOCK_STALE_MS = 15 * 60_000

export interface InstallerDeps {
  feed?: ReleaseFeed
  env?: NodeJS.ProcessEnv
  /** Free bytes on the file system of `path`. */
  freeBytes?: (path: string) => number
  /** One update at a time per install, the same lock the desktop app takes for its own folder. */
  lock?: (purpose: 'download' | 'install') => (() => void) | null
  /** Runs a program and returns what it printed (tests stand in `codesign`, `ditto`, the probes). */
  run?: (command: string, args: string[], options: RunOptions) => Promise<string>
}

export interface RunOptions {
  cwd?: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
}

export function runProgram(command: string, args: string[], options: RunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          // What it said, or how it ended; never the whole command line, which says nothing a person can act on.
          const said = `${stderr || ''}${stdout || ''}`.trim().split('\n').slice(-3).join(' ')
          const code = (error as NodeJS.ErrnoException).code
          const ended = error.killed ? 'it was stopped after too long' : typeof code === 'number' ? `it exited with code ${code}` : (code ?? error.message)
          reject(new Error(said ? `${said} (${ended})` : ended))
        } else resolve(`${stdout}${stderr ? `\n${stderr}` : ''}`)
      }
    )
  })
}

/**
 * The environment a Mousse program of another version starts with: none of this process's version, AppImage mount
 * or owner variables, and the sandbox opt-out a headless Electron needs.
 */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ELECTRON_DISABLE_SANDBOX: '1' }
  for (const key of ['MOUSSE_VERSION', 'APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'MOUSSE_CLI', 'ELECTRON_RUN_AS_NODE', 'npm_package_version', 'PORTABLE_EXECUTABLE_FILE', 'PORTABLE_EXECUTABLE_DIR', 'PORTABLE_EXECUTABLE_APP_FILENAME'])
    delete out[key]
  return out
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The version a `mousse-cli --version` printed. */
export function reportedVersion(out: string): string {
  const match = /mousse-cli (\S+)/u.exec(out)
  if (!match) throw new Error(`It printed: ${out.trim().slice(0, 160) || 'nothing'}`)
  return match[1]!
}

function diskFree(path: string): number {
  try {
    const stats = statfsSync(path)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

/**
 * The checked, staged, versioned install every platform shares. `prepare` downloads the exact version's release file
 * over HTTPS, checks it against the same release's SHA256SUMS while it arrives, turns it into a version folder in a
 * private staging folder on the install's own file system (`unpack`), checks that folder (`validate`: it starts and
 * reports the version; on macOS also its signature and team), and only then moves it to `root/<version>`. It also
 * keeps what Roll back needs of the running version (`keepCurrent`). `activate` journals the switch; the handoff
 * (`handoff.ts`) stops the service, switches (`switchTo`) and starts it again.
 */
export abstract class BaseInstaller {
  protected readonly feed: ReleaseFeed
  protected readonly env: NodeJS.ProcessEnv

  constructor(
    readonly target: InstallTarget,
    readonly current: string,
    protected readonly deps: InstallerDeps = {}
  ) {
    this.env = deps.env ?? process.env
    this.feed = deps.feed ?? releaseFeed(this.env)
  }

  get root(): string {
    return this.target.root
  }

  /** Free space a download needs before it starts. */
  protected abstract readonly minFreeBytes: number
  /** The release file of `version` for this install. */
  abstract assetName(version: string): string
  /** Turns the verified file into the version folder's content, in `staging`. */
  protected abstract unpack(file: string, staging: string, version: string): Promise<void>
  /**
   * Checks a version folder (staged, or kept from before and checked by `verifyKept` first); throws why it can't be
   * used. It may run the version's program (`--version`): only ever on bytes checked against their release.
   */
  protected abstract validate(directory: string, version: string): Promise<void>
  /** Whether `root/<version>` holds a whole version. */
  abstract hasVersion(version: string): boolean
  /** Whether `activate` switches already (Linux's launcher); otherwise the handoff switches once the service stopped. */
  abstract readonly switchesAtActivate: boolean
  /** Before the switch: keep the running version for Roll back. */
  protected async keepCurrent(_report: Report, _signal?: AbortSignal): Promise<void> {}
  /** The digest of an unpacked version folder for its record, where the folder holds the release file unpacked. */
  protected async treeOf(_directory: string): Promise<string | undefined> {
    return undefined
  }
  /** Whether a kept folder still matches its record (`ReleaseRecord`); throws why not. */
  protected abstract checkKept(directory: string, record: ReleaseRecord): Promise<void>

  /**
   * A kept version is used again only while it still is what was checked: its record names it, and its content
   * still matches (`checkKept`). Throws why not; it is then downloaded and checked again.
   */
  async verifyKept(version: string): Promise<void> {
    const directory = join(this.root, version)
    const record = readReleaseRecord(directory)
    if (!record || record.version !== version || record.asset !== this.assetName(version))
      throw new Error(`Mousse ${version} in ${this.root} has no record of the release it came from.`)
    await this.checkKept(directory, record)
  }

  protected run(command: string, args: string[], options: RunOptions): Promise<string> {
    return (this.deps.run ?? runProgram)(command, args, options)
  }

  journal(): UpdateJournal {
    return readJournal(this.root)
  }

  /** The version Roll back goes to: the one kept from before, still whole. */
  rollbackVersion(): string | undefined {
    const previous = this.journal().previous
    return previous && previous !== this.current && this.hasVersion(previous) ? previous : undefined
  }

  /** The lock key of this install: the desktop app's own (`lockFolderOf`), in the folder it uses (`lockDirectory`). */
  get lockFolder(): string {
    return lockFolderOf(this.target)
  }

  lock(purpose: 'download' | 'install'): (() => void) | null {
    if (this.deps.lock) return this.deps.lock(purpose)
    return takeInstallFolderLock({ folder: this.lockFolder, directory: lockDirectory(), staleMs: LOCK_STALE_MS }, purpose)
  }

  /**
   * Downloads, verifies, stages and checks `version`, and keeps the running one for Roll back. `rollback` asks for
   * the version kept from before (`rollbackVersion`), the only older one ever taken: used as kept while it still
   * matches its record, else downloaded and checked like any update.
   */
  async prepare(version: string, report: Report = {}, signal?: AbortSignal, options: { rollback?: boolean } = {}): Promise<Outcome> {
    if (options.rollback) {
      const kept = this.rollbackVersion()
      if (version !== kept)
        return { ok: false, error: 'version_unavailable', detail: kept ? `Only ${kept}, the version kept from before, can be rolled back to.` : 'No version is kept from before.' }
    } else {
      const refused = refuseTarget(this.current, version)
      if (refused) return { ok: false, error: 'version_unavailable', detail: refused }
    }
    try {
      mkdirSync(this.root, { recursive: true })
    } catch (error) {
      return { ok: false, error: 'install_failed', detail: `${this.root} can't be written: ${messageOf(error)}` }
    }
    const release = this.lock('download')
    if (!release) return { ok: false, error: 'busy', detail: 'Another update of this install is under way.' }
    let staging: string | undefined
    try {
      const target = join(this.root, version)
      // Kept already (an update cancelled before the switch, or the version kept for Roll back): used as it is only
      // while it still matches the release it came from, and checked before anything of it runs.
      if (this.hasVersion(version)) {
        report.step?.('verifying')
        try {
          await this.verifyKept(version)
          report.step?.('testing')
          await this.validate(target, version)
          await this.keepCurrent(report, signal)
          return { ok: true }
        } catch {
          // Downloaded again below; the folder is replaced only once the new one is checked.
        }
      }
      report.step?.('checking')
      const asset = this.assetName(version)
      const sha256 = await this.checksum(version, asset, signal)
      if (typeof sha256 !== 'string') return sha256
      const free = (this.deps.freeBytes ?? diskFree)(this.root)
      if (free < this.minFreeBytes)
        return { ok: false, error: 'download_failed', detail: `Not enough disk space in ${this.root}: about ${Math.ceil(this.minFreeBytes / 1024 ** 2)} MB must be free.` }
      staging = join(this.root, `${STAGING_PREFIX}${version}-${randomBytes(4).toString('hex')}`)
      mkdirSync(staging, { mode: 0o700 })
      report.step?.('downloading')
      const file = join(staging, asset)
      try {
        await downloadVerified({ url: this.feed.fileUrl(version, asset), destination: file, sha256, maxBytes: MAX_ASSET_BYTES, signal, onProgress: report.percent })
      } catch (error) {
        if (error instanceof DownloadError && error.missing) return { ok: false, error: 'version_unavailable', detail: error.message }
        return { ok: false, error: signal?.aborted ? 'cancelled' : 'download_failed', detail: messageOf(error) }
      }
      // The checksum was checked while the file arrived.
      report.step?.('verifying')
      if (signal?.aborted) return { ok: false, error: 'cancelled', detail: 'Cancelled.' }
      report.step?.('unpacking')
      try {
        await this.unpack(file, staging, version)
        const tree = await this.treeOf(staging)
        writeReleaseRecord(staging, { version, asset, sha256, ...(tree ? { tree } : {}) })
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `The release file could not be unpacked: ${messageOf(error)}` }
      }
      report.step?.('testing')
      try {
        await this.validate(staging, version)
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `Mousse ${version} can't be used on this computer: ${messageOf(error)}` }
      }
      // A folder of the same version that did not check out goes only now, once its replacement is whole.
      const old = existsSync(target) ? join(this.root, `${STAGING_PREFIX}old-${randomBytes(4).toString('hex')}`) : undefined
      if (old) renameSync(target, old)
      renameSync(staging, target)
      staging = undefined
      if (old) rmSync(old, { recursive: true, force: true })
      try {
        await this.keepCurrent(report, signal)
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `The running version could not be kept for Roll back: ${messageOf(error)}` }
      }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: signal?.aborted ? 'cancelled' : 'download_failed', detail: messageOf(error) }
    } finally {
      if (staging) rmSync(staging, { recursive: true, force: true })
      release()
    }
  }

  /** The checksum of `asset` in `version`'s SHA256SUMS, or why there is none. */
  protected async checksum(version: string, asset: string, signal?: AbortSignal): Promise<string | Outcome> {
    let sums: string
    try {
      sums = await fetchText(this.feed.fileUrl(version, checksumsName(version)), MAX_SUMS_BYTES, signal)
    } catch (error) {
      if (error instanceof DownloadError && error.missing)
        return { ok: false, error: 'version_unavailable', detail: `Release ${version} has no ${checksumsName(version)}.` }
      return { ok: false, error: 'download_failed', detail: messageOf(error) }
    }
    const none = asset.endsWith('-x64-mac.zip') ? NO_INTEL_MAC_BUILD : `Release ${version} lists no single checksum for ${asset}.`
    return checksumFor(sums, asset) ?? { ok: false, error: 'version_unavailable', detail: none }
  }

  /**
   * Journals the switch to `version` (prepared, or the one kept for Roll back) and holds the install lock until the
   * handoff takes it over (`release` when nothing will). Under the lock, right before anything switches or runs, the
   * kept version is checked again against its record (`verifyKept`): bytes changed since `prepare` are refused, with
   * nothing journaled and nothing switched. Throws when it cannot.
   */
  async activate(version: string, kind: SwitchKind, request?: SwitchRequest): Promise<{ from: string; release: () => void }> {
    const release = this.lock('install')
    if (!release) throw new Error('Another update of this install is under way.')
    try {
      if (!this.hasVersion(version)) throw new Error(`Mousse ${version} is not kept in ${this.root}.`)
      const from = this.current
      const journal = this.journal()
      if (journal.pending) throw new Error(`A switch ${journal.pending.from} → ${journal.pending.to} is not settled yet; run mousse-cli update status.`)
      try {
        await this.verifyKept(version)
      } catch (error) {
        throw new Error(`Mousse ${version} no longer matches what was checked; prepare it again. ${messageOf(error)}`)
      }
      writeJournal(this.root, { ...journal, pending: { kind, from, to: version, at: Date.now(), ...(request ? { request } : {}) } })
      try {
        this.afterJournal(version)
      } catch (error) {
        // Nothing switched (the launcher is replaced in one rename, or not at all): the switch is not journaled either.
        writeJournal(this.root, journal)
        throw error
      }
      return { from, release }
    } catch (error) {
      release()
      throw error
    }
  }

  /** What `activate` does once the switch is journaled (Linux switches its launcher here). */
  protected afterJournal(_version: string): void {}
}

/** The version folders under `root` (named as a version), whole or not. */
export function versionFolders(root: string): string[] {
  try {
    return readdirSync(root).filter((name) => /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/u.test(name))
  } catch {
    return []
  }
}

/**
 * The switch ended: `running` is the version confirmed to start now (it came up ready, or what starts was checked
 * to be it). A switch to it is recorded as done and the version it replaced is kept for Roll back; a switch that came
 * back on `from` is recorded as rolled back with `reason`. Versions other than the running one, the one kept and
 * `alsoKeep` (what a launcher still names) are removed. Never called before `running` is confirmed: until then the
 * switch stays pending and both versions stay (`keepUnsettled`).
 */
export function settleSwitch(root: string, running: string, reason?: string, alsoKeep: ReadonlyArray<string | undefined> = []): UpdateJournal {
  const journal = readJournal(root)
  const pending = journal.pending
  if (!pending) return journal
  const next: UpdateJournal = { ...journal }
  delete next.pending
  const request = pending.request ? { request: pending.request } : {}
  if (running === pending.to) {
    next.previous = pending.from
    next.last = { kind: pending.kind, from: pending.from, to: pending.to, result: 'updated', at: Date.now(), ...request }
  } else {
    next.last = {
      kind: pending.kind,
      from: pending.from,
      to: pending.to,
      result: running === pending.from ? 'rolled_back' : 'failed',
      ...(reason ? { reason } : {}),
      at: Date.now(),
      ...request
    }
  }
  writeJournal(root, next)
  prune({ root }, [running, next.previous, ...alsoKeep])
  return next
}

/**
 * The switch failed and what starts now could not be confirmed back on `from` (a launcher that could not be
 * rewritten, a swap that could not be undone, a service that did not come back): the switch stays pending with the
 * reason, both versions stay, and the next check (the service's start, `settleInterruptedSwitch`) settles it once
 * it can tell.
 */
export function keepUnsettled(root: string, reason: string): void {
  const journal = readJournal(root)
  if (!journal.pending) return
  const pending = { ...journal.pending, failure: reason }
  delete pending.handoff
  writeJournal(root, { ...journal, pending })
}
