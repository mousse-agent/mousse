import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { HEADLESS_DISPLAY_SWITCHES } from '../../../shared/headlessSwitches'
import { BaseInstaller, childEnvironment, reportedVersion, type InstallerDeps } from './installer'
import { treeDigest, type ReleaseRecord } from './integrity'
import { installedVersions, pointUnitAtLauncher, switchLauncher, versionExecutable, type LinuxInstall } from './linuxLayout'
import { linuxAssetName } from './releaseAssets'

export { childEnvironment, messageOf, settleSwitch, type Outcome } from './installer'

/** A release file is about 200 MB and unpacks to about 550 MB; this much must be free before a download starts. */
export const MIN_FREE_BYTES = 1_200 * 1024 * 1024
const UNPACK_TIMEOUT_MS = 10 * 60_000
const PROBE_TIMEOUT_MS = 90_000

/** The arguments a program of the layout runs a CLI command with: `--cli` for the full package, and no display. */
export function cliArguments(flavor: LinuxInstall['flavor'], env: NodeJS.ProcessEnv): string[] {
  const headless = !env.DISPLAY && !env.WAYLAND_DISPLAY
  return [...(flavor === 'full' ? ['--cli'] : []), ...(headless ? HEADLESS_DISPLAY_SWITCHES : [])]
}

/**
 * Linux, the versioned layout (`linuxLayout.ts`): the AppImage of the same package that runs here is unpacked with its
 * own `--appimage-extract` (no FUSE) and started once with `--version`. `activate` switches the launcher in one rename;
 * the handoff then restarts the service on it.
 */
export class LinuxInstaller extends BaseInstaller {
  protected readonly minFreeBytes = MIN_FREE_BYTES
  readonly switchesAtActivate = true

  constructor(
    readonly install: LinuxInstall,
    deps: InstallerDeps = {}
  ) {
    super(
      { platform: 'linux', root: install.root, launcher: install.launcher, exe: install.exe, flavor: install.flavor, arch: install.arch, ...(install.unit ? { unit: install.unit } : {}) },
      install.version,
      deps
    )
  }

  assetName(version: string): string {
    return linuxAssetName(version, this.install.flavor, this.install.arch)
  }

  hasVersion(version: string): boolean {
    return installedVersions(this.install).includes(version)
  }

  protected async unpack(file: string, staging: string): Promise<void> {
    chmodSync(file, 0o700)
    await this.run(file, ['--appimage-extract'], { cwd: staging, env: childEnvironment(this.env), timeoutMs: UNPACK_TIMEOUT_MS })
    rmSync(file, { force: true })
  }

  /** The unpacked tree, digested right after the checked file was unpacked. */
  protected async treeOf(directory: string): Promise<string> {
    return treeDigest(join(directory, 'squashfs-root'), [])
  }

  protected async checkKept(directory: string, record: ReleaseRecord): Promise<void> {
    if (!record.tree) throw new Error('Its record has no digest of the unpacked folder.')
    if ((await treeDigest(join(directory, 'squashfs-root'), [])) !== record.tree) throw new Error(`${directory} changed since it was unpacked.`)
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const out = await this.run(join(directory, 'squashfs-root', this.install.exe), [...cliArguments(this.install.flavor, this.env), '--version'], {
      env: childEnvironment(this.env),
      timeoutMs: PROBE_TIMEOUT_MS
    })
    const reported = reportedVersion(out)
    if (reported !== version) throw new Error(`The release file for ${version} reports version ${reported}.`)
  }

  protected afterJournal(version: string): void {
    // A unit that names one version's program would restart that version: it starts through the launcher from now on.
    pointUnitAtLauncher(this.install)
    switchLauncher(this.install, version)
  }

  /** The program of `version`. */
  executable(version: string): string {
    return versionExecutable(this.install, version)
  }
}
