import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HEADLESS_DISPLAY_SWITCHES } from '../../../shared/headlessSwitches'
import type { RemoteUpdateError, RemoteUpdateStep } from '../../../shared/remoteUpdates'
import { takeInstallFolderLock } from '../../../main/updates/installFolderLock'
import { downloadVerified, DownloadError, fetchText } from './download'
import {
  installedVersions,
  launcherVersion,
  pointUnitAtLauncher,
  prune,
  readJournal,
  STAGING_PREFIX,
  switchLauncher,
  versionExecutable,
  writeJournal,
  type LinuxInstall,
  type SwitchKind,
  type UpdateJournal
} from './linuxLayout'
import { checksumFor, checksumsName, linuxAssetName, refuseTarget, releaseFeed, type ReleaseFeed } from './releaseAssets'

export type Outcome = { ok: true } | { ok: false; error: RemoteUpdateError; detail: string }

/** A release file is about 200 MB and unpacks to about 550 MB; this much must be free before a download starts. */
export const MIN_FREE_BYTES = 1_200 * 1024 * 1024
const MAX_ASSET_BYTES = 1024 * 1024 * 1024
const MAX_SUMS_BYTES = 256 * 1024
const UNPACK_TIMEOUT_MS = 10 * 60_000
const PROBE_TIMEOUT_MS = 90_000
const LOCK_STALE_MS = 10 * 60_000

export interface InstallerDeps {
  feed?: ReleaseFeed
  env?: NodeJS.ProcessEnv
  /** Unpacks the AppImage `asset` into `directory/squashfs-root` (no FUSE needed). */
  unpack?: (asset: string, directory: string) => Promise<void>
  /** The version the program at `executable` reports, or throws with what it printed. */
  probe?: (executable: string, flavor: LinuxInstall['flavor']) => Promise<string>
  /** Free bytes on the file system of `path`. */
  freeBytes?: (path: string) => number
  /** One update at a time per install root, the same lock the desktop app takes for its own folder. */
  lock?: (purpose: 'download' | 'install') => (() => void) | null
}

function run(command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        const said = `${stderr || ''}${stdout || ''}`.trim().split('\n').slice(-3).join(' ')
        reject(new Error(said || error.message))
      } else resolve(stdout)
    })
  })
}

/**
 * The environment a Mousse program of another version starts with: none of this process's version, AppImage mount
 * or owner variables, and the sandbox opt-out a headless Electron needs.
 */
