import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RemoteUpdateError, RemoteUpdateStep } from '../../../shared/remoteUpdates'
import { takeInstallFolderLock } from '../../../main/updates/installFolderLock'
import { downloadVerified, DownloadError, fetchText } from './download'
import { prune, readJournal, STAGING_PREFIX, writeJournal, type SwitchKind, type UpdateJournal } from './linuxLayout'
import { checksumFor, checksumsName, refuseTarget, releaseFeed, type ReleaseFeed } from './releaseAssets'
import type { InstallTarget } from './target'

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
  /** Checks a version folder (staged, or kept from before); throws why it can't be used. */
  protected abstract validate(directory: string, version: string): Promise<void>
  /** Whether `root/<version>` holds a whole version. */
  abstract hasVersion(version: string): boolean
  /** Whether `activate` switches already (Linux's launcher); otherwise the handoff switches once the service stopped. */
  abstract readonly switchesAtActivate: boolean
  /** Before the switch: keep the running version for Roll back. */
  protected async keepCurrent(_report: Report, _signal?: AbortSignal): Promise<void> {}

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

  lock(purpose: 'download' | 'install'): (() => void) | null {
    if (this.deps.lock) return this.deps.lock(purpose)
    return takeInstallFolderLock({ folder: this.root, directory: tmpdir(), staleMs: LOCK_STALE_MS }, purpose)
  }

  /** Downloads, verifies, stages and checks `version`, and keeps the running one for Roll back. */
  async prepare(version: string, report: Report = {}, signal?: AbortSignal): Promise<Outcome> {
    const refused = refuseTarget(this.current, version)
    if (refused) return { ok: false, error: 'version_unavailable', detail: refused }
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
      // Staged already (an update cancelled before the switch, or a version rolled back from).
      if (this.hasVersion(version)) {
        report.step?.('testing')
        try {
          await this.validate(target, version)
          await this.keepCurrent(report, signal)
          return { ok: true }
        } catch {
          rmSync(target, { recursive: true, force: true })
        }
      } else if (existsSync(target)) rmSync(target, { recursive: true, force: true })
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
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `The release file could not be unpacked: ${messageOf(error)}` }
      }
      report.step?.('testing')
      try {
        await this.validate(staging, version)
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `Mousse ${version} can't be used on this computer: ${messageOf(error)}` }
      }
      renameSync(staging, target)
      staging = undefined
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
    return checksumFor(sums, asset) ?? { ok: false, error: 'version_unavailable', detail: `Release ${version} lists no single checksum for ${asset}.` }
  }

  /**
   * Journals the switch to `version` (prepared, or the one kept for Roll back) and holds the install lock until the
   * handoff takes it over (`release` when nothing will). Throws when it cannot.
   */
  activate(version: string, kind: SwitchKind): { from: string; release: () => void } {
    const release = this.lock('install')
    if (!release) throw new Error('Another update of this install is under way.')
    try {
      if (!this.hasVersion(version)) throw new Error(`Mousse ${version} is not kept in ${this.root}.`)
      const from = this.current
      const journal = this.journal()
      writeJournal(this.root, { ...journal, pending: { kind, from, to: version, at: Date.now() } })
      this.afterJournal(version)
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
 * The switch ended: `running` is the version that came up ready. A switch to it is recorded as done and the version
 * it replaced is kept for Roll back; a switch that came back on `from` is recorded as rolled back with `reason`.
 * Versions other than the running one and the one kept are removed.
 */
export function settleSwitch(root: string, running: string, reason?: string): UpdateJournal {
  const journal = readJournal(root)
  const pending = journal.pending
  if (!pending) return journal
  const next: UpdateJournal = { ...journal }
  delete next.pending
  if (running === pending.to) {
    next.previous = pending.from
    next.last = { kind: pending.kind, from: pending.from, to: pending.to, result: 'updated', at: Date.now() }
  } else {
    next.last = {
      kind: pending.kind,
      from: pending.from,
      to: pending.to,
      result: running === pending.from ? 'rolled_back' : 'failed',
      ...(reason ? { reason } : {}),
      at: Date.now()
    }
  }
  writeJournal(root, next)
  prune({ root }, [running, next.previous])
  return next
}
