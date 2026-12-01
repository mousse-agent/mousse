import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { BotSandboxNetwork, BotSandboxPackage, BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'

/**
 * The checks a bot's sandbox start goes through on this computer (docs/plans/bot-sandbox-setting.md, "Detection"):
 * programs are looked up on the command's own PATH only (never the extra folders `findOnPath` adds, which the child
 * never searches), WSL 1 is told apart from WSL 2, and a harmless command is started in a real sandbox so a kernel or
 * AppArmor rule that refuses user namespaces is found before a bot's command meets it.
 */

/** A program on `env.PATH` only, as the child will look for it; undefined when it is not there. */
export function onChildPath(name: string, env: NodeJS.ProcessEnv, isFile: (path: string) => boolean = fileExists): string | undefined {
  const path = env.PATH ?? env.Path ?? ''
  for (const folder of path.split(delimiter)) {
    if (!folder || !isAbsolute(folder)) continue
    const candidate = join(folder, name)
    if (isFile(candidate)) return candidate
  }
  return undefined
}

function fileExists(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** Whether this Linux is WSL 1, which has no user namespaces (its kernel names Microsoft, but no WSL 2 kernel). */
export function isWsl1(read: () => string = () => readFileSync('/proc/version', 'utf8')): boolean {
  let version: string
  try {
    version = read()
  } catch {
    return false
  }
  return /Microsoft/.test(version) && !/microsoft-standard|WSL2/i.test(version)
}

/** Words bubblewrap and the kernel print when user namespaces are refused (AppArmor, sysctl, a container). */
const USERNS_REFUSED = /setting up uid map|uid map: Permission denied|No permissions to creat(e|ing) (a )?new namespace|unprivileged user namespaces|Creating new namespace failed|clone3?\(\).*(Operation not permitted|EPERM)|Operation not permitted/i

/** What a failed Linux sandbox start says, as a reason (`start_failed` keeps what it printed). */
export function linuxStartFailure(output: string, provider: string): BotSandboxUnavailable {
  if (isWsl1()) return { reason: 'wsl1', provider, repair: 'none' }
  if (USERNS_REFUSED.test(output)) return { reason: 'userns_blocked', provider, repair: 'none', ...(output.trim() ? { detail: output.trim().slice(-600) } : {}) }
  return { reason: 'start_failed', provider, repair: 'none', ...(output.trim() ? { detail: output.trim().slice(-600) } : {}) }
}

/** The missing packages as a reason that Install can fix. */
export function missingPackages(missing: readonly BotSandboxPackage[], provider: string): BotSandboxUnavailable {
  return { reason: 'missing_packages', provider, missing: [...missing], repair: 'install' }
}

/** A harmless command's outcome. */
export interface ProbeRun {
  code: number | null
  output: string
}

/** How long a probe may take before it counts as a failed start. */
export const SANDBOX_PROBE_TIMEOUT_MS = 8_000

/** Runs `program args` with `env`, keeping the tail of what it prints. Never throws. */
export function runProbe(program: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs = SANDBOX_PROBE_TIMEOUT_MS): Promise<ProbeRun> {
  return new Promise((resolve) => {
    let output = ''
    let done = false
    const finish = (run: ProbeRun) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(run)
    }
    let child: ReturnType<typeof spawn>
    try {
      // eslint-disable-next-line mousse/no-console-window -- the probes run on Linux and macOS only.
      child = spawn(program, [...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      resolve({ code: null, output: (error as NodeJS.ErrnoException).code ?? 'could not start' })
      return
    }
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-2_000)
    }
    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ code: null, output: `${output}\n(timed out)`.trim() })
    }, timeoutMs)
    child.on('error', (error) => finish({ code: null, output: `${output}\n${(error as NodeJS.ErrnoException).code ?? error.message}`.trim() }))
    child.on('close', (code) => finish({ code, output }))
  })
}

/**
 * Starts `true` in bubblewrap the way a bot's sandbox starts it: the system read-only, new user, network (when blocked)
 * and process namespaces. Undefined when it ran; the reason when it did not.
 */
export async function probeBubblewrap(program: string, env: NodeJS.ProcessEnv, network: BotSandboxNetwork, provider: string, run: typeof runProbe = runProbe): Promise<BotSandboxUnavailable | undefined> {
  const args = ['--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', ...(network.kind === 'blocked' ? ['--unshare-net'] : []), 'true']
  const result = await run(program, args, env)
  return result.code === 0 ? undefined : linuxStartFailure(result.output, provider)
}

/**
 * Where the secret runner before the sandbox setting found bubblewrap (`findBubblewrap`): `/usr/bin`, `/bin`, then
 * PATH, so a computer with `/usr/bin/bwrap` outside the service's PATH held a bot's secret commands too. The one-time
 * setting of a bot from before it reads the same rule (`botSandboxUpgradeDefault`).
 */
export function oldSecretRunnerBubblewrap(path: string, exists: (file: string) => boolean = isRegularFile): string | undefined {
  for (const folder of ['/usr/bin', '/bin', ...path.split(':')]) {
    if (!folder) continue
    const candidate = `${folder.replace(/\/+$/, '')}/bwrap`
    if (exists(candidate)) return candidate
  }
  return undefined
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