export function childEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, ELECTRON_DISABLE_SANDBOX: '1' }
  for (const key of ['MOUSSE_VERSION', 'APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'MOUSSE_CLI', 'ELECTRON_RUN_AS_NODE', 'npm_package_version']) delete out[key]
  return out
}

/** The arguments a program of the layout runs a CLI command with: `--cli` for the full package, and no display. */
export function cliArguments(flavor: LinuxInstall['flavor'], env: NodeJS.ProcessEnv): string[] {
  const headless = !env.DISPLAY && !env.WAYLAND_DISPLAY
  return [...(flavor === 'full' ? ['--cli'] : []), ...(headless ? HEADLESS_DISPLAY_SWITCHES : [])]
}

async function defaultUnpack(asset: string, directory: string, env: NodeJS.ProcessEnv): Promise<void> {
  chmodSync(asset, 0o700)
  // The AppImage's own runtime unpacks it; it needs no FUSE for that.
  await run(asset, ['--appimage-extract'], { cwd: directory, env: childEnvironment(env), timeoutMs: UNPACK_TIMEOUT_MS })
}

async function defaultProbe(executable: string, flavor: LinuxInstall['flavor'], env: NodeJS.ProcessEnv): Promise<string> {
  const out = await run(executable, [...cliArguments(flavor, env), '--version'], { env: childEnvironment(env), timeoutMs: PROBE_TIMEOUT_MS })
  const match = /mousse-cli (\S+)/u.exec(out)
  if (!match) throw new Error(`It printed: ${out.trim().slice(0, 160) || 'nothing'}`)
  return match[1]!
}

/**
 * Installs releases into a Linux install of the versioned layout (`linuxLayout.ts`): `prepare` downloads the exact
 * version's file over HTTPS, checks it against the same release's SHA256SUMS, unpacks it in a private staging folder
 * on the same file system, starts it once to read its version, and only then moves it beside the running version.
 * `activate` switches the launcher in one rename and records the switch in the journal; the previous version stays
 * for Roll back until the next update. Nothing here stops or starts the service (`restart.ts` does).
 */
export class LinuxInstaller {
  private readonly feed: ReleaseFeed
  private readonly env: NodeJS.ProcessEnv
  private readonly deps: InstallerDeps

  constructor(
    readonly install: LinuxInstall,
    deps: InstallerDeps = {}
  ) {
    this.deps = deps
    this.env = deps.env ?? process.env
    this.feed = deps.feed ?? releaseFeed(this.env)
  }

  get current(): string {
    return this.install.version
  }

  journal(): UpdateJournal {
    return readJournal(this.install.root)
  }

  /** The version Roll back goes to: the one kept from before, still unpacked. */
  rollbackVersion(): string | undefined {
    const previous = this.journal().previous
    return previous && previous !== this.current && installedVersions(this.install).includes(previous) ? previous : undefined
  }

  lock(purpose: 'download' | 'install'): (() => void) | null {
    if (this.deps.lock) return this.deps.lock(purpose)
    return takeInstallFolderLock({ folder: this.install.root, directory: tmpdir(), staleMs: LOCK_STALE_MS }, purpose)
  }

  /** Downloads, verifies, unpacks and tests `version`, beside the running one. */
  async prepare(
    version: string,
    report: { step?: (step: RemoteUpdateStep) => void; percent?: (percent: number) => void } = {},
    signal?: AbortSignal
  ): Promise<Outcome> {
    const refused = refuseTarget(this.current, version)
    if (refused) return { ok: false, error: 'version_unavailable', detail: refused }
    const release = this.lock('download')
    if (!release) return { ok: false, error: 'busy', detail: 'Another update of this install is under way.' }
    let staging: string | undefined
    try {
      const target = join(this.install.root, version)
      // Unpacked already (an update that was cancelled before the switch, or a version rolled back from).
      if (existsSync(target)) {
        report.step?.('testing')
        if ((await this.probeVersion(versionExecutable(this.install, version)).catch(() => undefined)) === version) return { ok: true }
        rmSync(target, { recursive: true, force: true })
      }
      report.step?.('checking')
      const asset = linuxAssetName(version, this.install.flavor, this.install.arch)
      let sums: string
      try {
        sums = await fetchText(this.feed.fileUrl(version, checksumsName(version)), MAX_SUMS_BYTES, signal)
      } catch (error) {
        if (error instanceof DownloadError && error.missing)
          return { ok: false, error: 'version_unavailable', detail: `Release ${version} has no ${checksumsName(version)}.` }
        throw error
      }
      const sha256 = checksumFor(sums, asset)
      if (!sha256) return { ok: false, error: 'version_unavailable', detail: `Release ${version} lists no single checksum for ${asset}.` }
      const free = (this.deps.freeBytes ?? diskFree)(this.install.root)
      if (free < MIN_FREE_BYTES)
        return { ok: false, error: 'download_failed', detail: `Not enough disk space in ${this.install.root}: about ${Math.ceil(MIN_FREE_BYTES / 1024 ** 2)} MB must be free.` }
      staging = join(this.install.root, `${STAGING_PREFIX}${version}-${randomBytes(4).toString('hex')}`)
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
        await (this.deps.unpack ?? ((a, d) => defaultUnpack(a, d, this.env)))(file, staging)
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `The release file could not be unpacked: ${messageOf(error)}` }
      }
      rmSync(file, { force: true })
      report.step?.('testing')
      let reported: string
      try {
        reported = await this.probeVersion(join(staging, 'squashfs-root', this.install.exe))
      } catch (error) {
        return { ok: false, error: 'install_failed', detail: `Mousse ${version} does not start on this computer: ${messageOf(error)}` }
      }
      if (reported !== version) return { ok: false, error: 'install_failed', detail: `The release file for ${version} reports version ${reported}.` }
      renameSync(staging, target)
      staging = undefined
      return { ok: true }
    } catch (error) {
      return { ok: false, error: signal?.aborted ? 'cancelled' : 'download_failed', detail: messageOf(error) }
    } finally {
      if (staging) rmSync(staging, { recursive: true, force: true })
      release()
    }
  }

  /**
   * Points the launcher at `version` (prepared, or the one kept for Roll back) and journals the switch, holding the
   * install lock until `release` is called (after the restart, by whoever restarts). Throws when it cannot switch.
   */
  activate(version: string, kind: SwitchKind): { from: string; release: () => void } {
    const release = this.lock('install')
    if (!release) throw new Error('Another update of this install is under way.')
    try {
      if (!installedVersions(this.install).includes(version)) throw new Error(`Mousse ${version} is not unpacked in ${this.install.root}.`)
      const from = launcherVersion(this.install) ?? this.current
      const journal = this.journal()
      writeJournal(this.install.root, { ...journal, pending: { kind, from, to: version, at: Date.now() } })
      // A unit that names one version's program would restart that version: it starts through the launcher from now on.
      pointUnitAtLauncher(this.install)
      switchLauncher(this.install, version)
      return { from, release }
    } catch (error) {
      release()
      throw error
    }
  }

  private probeVersion(executable: string): Promise<string> {
    return (this.deps.probe ?? ((e, f) => defaultProbe(e, f, this.env)))(executable, this.install.flavor)
  }
}

function diskFree(path: string): number {
  try {
    const stats = statfsSync(path)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return Number.MAX_SAFE_INTEGER
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The switch ended: `running` is the version that came up ready. A switch to it is recorded as done and the version
 * it replaced is kept for Roll back; a switch that came back on `from` is recorded as rolled back with `reason`.
 * Versions other than the running one and the one kept are removed.
 */
export function settleSwitch(install: Pick<LinuxInstall, 'root'>, running: string, reason?: string): UpdateJournal {
  const journal = readJournal(install.root)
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
  writeJournal(install.root, next)
  prune(install, [running, next.previous])
  return next
}
