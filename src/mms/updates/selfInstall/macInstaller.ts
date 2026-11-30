import { accessSync, constants, existsSync, renameSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { BaseInstaller, childEnvironment, reportedVersion, runProgram, type InstallerDeps, type Report } from './installer'
import { STAGING_PREFIX } from './linuxLayout'
import type { LinuxArch } from './releaseAssets'
import type { InstallTarget } from './target'

type MacTarget = Extract<InstallTarget, { platform: 'darwin' }>

/** A release zip is about 200 MB and unpacks to about 600 MB (APFS clones the kept versions for free). */
const MIN_FREE_BYTES = 1_000 * 1024 * 1024
const TOOL_TIMEOUT_MS = 5 * 60_000
const PROBE_TIMEOUT_MS = 90_000

/** The signed release zip of a Mac build, as the release workflow names it. */
export function macAssetName(version: string, arch: LinuxArch): string {
  return `Mousse-${version}-${arch}-mac.zip`
}

/** The bundle's Team ID, as `codesign -dv` prints it. */
export function teamIdentifier(codesignOutput: string): string | undefined {
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/mu.exec(codesignOutput)?.[1]
  return team && team !== 'not set' ? team : undefined
}

/**
 * Whether the bundle at `app` can be updated in place: signed by a team (an ad-hoc build can't be checked against
 * the release), and in a folder this user can write, where the kept versions go beside it (same volume).
 */
export function macBundleProblem(app: string): string | undefined {
  try {
    accessSync(dirname(app), constants.W_OK)
    accessSync(app, constants.W_OK)
  } catch {
    return `${app} is in a folder this user can't write. Move Mousse.app to ~/Applications (or make it yours), then run mousse-cli service install there.`
  }
  return undefined
}

/**
 * macOS: the CLI runs inside the signed `Mousse.app` the login agent starts (`Contents/Resources/mousse-cli`). An
 * update downloads the architecture's signed release zip, unpacks it with `ditto` and accepts the bundle only when
 * its signature verifies, Gatekeeper accepts it, its Team ID is the running bundle's, and it reports the version. The
 * running bundle is cloned into `root` for Roll back (APFS shares the blocks), and the handoff swaps the bundle at its
 * path, so the login agent's program, the app's data and its keychain items stay as they were.
 */
export class MacInstaller extends BaseInstaller {
  protected readonly minFreeBytes = MIN_FREE_BYTES
  readonly switchesAtActivate = false
  private team: string | undefined

  constructor(target: MacTarget, current: string, deps: InstallerDeps = {}) {
    super(target, current, deps)
  }

  get app(): string {
    return (this.target as MacTarget).app
  }

  assetName(version: string): string {
    return macAssetName(version, this.target.arch)
  }

  hasVersion(version: string): boolean {
    return existsSync(join(this.root, version, 'Mousse.app', 'Contents', 'Info.plist'))
  }

  protected async unpack(file: string, staging: string): Promise<void> {
    await this.run('/usr/bin/ditto', ['-x', '-k', file, staging], { env: this.env, timeoutMs: TOOL_TIMEOUT_MS })
    rmSync(file, { force: true })
    if (!existsSync(join(staging, 'Mousse.app', 'Contents', 'Info.plist'))) throw new Error('The zip holds no Mousse.app.')
  }

  /** The running bundle's team; every version installed must carry the same one. */
  private async runningTeam(): Promise<string> {
    if (this.team) return this.team
    const team = teamIdentifier(await this.run('/usr/bin/codesign', ['-dv', '--verbose=2', this.app], { env: this.env, timeoutMs: TOOL_TIMEOUT_MS }))
    if (!team) throw new Error(`${this.app} is not signed by a team, so no update can be checked against it.`)
    return (this.team = team)
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const app = join(directory, 'Mousse.app')
    await this.run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { env: this.env, timeoutMs: TOOL_TIMEOUT_MS }).catch((error: unknown) => {
      throw new Error(`Its signature does not verify: ${error instanceof Error ? error.message : String(error)}`)
    })
    const team = teamIdentifier(await this.run('/usr/bin/codesign', ['-dv', '--verbose=2', app], { env: this.env, timeoutMs: TOOL_TIMEOUT_MS }))
    const running = await this.runningTeam()
    if (team !== running) throw new Error(`It is signed by team ${team ?? 'none'}, not ${running}.`)
    await this.run('/usr/sbin/spctl', ['--assess', '--type', 'execute', app], { env: this.env, timeoutMs: TOOL_TIMEOUT_MS }).catch((error: unknown) => {
      throw new Error(`Gatekeeper does not accept it: ${error instanceof Error ? error.message : String(error)}`)
    })
    const reported = reportedVersion(
      await this.run(join(app, 'Contents', 'Resources', 'mousse-cli'), ['--version'], { env: childEnvironment(this.env), timeoutMs: PROBE_TIMEOUT_MS })
    )
    if (reported !== version) throw new Error(`The release zip for ${version} reports version ${reported}.`)
  }

  /** The running bundle, cloned into `root/<current>`: what Roll back swaps in, and where the handoff runs from. */
  protected async keepCurrent(_report: Report): Promise<void> {
    if (this.hasVersion(this.current)) return
    await cloneBundle(this.app, join(this.root, this.current, 'Mousse.app'), this.env, this.deps.run)
  }

  /** The kept bundle of `version`'s CLI: the handoff runs from it, never from the bundle it swaps. */
  cliOf(version: string): string {
    return join(this.root, version, 'Mousse.app', 'Contents', 'Resources', 'mousse-cli')
  }
}

