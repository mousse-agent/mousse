import { readFileSync } from 'node:fs'
import { botSandboxOsName, type BotSandboxGivenNetwork, type BotSandboxPackage, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'
import type { BotSandboxSupport } from './BotSandboxResolver'
import { sharedBotConnectProxy } from './connectProxy'
import { bubblewrapCandidates, linuxSandboxHelpers, probeBubblewrapCandidates, type LinuxSandboxHelpers } from './linuxHelpers'
import { SANDBOX_EXEC } from './mousseRunner'
import { isWsl1, linuxStartFailure, missingPackages, onChildPath, probeBubblewrap, runProbe } from './probe'

/** Claude Code, in the owner's words. */
export const CLAUDE_SANDBOX_PROVIDER = 'Claude Code'

/** What the card's details say when a locked entry's Claude Code has no sandbox evidence on this computer. */
export const CLAUDE_NO_SANDBOX_EVIDENCE = 'no evidence for this Claude Code version'

/**
 * What the card's details say on WSL with a Windows drive mounted (`windowsDriveMounted`). Claude Code's sandbox
 * (2.1.291, checked on WSL 2 Ubuntu 24.04) protects its settings folders on every Windows drive it sees, creating the
 * ones that don't exist, which it can't do on a Windows drive: every command then fails before it runs.
 */
export const CLAUDE_WSL_WINDOWS_DRIVE = "Claude Code's sandbox can't start on WSL while a Windows drive is mounted: it tries to create folders on the drive, such as C:\\Program Files\\ClaudeCode (bwrap: Can't mkdir /mnt/c/Program Files/ClaudeCode: Permission denied)."

/** Whether a Windows drive is mounted in this Linux (WSL's `drvfs`, or `9p` serving one), from `/proc/mounts`. */
export function windowsDriveMounted(read: () => string = () => readFileSync('/proc/mounts', 'utf8')): boolean {
  let mounts: string
  try {
    mounts = read()
  } catch {
    return false
  }
  return mounts.split('\n').some((line) => {
    const [, , type, options = ''] = line.split(' ')
    return type === 'drvfs' || (type === '9p' && /(^|[,;])aname=drvfs([,;]|$)/.test(options))
  })
}

/**
 * The resolver's adapter for Claude Code's own command sandbox (`HarnessDriver.botSandbox`, docs/plans/
 * bot-sandbox-setting.md): Seatbelt on macOS, bubblewrap and socat on Linux and WSL 2, none on Windows. The probe
 * starts what Claude Code starts, with the entry's own PATH (Claude Code looks `bwrap` and `socat` up there, never in
 * the extra folders Mousse searches for programs, so a launch puts the ones Mousse ships first there: `claudeHelperFolders`):
 * a harmless command in bubblewrap, or under `sandbox-exec`. With the
 * public web it also starts Mousse's proxy (`sharedBotConnectProxy`), which the sandbox's `network.httpProxyPort`
 * names. `lockedEvidence`: a locked entry holds commands in the sandbox only with evidence for the Claude Code version
 * it runs here.
 */
export function claudeSandboxSupport(input: {
  platform: NodeJS.Platform
  /** The entry's environment, with its launch variables: the PATH Claude Code and its commands search. */
  env: NodeJS.ProcessEnv
  /** The Claude Code program the entry is set to, when set. */
  cliPath?: string
  lockedEvidence?: () => Promise<boolean>
  run?: typeof runProbe
  wsl1?: () => boolean
  isFile?: (path: string) => boolean
  proxy?: () => Promise<unknown>
  /** Whether a Windows drive is mounted here (`windowsDriveMounted`). */
  windowsDrive?: () => boolean
  /** The helpers Mousse ships here (`linuxSandboxHelpers`). */
  helpers?: LinuxSandboxHelpers
  /** Whether AppArmor restricts user namespaces here (`appArmorRestrictsUserns`). */
  restricted?: () => boolean
}): BotSandboxSupport {
  const { platform, env } = input
  const run = input.run ?? runProbe
  const proxy = input.proxy ?? sharedBotConnectProxy
  /** The proxy of an open network starts, or why the sandbox can't use it. */
  const proxyStarts = async (network: BotSandboxGivenNetwork): Promise<BotSandboxUnavailable | undefined> => {
    if (network.kind !== 'public') return undefined
    try {
      await proxy()
      return undefined
    } catch (error) {
      return { reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: `Mousse's network proxy for sandboxed commands did not start: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  return {
    runtime: 'claude',
    // Its sandbox reaches the network only through a proxy: Mousse's, which takes public addresses only.
    networks: { gives: ['blocked', 'public'], open: 'public' },
    key: `${platform}\u0000${env.PATH ?? env.Path ?? ''}\u0000${input.cliPath ?? ''}`,
    unsupported: () => (platform === 'linux' || platform === 'darwin' ? undefined : { reason: 'unsupported_os', provider: CLAUDE_SANDBOX_PROVIDER, os: botSandboxOsName(platform), repair: 'none' }),
    probe: async (network) => {
      if (input.lockedEvidence && !(await input.lockedEvidence())) return { reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: CLAUDE_NO_SANDBOX_EVIDENCE }
      if (platform === 'linux') {
        if ((input.wsl1 ?? isWsl1)()) return { reason: 'wsl1', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none' }
        // The shipped bubblewrap and socat first, then the system's (`linuxHelpers.ts`): the turn puts the shipped ones'
        // folders first on Claude Code's PATH (`claudeHelperFolders`).
        const helpers = input.helpers ?? linuxSandboxHelpers(platform)
        const candidates = bubblewrapCandidates(env, helpers, input.restricted, input.isFile)
        const missing: BotSandboxPackage[] = [...(helpers.socat || onChildPath('socat', env, input.isFile) ? [] : ['socat' as const]), ...(candidates.length ? [] : ['bubblewrap' as const])]
        if (missing.length) return missingPackages(missing, CLAUDE_SANDBOX_PROVIDER)
        if ((input.windowsDrive ?? windowsDriveMounted)()) return { reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: CLAUDE_WSL_WINDOWS_DRIVE }
        // Claude Code's sandbox always has a network namespace of its own: the public web goes through its proxy.
        return (await probeBubblewrapCandidates(candidates, 'claude', (program) => probeBubblewrap(program, env, true, CLAUDE_SANDBOX_PROVIDER, run))) ?? proxyStarts(network)
      }
      if (platform === 'darwin') {
        const result = await run(SANDBOX_EXEC, ['-p', '(version 1)\n(allow default)', '/usr/bin/true'], env)
        if (result.code !== 0) return { reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', ...(result.output.trim() ? { detail: result.output.trim().slice(-600) } : {}) }
        return proxyStarts(network)
      }
      return { reason: 'unsupported_os', provider: CLAUDE_SANDBOX_PROVIDER, os: botSandboxOsName(platform), repair: 'none' }
    },
    // Linux: the system's folders and the bot's are readable, and /tmp is shared; macOS: everything but the home folder.
    reach: (network) => platform === 'linux'
      ? { reads: 0, writes: 0, network: network.kind !== 'blocked', publicOnly: true, sharedTemp: true }
      : { reads: 1, writes: 0, network: network.kind !== 'blocked', publicOnly: true }
  }
}

/**
 * What Claude Code prints when its sandbox can't start (checked in the pinned 2.1.291 binary):
 * - at its start, with `failIfUnavailable`: `Error: sandbox required but unavailable: <reasons>` then
 *   `sandbox.failIfUnavailable is set — refusing to start without a working sandbox.`, and it exits 1. Its reasons for
 *   a Linux computer include `bubblewrap (bwrap) not installed` and `socat not installed`;
 * - at a command, when the sandbox fails to set up: `Sandbox is required but failed to initialize: <reason>`;
 * - at its start on Linux, when its subprocess scrub (`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, set only on a turn whose
 *   commands are held) finds no bubblewrap: `bubblewrap is required for subprocess env scrubbing and isolation. …`, or
 *   `sandbox.bwrapPath is set to <path> but it is not an executable file. …`, and it exits 1;
 * - bubblewrap's or `sandbox-exec`'s own words, when the sandbox itself fails to start a command (`bwrap: …`,
 *   `sandbox-exec: …`), before any of the command runs. On WSL, `bwrap: Can't mkdir /mnt/<drive>/…` is the Windows
 *   drive case (`CLAUDE_WSL_WINDOWS_DRIVE`).
 */
const CLAUDE_REQUIRED = /sandbox required but unavailable:?([^\n]*)|Sandbox is required but failed to initialize:?([^\n]*)|bubblewrap is required for subprocess env scrubbing[^\n]*|sandbox\.bwrapPath is set to [^\n]*/i
const SANDBOX_PROGRAM_FAILED = /^(bwrap|sandbox-exec): [^\n]+/m
const WSL_DRIVE_MKDIR = /^bwrap: Can't mkdir \/mnt\/[a-z]\//im

/**
 * The reason a Claude Code sandbox did not start, read from what Claude Code or a command printed (`text`), or
 * undefined when it says nothing of the kind: a command's own failure (a GitHub sign-in error, a DNS outage) is never a
 * sandbox failure.
 */
export function claudeSandboxStartFailure(text: string, platform: NodeJS.Platform = process.platform): BotSandboxUnavailable | undefined {
  const required = CLAUDE_REQUIRED.exec(text)
  const program = required ? undefined : SANDBOX_PROGRAM_FAILED.exec(text)
  if (!required && !program) return undefined
  const said = (required ? required[0] : program![0]).trim()
  if (platform === 'linux') {
    const missing: BotSandboxPackage[] = [...(/socat (is )?not (installed|found)/i.test(text) ? ['socat' as const] : []), ...(/(bubblewrap|bwrap)[^\n]*not (installed|found)|bubblewrap is required for subprocess env scrubbing/i.test(text) ? ['bubblewrap' as const] : [])]
    if (missing.length) return missingPackages(missing, CLAUDE_SANDBOX_PROVIDER)
    if (WSL_DRIVE_MKDIR.test(said)) return { reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: CLAUDE_WSL_WINDOWS_DRIVE }
    return linuxStartFailure(said, CLAUDE_SANDBOX_PROVIDER)
  }
  if (platform !== 'darwin' && /unsupported platform|not supported on/i.test(said)) return { reason: 'unsupported_os', provider: CLAUDE_SANDBOX_PROVIDER, os: botSandboxOsName(platform), repair: 'none' }
  return { reason: 'start_failed', provider: CLAUDE_SANDBOX_PROVIDER, repair: 'none', detail: said.slice(-600) }
}
