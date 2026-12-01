import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'
import { mousseCheckoutRoot } from './checkout'
import { appArmorRestrictsUserns, onChildPath } from './probe'

/**
 * The programs Mousse ships for bots' command sandbox on Linux and WSL 2 (`native/sandbox-helpers`,
 * docs/plans/bot-sandbox-setting.md "Shipped helpers"), each in a folder of its own so a PATH can name one without the
 * others:
 * - `bwrap`: bubblewrap, which starts every sandboxed command (Mousse's runner and Claude Code's sandbox);
 * - `socat`: what Claude Code's own sandbox runs to reach its proxy from inside the sandbox;
 * - `relay`: Mousse's relay (`mousse-sandbox-relay`), which gives a command of Mousse's runner the public web from a
 *   network namespace of its own.
 *
 * A package has them in `resources/sandbox-helpers`; a checkout in `native/sandbox-helpers/target/package` once
 * `scripts/build-sandbox-helpers.mjs` built them. They are preferred to the system's; the system's are the fallback,
 * and come first where Ubuntu's AppArmor rule allows user namespaces only to `/usr/bin/bwrap`.
 * `MOUSSE_SANDBOX_HELPERS=system` turns the shipped ones off: the sandbox then uses the system's alone, as before.
 */
export interface LinuxSandboxHelpers {
  bwrap?: string
  socat?: string
  relay?: string
}

/** Each helper's folder and file under the helpers' root. */
const HELPER_PATHS: Readonly<Record<keyof LinuxSandboxHelpers, readonly [string, string]>> = {
  bwrap: ['bwrap', 'bwrap'],
  socat: ['socat', 'socat'],
  relay: ['relay', 'mousse-sandbox-relay']
}

function isProgram(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * The shipped helpers present here: a package's own `resources/sandbox-helpers` first, then, in a checkout of Mousse
 * only, its built `native/sandbox-helpers/target/package`. No other folder is looked in, so a copy planted elsewhere is
 * never run.
 */
export function findLinuxSandboxHelpers(
  moduleFolder: string = dirname(fileURLToPath(import.meta.url)),
  resources: string | undefined = (process as { resourcesPath?: string }).resourcesPath,
  present: (path: string) => boolean = isProgram
): LinuxSandboxHelpers {
  const roots: string[] = []
  if (resources) roots.push(join(resources, 'sandbox-helpers'))
  const checkout = mousseCheckoutRoot(moduleFolder)
  if (checkout) roots.push(join(checkout, 'native', 'sandbox-helpers', 'target', 'package'))
  for (const root of roots) {
    const found: LinuxSandboxHelpers = {}
    for (const [name, [folder, file]] of Object.entries(HELPER_PATHS) as Array<[keyof LinuxSandboxHelpers, readonly [string, string]]>) {
      const path = join(root, folder, file)
      if (present(path)) found[name] = path
    }
    if (Object.keys(found).length) return found
  }
  return {}
}

let found: LinuxSandboxHelpers | undefined

/** The shipped helpers of this Mousse, looked for once; none off Linux or with `MOUSSE_SANDBOX_HELPERS=system`. */
export function linuxSandboxHelpers(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): LinuxSandboxHelpers {
  if (platform !== 'linux' || env.MOUSSE_SANDBOX_HELPERS?.trim().toLowerCase() === 'system') return {}
  found ??= findLinuxSandboxHelpers()
  return found
}

/**
 * The bubblewrap programs a sandbox may start, in the order they are tried: the shipped one, then the first on the
 * command's own PATH. Where AppArmor allows user namespaces only to programs it has a profile for (Ubuntu 23.10 and
 * later: `kernel.apparmor_restrict_unprivileged_userns`), the system's comes first: Ubuntu's profiles name
 * `/usr/bin/bwrap`, never a program at another path.
 */
export function bubblewrapCandidates(env: NodeJS.ProcessEnv, helpers: LinuxSandboxHelpers = linuxSandboxHelpers(), restricted: () => boolean = appArmorRestrictsUserns, isFile?: (path: string) => boolean): string[] {
  const system = onChildPath('bwrap', env, isFile)
  const order = system && restricted() ? [system, helpers.bwrap] : [helpers.bwrap, system]
  return [...new Set(order.filter((path): path is string => Boolean(path)))]
}

/** The bubblewrap that last started a probe, by the list of candidates it was picked from. */
const started = new Map<string, string>()

/**
 * Probes each candidate in turn (`bubblewrapCandidates`) and keeps the first that starts, which every launch with the
 * same candidates then uses (`chosenBubblewrap`). Undefined when one started; else the most telling failure: user
 * namespaces refused, then the first candidate's.
 */
export async function probeBubblewrapCandidates(candidates: readonly string[], probe: (program: string) => Promise<BotSandboxUnavailable | undefined>): Promise<BotSandboxUnavailable | undefined> {
  const key = candidates.join('\u0000')
  const failures: BotSandboxUnavailable[] = []
  for (const program of candidates) {
    const failure = await probe(program)
    if (!failure) {
      started.set(key, program)
      return undefined
    }
    failures.push(failure)
  }
  started.delete(key)
  return failures.find((failure) => failure.reason === 'userns_blocked') ?? failures[0]
}

/** The bubblewrap a launch with `env` uses: the one its probe kept, else the first candidate. */
export function chosenBubblewrap(env: NodeJS.ProcessEnv, helpers: LinuxSandboxHelpers = linuxSandboxHelpers(), restricted: () => boolean = appArmorRestrictsUserns, isFile?: (path: string) => boolean): string | undefined {
  const candidates = bubblewrapCandidates(env, helpers, restricted, isFile)
  return started.get(candidates.join('\u0000')) ?? candidates[0]
}

/**
 * The shipped helpers' folders a Claude Code launch with `env` puts first on its PATH, where Claude Code looks for
 * `bwrap` and `socat` (it takes no path for them from Mousse's settings): bubblewrap's when the shipped one is the one
 * kept (`chosenBubblewrap`), and socat's whenever it is shipped.
 */
export function claudeHelperFolders(env: NodeJS.ProcessEnv, helpers: LinuxSandboxHelpers = linuxSandboxHelpers(), restricted: () => boolean = appArmorRestrictsUserns): string[] {
  const bwrap = chosenBubblewrap(env, helpers, restricted)
  return [...(bwrap && bwrap === helpers.bwrap ? [dirname(bwrap)] : []), ...(helpers.socat ? [dirname(helpers.socat)] : [])]
}

/** `env` with `folders` first on its PATH (unchanged without any). */
export function withFoldersOnPath(env: NodeJS.ProcessEnv, folders: readonly string[]): NodeJS.ProcessEnv {
  if (!folders.length) return env
  const path = env.PATH ?? ''
  const rest = path.split(delimiter).filter((folder) => folder && !folders.includes(folder))
  return { ...env, PATH: [...folders, ...rest].join(delimiter) }
}

/** Forgets which bubblewrap started (a test's start). */
export function forgetChosenBubblewrap(): void {
  started.clear()
}