/** Copies a bundle as an APFS clone (`cp -c`), falling back to `ditto`; the copy appears in one rename. */
async function cloneBundle(
  from: string,
  to: string,
  env: NodeJS.ProcessEnv,
  run: InstallerDeps['run'] = runProgram
): Promise<void> {
  // Copied next to where it goes (one volume), then renamed into place whole.
  const temporary = join(dirname(to), `${STAGING_PREFIX}keep-${randomBytes(4).toString('hex')}`)
  const into = join(temporary, basename(to))
  try {
    await run('/bin/mkdir', ['-p', temporary], { env, timeoutMs: TOOL_TIMEOUT_MS })
    await run('/bin/cp', ['-cR', from, into], { env, timeoutMs: TOOL_TIMEOUT_MS }).catch(() =>
      run('/usr/bin/ditto', [from, into], { env, timeoutMs: TOOL_TIMEOUT_MS })
    )
    renameSync(into, to)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

/**
 * Makes the bundle at `target.app` the kept `version`: a clone of it is placed beside the bundle, then the bundle
 * moves aside and the clone takes its path (two renames on one volume; a failure of the second puts the first back).
 * The kept versions in `root` are never moved, so a handoff running from one is not disturbed. The service must be
 * stopped.
 */
export async function swapBundle(target: MacTarget, version: string, env: NodeJS.ProcessEnv = process.env, run?: InstallerDeps['run']): Promise<void> {
  const kept = join(target.root, version, 'Mousse.app')
  if (!existsSync(join(kept, 'Contents', 'Info.plist'))) throw new Error(`Mousse ${version} is not kept in ${target.root}.`)
  const fresh = join(dirname(target.app), `.Mousse-${version}-${randomBytes(4).toString('hex')}.app`)
  const aside = join(target.root, `${STAGING_PREFIX}old-${randomBytes(4).toString('hex')}`)
  await cloneBundle(kept, fresh, env, run)
  try {
    renameSync(target.app, aside)
    try {
      renameSync(fresh, target.app)
    } catch (error) {
      renameSync(aside, target.app)
      throw error
    }
  } finally {
    rmSync(fresh, { recursive: true, force: true })
  }
  rmSync(aside, { recursive: true, force: true })
}
