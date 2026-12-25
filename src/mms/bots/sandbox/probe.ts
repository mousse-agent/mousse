import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { BotSandboxPackage, BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'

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

/**
 * What `probeBubblewrap` runs for Claude Code's sandbox: `true` in a user namespace of its own, inside the sandbox. Claude
 * Code starts each command that way (its `apply-seccomp`), and Ubuntu's AppArmor profile for `/usr/bin/bwrap` lets the
 * sandbox start but refuses the second namespace, so every command failed after a plain probe had passed.
 */
export function nestedUserNamespace(program: string): { args: readonly string[]; command: readonly string[] } {
  return { args: [], command: [program, '--unshare-user', '--ro-bind', '/', '/'] }
}

/** Whether this Linux runs in WSL (1 or 2): its kernel names Microsoft. */
export function isWsl(read: () => string = () => readFileSync('/proc/version', 'utf8')): boolean {
  try {
    return /microsoft/i.test(read())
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

/**
 * Whether AppArmor lets only programs it has a profile for use unprivileged user namespaces (Ubuntu 23.10 and later,
 * `kernel.apparmor_restrict_unprivileged_userns = 1`). There a bubblewrap at any path but the one a profile names
 * starts no sandbox, and even `/usr/bin/bwrap` needs Ubuntu's `bwrap-userns-restrict` profile (loaded by default from
 * Ubuntu 25.04).
 */
export function appArmorRestrictsUserns(read: () => string = () => readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8')): boolean {
  try {
    return read().trim() === '1'
  } catch {
    return false
  }
}

/** Words bubblewrap and the kernel print when user namespaces are refused (AppArmor, sysctl, a container). */
const USERNS_REFUSED = /setting up uid map|uid map: Permission denied|No permissions to creat(e|ing) (a )?new namespace|unprivileged user namespaces|Creating new namespace failed|clone3?\(\).*(Operation not permitted|EPERM)|Operation not permitted/i

/** What the card's details say first when AppArmor's rule is what refuses user namespaces. */
export const APPARMOR_USERNS_DETAIL = "This Linux's AppArmor rule for user namespaces (kernel.apparmor_restrict_unprivileged_userns) blocks the sandbox. It allows them only to programs with an AppArmor profile, such as /usr/bin/bwrap with Ubuntu's bwrap-userns-restrict profile."

/**
 * bubblewrap's words when it is refused a folder on a Windows drive WSL mounted (`/mnt/<drive>/…`). A folder that is
 * simply missing there is not the drive's fault, and keeps bubblewrap's own words.
 */
const WSL_DRIVE_FAILED = /^bwrap: (?:Can't (?:mkdir|bind mount|create file at)|Failed to (?:mount|bind))[^\n]*\/mnt\/[a-z]\/[^\n]*(?:Permission denied|Operation not permitted|Read-only file system)[^\n]*/im

/** What the card's details say first when a bot's folder is on a Windows drive the sandbox can't use. */
export const WSL_DRIVE_DETAIL = "A folder this bot's commands use is on a Windows drive, which the sandbox can't use here. Keep the bot's folders in the Linux file system, or turn off this limit."

/**
 * What a failed Linux sandbox start says, as a reason (`start_failed` keeps what it printed): WSL 1; a Windows drive
 * the sandbox can't use; user namespaces refused, saying so when AppArmor's rule is why; else what it printed.
 */
export function linuxStartFailure(output: string, provider: string, restricted: () => boolean = appArmorRestrictsUserns, wsl: () => boolean = isWsl): BotSandboxUnavailable {
  if (isWsl1()) return { reason: 'wsl1', provider, repair: 'none' }
  const said = output.trim()
  // Only on WSL is `/mnt/<letter>/` a Windows drive.
  const drive = WSL_DRIVE_FAILED.test(said) && wsl() ? WSL_DRIVE_FAILED.exec(said) : null
  if (drive) return { reason: 'start_failed', provider, repair: 'none', detail: `${WSL_DRIVE_DETAIL} (${drive[0].trim()})`.slice(0, 600) }
  if (USERNS_REFUSED.test(said)) {
    const detail = restricted() ? `${APPARMOR_USERNS_DETAIL}${said ? ` (${said.slice(-300)})` : ''}` : said.slice(-600)
    return { reason: 'userns_blocked', provider, repair: 'none', ...(detail ? { detail } : {}) }
  }
  return { reason: 'start_failed', provider, repair: 'none', ...(said ? { detail: said.slice(-600) } : {}) }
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
 * Starts `true` in bubblewrap the way a bot's sandbox starts it: the system read-only, new user and process namespaces,
 * and a network namespace of its own unless the sandbox shares this computer's (`unshareNet`); that is where AppArmor's
 * rule shows, as bubblewrap can't set up the new namespace's loopback. `wrap`: what the sandbox runs its command
 * through, with the files that needs (Mousse's relay, for the public web; `nestedUserNamespace` for Claude Code).
 * Undefined when it ran; the reason when it did not.
 */
export async function probeBubblewrap(program: string, env: NodeJS.ProcessEnv, unshareNet: boolean, provider: string, run: typeof runProbe = runProbe, wrap?: { args: readonly string[]; command: readonly string[] }): Promise<BotSandboxUnavailable | undefined> {
  const args = ['--die-with-parent', '--new-session', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-pid', ...(unshareNet ? ['--unshare-net'] : []), ...(wrap?.args ?? []), ...(wrap?.command ?? []), 'true']
  const result = await run(program, args, env)
  return result.code === 0 ? undefined : linuxStartFailure(result.output, provider)
}
