import { existsSync, lstatSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { LINUX_RUN_KEPT_OPEN, LINUX_SYSTEM_FOLDERS } from '../../harness/linuxFolders'
import { botSandboxOsName, type BotSandboxNetwork, type BotSandboxPolicy, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'
import { isWsl1, missingPackages, onChildPath, probeBubblewrap, runProbe } from './probe'

/**
 * The one launcher of the bot commands Mousse starts itself: background commands (`watch_start`), secret commands
 * (`secret_run`) and Pi's `bash` (docs/plans/bot-sandbox-setting.md, "Mousse's own runner"). With the sandbox on:
 * - Linux: bubblewrap with the system's own folders read-only, the bot's folders writable, a private `/tmp`, new
 *   process, IPC and host-name namespaces, and a new network namespace only when the network is blocked;
 * - macOS: `sandbox-exec` with a profile over the same folders: the home folder unreadable but for the bot's folders,
 *   writes only to the bot's folders, and the network denied only when blocked;
 * - Windows: no sandbox, so the policy is unavailable.
 * With the sandbox off, the caller starts its ordinary shell, with the bot's filtered environment.
 */

const PROVIDER = 'Mousse'

/** The macOS program that runs a command under a Seatbelt profile. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** Whether Mousse's runner can hold commands here with `network`: undefined when it can, else why not. */
export async function probeMousseRunner(input: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; network: BotSandboxNetwork; run?: typeof runProbe }): Promise<BotSandboxUnavailable | undefined> {
  const run = input.run ?? runProbe
  if (input.platform === 'linux') {
    if (isWsl1()) return { reason: 'wsl1', provider: PROVIDER, repair: 'none' }
    const bwrap = onChildPath('bwrap', input.env)
    if (!bwrap) return missingPackages(['bubblewrap'], PROVIDER)
    return probeBubblewrap(bwrap, input.env, input.network, PROVIDER, run)
  }
  if (input.platform === 'darwin') {
    const result = await run(SANDBOX_EXEC, ['-p', seatbeltProfile({ writable: [], readable: [], home: homedir(), network: input.network }), '/usr/bin/true'], input.env)
    return result.code === 0 ? undefined : { reason: 'start_failed', provider: PROVIDER, repair: 'none', ...(result.output.trim() ? { detail: result.output.trim().slice(-600) } : {}) }
  }
  return { reason: 'unsupported_os', provider: PROVIDER, os: botSandboxOsName(input.platform), repair: 'none' }
}

/** The folders one command may use. */
export interface MousseRunnerFolders {
  cwd: string
  /** Read and written: the bot's files folder, its scratch, a granted folder it may change. */
  writable: readonly string[]
  /** Read only: a granted read-only folder, the private folder of a secret command's files. */
  readOnly: readonly string[]
}

/** The program and arguments that run `command` under a held policy here. */
export function mousseHeldSpawn(policy: Extract<BotSandboxPolicy, { kind: 'held' }>, command: string, folders: MousseRunnerFolders, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { program: string; args: string[] } {
  if (platform === 'linux') {
    const bwrap = onChildPath('bwrap', env) ?? '/usr/bin/bwrap'
    return { program: bwrap, args: bubblewrapArgs(command, { ...folders, network: policy.network }) }
  }
  if (platform === 'darwin') {
    const profile = seatbeltProfile({ writable: folders.writable, readable: folders.readOnly, home: homedir(), network: policy.network })
    return { program: SANDBOX_EXEC, args: ['-p', profile, '/bin/sh', '-c', command] }
  }
  throw new Error(`Mousse has no command sandbox on ${botSandboxOsName(platform)}.`)
}

/**
 * bubblewrap's arguments for one command: the system's own folders read-only (a symbolic link such as `/bin` →
 * `usr/bin` stays a link), `/proc`, `/dev` and a private `/tmp`, `writable` bound read-write and `readOnly` read-only,
 * run from `cwd` in new process, IPC and host-name namespaces (and network, when blocked), ended with Mousse, in a
 * session of its own (no terminal to type into). Nothing else of this computer is there; with the network open, the
 * name-resolution files `/etc` links to under `/run` stay readable.
 */
export function bubblewrapArgs(
  command: string,
  input: MousseRunnerFolders & { network: BotSandboxNetwork },
  fs: { exists(path: string): boolean; link(path: string): string | undefined } = { exists: existsSync, link: symbolicLink }
): string[] {
  const args = ['--die-with-parent', '--new-session', ...(input.network.kind === 'blocked' ? ['--unshare-net'] : []), '--unshare-pid', '--unshare-ipc', '--unshare-uts']
  const special = new Set(['/proc', '/dev', '/sys', '/tmp'])
  for (const folder of [...LINUX_SYSTEM_FOLDERS.filter((path) => !special.has(path)), ...LINUX_RUN_KEPT_OPEN, ...(input.network.kind === 'open' ? LINUX_RESOLVER_FOLDERS : [])]) {
    if (!fs.exists(folder)) continue
    const target = fs.link(folder)
    if (target !== undefined) args.push('--symlink', target, folder)
    else args.push('--ro-bind', folder, folder)
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  for (const folder of input.writable) args.push('--bind', folder, folder)
  for (const folder of input.readOnly) args.push('--ro-bind', folder, folder)
  args.push('--chdir', input.cwd, '/bin/sh', '-c', command)
  return args
}

/**
 * Where `/etc/resolv.conf` leads on common systems (systemd-resolved, WSL 2, NetworkManager): opened read-only to a
 * command with the network, which can't look up a name without it.
 */
export const LINUX_RESOLVER_FOLDERS: readonly string[] = ['/run/systemd/resolve', '/run/resolvconf', '/run/NetworkManager', '/mnt/wsl/resolv.conf']

function symbolicLink(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined
  } catch {
    return undefined
  }
}

/** A path as a Seatbelt string. */
function sbString(path: string): string {
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * The Seatbelt profile of a bot's command on macOS: everything else as the system allows it, but the home folder is
 * unreadable save for the bot's folders, only the bot's folders (and the temporary and device files a shell needs) are
 * writable, and with the network blocked no connection leaves the process. Later rules win in Seatbelt.
 */
export function seatbeltProfile(input: { writable: readonly string[]; readable: readonly string[]; home: string; network: BotSandboxNetwork }): string {
  const mine = [...input.writable, ...input.readable]
  const lines = [
    '(version 1)',
    '(allow default)',
    `(deny file-read* (subpath ${sbString(input.home)}))`,
    ...(mine.length ? [`(allow file-read* ${mine.map((path) => `(subpath ${sbString(path)})`).join(' ')})`] : []),
    '(deny file-write*)',
    `(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/")${input.writable.map((path) => ` (subpath ${sbString(path)})`).join('')})`,
    ...(input.network.kind === 'blocked' ? ['(deny network-outbound (remote ip))', '(deny network-inbound (local ip))', '(deny network-bind (local ip))', '(deny network-outbound (literal "/private/var/run/mDNSResponder"))'] : [])
  ]
  return lines.join('\n')
}
