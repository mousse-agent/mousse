import { accessSync, constants, existsSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { BaseInstaller, childEnvironment, reportedVersion, runProgram, type InstallerDeps, type Report, type RunOptions } from './installer'
import { treeDigest, writeReleaseRecord, type ReleaseRecord } from './integrity'
import { STAGING_PREFIX } from './linuxLayout'
import type { LinuxArch } from './releaseAssets'
import type { InstallTarget } from './target'

type MacTarget = Extract<InstallTarget, { platform: 'darwin' }>
type Run = (command: string, args: string[], options: RunOptions) => Promise<string>

/** A release zip is about 200 MB and unpacks to about 600 MB (APFS clones the kept versions for free). */
const MIN_FREE_BYTES = 1_000 * 1024 * 1024
const TOOL_TIMEOUT_MS = 5 * 60_000
const PROBE_TIMEOUT_MS = 90_000
/** The bundle a swap moved aside, beside `Mousse.app`, until the new one is confirmed. */
const ASIDE = /^\.Mousse-.+-[0-9a-f]{8}\.app$/u

/** The signed release zip of a Mac build, as the release workflow names it. */
export function macAssetName(version: string, arch: LinuxArch): string {
  return `Mousse-${version}-${arch}-mac.zip`
}

/** The bundle's Team ID, as `codesign -dv` prints it. */
export function teamIdentifier(codesignOutput: string): string | undefined {
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/mu.exec(codesignOutput)?.[1]
  return team && team !== 'not set' ? team : undefined
}

/** The designated requirement `codesign -d -r-` prints: what any code must satisfy to count as this app. */
export function designatedRequirement(codesignOutput: string): string | undefined {
  return /^designated => (.+)$/mu.exec(codesignOutput)?.[1]?.trim() || undefined
}

// ---------------------------------------------------------------------------- one atomic swap

type Exchange = (a: string, b: string) => void
let exchange: Exchange | null | undefined

/**
 * Exchanges two paths on one volume in one call (`renameatx_np` with `RENAME_SWAP`): at every moment each path holds
 * one whole bundle, so an interruption leaves `Mousse.app` either the old bundle or the new one, never missing.
 * Null where it can't be loaded; nothing then swaps (there is no two-rename fallback).
 */
export function atomicExchange(): Exchange | null {
  if (exchange !== undefined) return exchange
  try {
    const load = createRequire(typeof __filename === 'string' ? __filename : import.meta.url)
    const ffi = load('koffi') as typeof import('koffi')
    const libc = ffi.load('/usr/lib/libSystem.B.dylib')
    const renameatx = libc.func('int renameatx_np(int fromfd, const char *from, int tofd, const char *to, unsigned int flags)') as (
      fromfd: number,
      from: string,
      tofd: number,
      to: string,
      flags: number
    ) => number
    const AT_FDCWD = -2
    const RENAME_SWAP = 0x2
    exchange = (a, b) => {
      if (renameatx(AT_FDCWD, a, AT_FDCWD, b, RENAME_SWAP) !== 0) throw new Error(`renameatx_np(${a}, ${b}, RENAME_SWAP) failed (errno ${ffi.errno()}).`)
    }
  } catch {
    exchange = null
  }
  return exchange
}

/**
 * Whether the bundle at `app` can be updated in place: in a folder this user can write, where the kept versions go
 * beside it (same volume), on a system where the bundle can be swapped atomically.
 */
export function macBundleProblem(app: string, swap: () => Exchange | null = atomicExchange): string | undefined {
  try {
    accessSync(dirname(app), constants.W_OK)
    accessSync(app, constants.W_OK)
  } catch {
    return `${app} is in a folder this user can't write. Move Mousse.app to ~/Applications (or make it yours), then run mousse-cli service install there.`
  }
  if (!swap()) return 'This Mac can\'t swap Mousse.app in one step (renameatx_np could not be loaded), so it does not update itself.'
  return undefined
}

/**
 * The signature checks every bundle passes before anything of it runs or is swapped in: it verifies (deep, strict),
 * it satisfies the running bundle's designated requirement (the same signer: the same Team ID for a Developer ID
 * build, the same certificate otherwise), it carries the running bundle's Team ID when that has one, and Gatekeeper
 * accepts it whenever it accepts the running bundle. An ad hoc running bundle can't be checked against: refused.
 */
export class MacSignature {
  private running: Promise<{ requirement: string; team?: string; gatekeeper: boolean }> | undefined

  constructor(
    readonly app: string,
    private readonly run: Run,
    private readonly env: NodeJS.ProcessEnv
  ) {}

  private tool(command: string, args: string[]): Promise<string> {
    return this.run(command, args, { env: this.env, timeoutMs: TOOL_TIMEOUT_MS })
  }

  private reference(): Promise<{ requirement: string; team?: string; gatekeeper: boolean }> {
    this.running ??= (async () => {
      const requirement = designatedRequirement(await this.tool('/usr/bin/codesign', ['-d', '-r-', this.app]))
      if (!requirement || /^cdhash /u.test(requirement)) throw new Error(`${this.app} is signed ad hoc, so no update can be checked against it.`)
      const team = teamIdentifier(await this.tool('/usr/bin/codesign', ['-dv', '--verbose=2', this.app]))
      const gatekeeper = await this.tool('/usr/sbin/spctl', ['--assess', '--type', 'execute', this.app]).then(
        () => true,
        () => false
      )
      return { requirement, ...(team ? { team } : {}), gatekeeper }
    })()
    return this.running
  }

  async check(bundle: string): Promise<void> {
    const reference = await this.reference()
    await this.tool('/usr/bin/codesign', ['--verify', '--deep', '--strict', `--test-requirement==${reference.requirement}`, bundle]).catch((error: unknown) => {
      throw new Error(`Its signature does not verify as this app's: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (reference.team) {
      const team = teamIdentifier(await this.tool('/usr/bin/codesign', ['-dv', '--verbose=2', bundle]))
      if (team !== reference.team) throw new Error(`It is signed by team ${team ?? 'none'}, not ${reference.team}.`)
    }
    if (reference.gatekeeper)
      await this.tool('/usr/sbin/spctl', ['--assess', '--type', 'execute', bundle]).catch((error: unknown) => {
        throw new Error(`Gatekeeper does not accept it: ${error instanceof Error ? error.message : String(error)}`)
      })
  }
}

/**
 * macOS: the CLI runs inside the signed `Mousse.app` the login agent starts (`Contents/Resources/mousse-cli`). An
 * update downloads the architecture's signed release zip, unpacks it with `ditto` and accepts the bundle only when it
 * passes `MacSignature` and reports the version. The running bundle is cloned into `root` for Roll back (APFS shares
 * the blocks) and checked the same way; a kept bundle is checked again before it is used. The handoff swaps a clone of
 * the kept bundle with the bundle at its path in one call (`atomicExchange`), so the login agent's program, the app's
 * data and its keychain items stay as they were.
 */
export class MacInstaller extends BaseInstaller {
  protected readonly minFreeBytes = MIN_FREE_BYTES
  readonly switchesAtActivate = false
  readonly signature: MacSignature

  constructor(target: MacTarget, current: string, deps: InstallerDeps = {}) {
    super(target, current, deps)
    this.signature = new MacSignature(target.app, (c, a, o) => this.run(c, a, o), this.env)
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

  /** The bundle as unpacked from the checked zip, digested before anything of it runs. */
  protected async treeOf(directory: string): Promise<string> {
    return treeDigest(join(directory, 'Mousse.app'), [])
  }

  /** A kept bundle is used again only while it is, file for file, what was checked (`checkBundle`). */
  protected async checkKept(directory: string, record: ReleaseRecord): Promise<void> {
    await checkBundle(join(directory, 'Mousse.app'), record, this.signature)
  }

  protected async validate(directory: string, version: string): Promise<void> {
    const app = join(directory, 'Mousse.app')
    // Nothing of it runs before its signature checks out.
    await this.signature.check(app)
    const reported = reportedVersion(
      await this.run(join(app, 'Contents', 'Resources', 'mousse-cli'), ['--version'], { env: childEnvironment(this.env), timeoutMs: PROBE_TIMEOUT_MS })
    )
    if (reported !== version) throw new Error(`The release zip for ${version} reports version ${reported}.`)
  }

  /**
   * The running bundle, cloned into `root/<current>`, checked and digested (its record says it is a copy of the running
   * version): what Roll back swaps in, and where the handoff runs from.
   */
  protected async keepCurrent(_report: Report): Promise<void> {
    const kept = join(this.root, this.current, 'Mousse.app')
    if (this.hasVersion(this.current)) {
      try {
        await this.verifyKept(this.current)
        return
      } catch {
        rmSync(join(this.root, this.current), { recursive: true, force: true })
      }
    }
    await cloneBundle(this.app, kept, this.env, this.deps.run)
    await this.signature.check(kept)
    writeReleaseRecord(dirname(kept), { version: this.current, asset: this.assetName(this.current), tree: await treeDigest(kept, []), source: 'running' })
  }

  /** The kept bundle of `version`'s CLI: the handoff runs from it, never from the bundle it swaps. */
  cliOf(version: string): string {
    return join(this.root, version, 'Mousse.app', 'Contents', 'Resources', 'mousse-cli')
  }
}

/**
 * A bundle is what its record says, with no network: the same files (`treeDigest`, taken when it was unpacked from
 * the checked zip or cloned from the running bundle and checked), still signed as this app. Throws why not.
 */
export async function checkBundle(bundle: string, record: ReleaseRecord, signature: Pick<MacSignature, 'check'>): Promise<void> {
  if (!record.tree) throw new Error(`The record of ${record.version} has no digest of its bundle.`)
  if ((await treeDigest(bundle, [])) !== record.tree) throw new Error(`${bundle} is not the ${record.version} bundle that was checked.`)
  await signature.check(bundle)
}

/** Preserves bundle permissions with an APFS clone (`cp -cRp`), falling back to `ditto`; the copy appears in one rename. */
export async function cloneBundle(from: string, to: string, env: NodeJS.ProcessEnv, run: InstallerDeps['run'] = runProgram): Promise<void> {
  // Copied next to where it goes (one volume), then renamed into place whole.
  const temporary = join(dirname(to), `${STAGING_PREFIX}keep-${randomBytes(4).toString('hex')}`)
  const into = join(temporary, basename(to))
  try {
    await run('/bin/mkdir', ['-p', temporary], { env, timeoutMs: TOOL_TIMEOUT_MS })
    await run('/bin/cp', ['-cRp', from, into], { env, timeoutMs: TOOL_TIMEOUT_MS }).catch(() => run('/usr/bin/ditto', [from, into], { env, timeoutMs: TOOL_TIMEOUT_MS }))
    renameSync(into, to)
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

/**
 * Makes the bundle at `target.app` the kept `version`, with the service stopped: a clone of the kept bundle is made
 * beside the bundle (one volume) and checked (`check`), then the two paths are exchanged in one call. The bundle that
 * was there now sits at the clone's path and stays until `commit` (the new version came up) or `undo` (exchanged back
 * in one call, then the rejected bundle goes). The kept versions in `root` are never moved, so a handoff running from
 * one is not disturbed.
 */
export async function swapBundle(
  target: MacTarget,
  version: string,
  options: { env?: NodeJS.ProcessEnv; run?: InstallerDeps['run']; check?: (bundle: string) => Promise<void>; exchange?: Exchange | null } = {}
): Promise<{ commit(): void; undo(): Promise<void> }> {
  const swap = options.exchange === undefined ? atomicExchange() : options.exchange
  if (!swap) throw new Error('Mousse.app can\'t be swapped in one step on this Mac.')
  const kept = join(target.root, version, 'Mousse.app')
  if (!existsSync(join(kept, 'Contents', 'Info.plist'))) throw new Error(`Mousse ${version} is not kept in ${target.root}.`)
  const aside = join(dirname(target.app), `.Mousse-${version}-${randomBytes(4).toString('hex')}.app`)
  try {
    await cloneBundle(kept, aside, options.env ?? process.env, options.run)
    await options.check?.(aside)
    swap(aside, target.app)
  } catch (error) {
    rmSync(aside, { recursive: true, force: true })
    throw error
  }
  let settled = false
  return {
    commit() {
      if (settled) return
      settled = true
      rmSync(aside, { recursive: true, force: true })
    },
    async undo() {
      if (settled) return
      swap(aside, target.app)
      settled = true
      rmSync(aside, { recursive: true, force: true })
    }
  }
}

/** Bundles a swap left aside (a handoff that was killed), removed once the switch is settled. */
export function removeLeftAside(app: string): void {
  let names: string[] = []
  try {
    names = readdirSync(dirname(app))
  } catch {
    return
  }
  for (const name of names) if (ASIDE.test(name)) rmSync(join(dirname(app), name), { recursive: true, force: true })
}
