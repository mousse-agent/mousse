import { existsSync, realpathSync } from 'node:fs'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { InstallProgress } from '../driver'
import type { InstanceEnv } from '../env'
import { downloadArtifact } from '../agents/install'
import { runHarness } from '../spawn'

/**
 * Installs Claude Code the way Anthropic's own installer does (https://claude.ai/install.sh and install.ps1): the
 * newest release from Anthropic's download address, checked against the SHA-256 in that release's manifest, then its
 * own `claude install`, which puts it in `~/.local/bin`. It is the user's own Claude Code from then on: it keeps itself
 * up to date and runs in their terminal too.
 */
const RELEASES = 'https://downloads.claude.ai/claude-code-releases'
const SETUP_TIMEOUT_MS = 5 * 60_000
const INFO_TIMEOUT_MS = 30_000

/** The release folder for this computer, as the manifest names it. */
export function claudePlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch, exists: (path: string) => boolean = existsSync): string {
  const musl = platform === 'linux' && exists(arch === 'arm64' ? '/lib/libc.musl-aarch64.so.1' : '/lib/libc.musl-x86_64.so.1')
  return `${platform}-${arch}${musl ? '-musl' : ''}`
}

export interface ClaudeInstallOptions {
  /** The user's own environment: the install never belongs to one entry's private home. */
  env: InstanceEnv
  /** A folder of Mousse's own for the download; emptied and deleted at the end. */
  staging: string
  onProgress: (progress: InstallProgress) => void
  signal: AbortSignal
  /** Test seams. */
  fetch?: typeof fetch
  run?: typeof runHarness
  platform?: string
}

export async function installClaudeCode(options: ClaudeInstallOptions): Promise<void> {
  const { signal, onProgress, staging } = options
  const platform = options.platform ?? claudePlatform()
  const read = async (path: string): Promise<string> => {
    const response = await (options.fetch ?? fetch)(`${RELEASES}/${path}`, { signal: AbortSignal.any([signal, AbortSignal.timeout(INFO_TIMEOUT_MS)]) })
    if (!response.ok) throw new Error(`Claude Code could not be downloaded (${response.status}). Try again later.`)
    return response.text()
  }
  onProgress({ message: 'Finding the newest version' })
  const version = (await read('latest')).trim()
  // A page in place of the version (a network sign-in, a country Claude is not offered in) never reaches an address.
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('Claude Code could not be downloaded: its download page did not answer. Try again later.')
  const manifest = JSON.parse(await read(`${version}/manifest.json`)) as { platforms?: Record<string, { binary?: unknown; checksum?: unknown } | undefined> }
  const release = manifest.platforms?.[platform]
  if (!release || typeof release.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(release.checksum)) throw new Error('Claude Code is not available for this computer.')
  const file = platform.startsWith('win32') ? 'claude.exe' : 'claude'
  const target = join(staging, file)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true, mode: 0o700 })
  try {
    const { sha256 } = await downloadArtifact(`${RELEASES}/${version}/${platform}/${file}`, target, {
      label: 'Claude Code', signal, onProgress, ...(options.fetch ? { fetch: options.fetch } : {})
    })
    if (sha256 !== release.checksum) throw new Error('The Claude Code download was damaged. Try again.')
    await chmod(target, 0o700)
    onProgress({ message: 'Setting up' })
    const result = await (options.run ?? runHarness)(options.env, 'install', target, ['install'], { timeoutMs: SETUP_TIMEOUT_MS, signal, cwd: staging })
    signal.throwIfAborted()
    if (result.code !== 0) {
      const why = result.timedOut ? 'it did not finish in time' : result.spawnError ?? `it ended with code ${result.code}`
      throw new Error(`Claude Code could not be set up: ${why}.`)
    }
  } finally {
    // Windows keeps the file of a program that has just ended for a moment.
    await rm(staging, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => undefined)
  }
}

/**
 * The Claude Code just installed, when `runs` (the executable an entry runs without it) is another one, such as a broken
 * copy that comes earlier on PATH: the entry is then set to the installed one, or its Install would change nothing.
 */
export function installedInstead(runs: string | undefined, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const home = (platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
  const installed = join(home, '.local', 'bin', platform === 'win32' ? 'claude.exe' : 'claude')
  if (!existsSync(installed)) return undefined
  const real = (path: string) => { try { return realpathSync(path) } catch { return path } }
  return runs !== undefined && real(runs) === real(installed) ? undefined : installed
}
