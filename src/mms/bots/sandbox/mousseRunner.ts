import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import { LINUX_RUN_KEPT_OPEN, LINUX_SYSTEM_FOLDERS } from '../../harness/linuxFolders'
import { botSandboxOsName, type BotSandboxNetwork, type BotSandboxPolicy, type BotSandboxUnavailable } from '../../../shared/bots/personal/sandbox'
import { runningBotConnectProxy, sharedBotConnectProxy, type BotConnectProxy } from './connectProxy'
import { bubblewrapCandidates, chosenBubblewrap, linuxSandboxHelpers, probeBubblewrapCandidates, type BubblewrapUse, type LinuxSandboxHelpers } from './linuxHelpers'
import { isWsl1, linuxStartFailure, missingPackages, probeBubblewrap, runProbe } from './probe'

/**
 * The one launcher of the bot commands Mousse starts itself: background commands (`watch_start`), secret commands
 * (`secret_run`) and Pi's `bash` (docs/plans/bot-sandbox-setting.md, "Mousse's own runner"). With the sandbox on:
 * - Linux: bubblewrap (the one Mousse ships, else the system's: `linuxHelpers.ts`) with the system's own folders
 *   read-only, the bot's folders writable, a private `/tmp`, new process, IPC and host-name namespaces, and a new
 *   network namespace unless the network is Direct; with the public web, Mousse's relay inside it takes the command's
 *   connections to Mousse's proxy (`connectProxy.ts`), which reaches public addresses only;
 * - macOS: `sandbox-exec` with a profile over the same folders: the home folder unreadable but for the bot's folders,
 *   writes only to the bot's folders, and the network denied when blocked, or open only to Mousse's proxy with the public web;
 * - Windows: no sandbox, so the policy is unavailable.
 * With the sandbox off, the caller starts its ordinary shell, with the bot's filtered environment.
 */

const PROVIDER = 'Mousse'

/** The macOS program that runs a command under a Seatbelt profile. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/**
 * Whether Mousse's runner can hold commands here with `network`: undefined when it can, else why not. On Linux each
 * bubblewrap is tried in turn (`bubblewrapCandidates`: the shipped one, then the system's) and the first that starts is
 * the one launches use; with the public web, Mousse's proxy starts and the command runs through the shipped relay.
 */
export async function probeMousseRunner(input: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; network: BotSandboxNetwork; run?: typeof runProbe; helpers?: LinuxSandboxHelpers; proxy?: () => Promise<BotConnectProxy> }): Promise<BotSandboxUnavailable | undefined> {
  const run = input.run ?? runProbe
  if (input.platform === 'linux') {
    if (isWsl1()) return { reason: 'wsl1', provider: PROVIDER, repair: 'none' }
    const helpers = input.helpers ?? linuxSandboxHelpers(input.platform)
    const candidates = bubblewrapCandidates(input.env, helpers)
    if (!candidates.length) return missingPackages(['bubblewrap'], PROVIDER)
    let wrap: { args: string[]; command: string[] } | undefined
    if (input.network.kind === 'public') {
      if (!helpers.relay) return { reason: 'network_mode', provider: PROVIDER, network: 'public', repair: 'none' }
      let socket: string | undefined
      try {
        socket = (await (input.proxy ?? sharedBotConnectProxy)()).socket
      } catch (error) {
        return { reason: 'start_failed', provider: PROVIDER, repair: 'none', detail: `${PROXY_NOT_RUNNING} ${error instanceof Error ? error.message : String(error)}`.slice(0, 600) }
      }
      if (!socket) return { reason: 'start_failed', provider: PROVIDER, repair: 'none', detail: PROXY_NOT_RUNNING }
      const route = { relay: helpers.relay, socket }
      // The probe shares the system's root read-only: a /run of its own holds the relay and the socket.
      wrap = { args: ['--tmpfs', '/run', ...publicWebBinds(route)], command: publicWebCommand() }
    }
    const unshareNet = input.network.kind !== 'direct' && input.network.kind !== 'open'
    return probeBubblewrapCandidates(candidates, bubblewrapUse(input.network), (program) => probeBubblewrap(program, input.env, unshareNet, PROVIDER, run, wrap))
  }
  if (input.platform === 'darwin') {
    // The public web: Mousse's proxy starts, and the profile lets commands reach it alone.
    let proxyPort: number | undefined
    if (input.network.kind === 'public') {
      try {
        proxyPort = (await (input.proxy ?? sharedBotConnectProxy)()).port
      } catch (error) {
        return { reason: 'start_failed', provider: PROVIDER, repair: 'none', detail: `${PROXY_NOT_RUNNING} ${error instanceof Error ? error.message : String(error)}`.slice(0, 600) }
      }
    }
    const result = await run(SANDBOX_EXEC, ['-p', seatbeltProfile({ writable: [], readable: [], home: homedir(), network: input.network, ...(proxyPort !== undefined ? { proxyPort } : {}) }), '/usr/bin/true'], input.env)
    return result.code === 0 ? undefined : { reason: 'start_failed', provider: PROVIDER, repair: 'none', ...(result.output.trim() ? { detail: result.output.trim().slice(-600) } : {}) }
  }
  return { reason: 'unsupported_os', provider: PROVIDER, os: botSandboxOsName(input.platform), repair: 'none' }
}

/** What Mousse's runner starts bubblewrap for with `network` (a saved `open` is Direct here). */
function bubblewrapUse(network: BotSandboxNetwork): BubblewrapUse {
  return network.kind === 'open' ? 'direct' : network.kind
}

/** The folders one command may use. */
export interface MousseRunnerFolders {
  cwd: string
  /** Read and written: the bot's files folder, its scratch, a granted folder it may change. */
  writable: readonly string[]
  /** Read only: a granted read-only folder, the private folder of a secret command's files. */
  readOnly: readonly string[]
  /**
   * A writable folder of the command's own (its scratch) where the tools it runs keep their settings and caches while
   * held (`heldToolEnv`): the owner's home is closed to it, so `gh`, git and npm would otherwise fail to read theirs.
   */
  toolHome?: string
  /**
   * The bot's own sandbox network to join (`BotLocalNetworks.ensure`, Linux with the network Blocked or Public web):
   * the command shares it with the bot's other commands instead of having one of its own. Absent: one of its own.
   */
  local?: LocalNetworkEntry
}

/** How a command joins its bot's sandbox network: the program and arguments it runs under (`nsenter … --`). */
export interface LocalNetworkEntry {
  enter: readonly string[]
}

/**
 * A bot's own folders as a held command gets them (`BotAuthority.workspace`): its files folder, its scratch and the roots
 * it may change writable, its other roots read-only.
 */
export function botRunnerFolders(workspace: { roots: readonly string[]; access: 'read' | 'write'; scratch: string; writeRoots?: readonly string[]; files?: string }): Pick<MousseRunnerFolders, 'writable' | 'readOnly'> {
  const writeRoots = workspace.writeRoots ?? (workspace.access === 'write' ? workspace.roots : [])
  const writable = [...new Set([...(workspace.files ? [workspace.files] : []), workspace.scratch, ...writeRoots])]
  return { writable, readOnly: workspace.roots.filter((root) => !writable.includes(root)) }
}

/**
 * The program and arguments that run `command` under a held policy here: a shell command (`/bin/sh -c`), or a program
 * and its arguments as they are.
 */
export function mousseHeldSpawn(policy: Extract<BotSandboxPolicy, { kind: 'held' }>, command: string | readonly string[], folders: MousseRunnerFolders, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, helpers?: LinuxSandboxHelpers): { program: string; args: string[] } {
  if (platform === 'linux') {
    const shipped = helpers ?? linuxSandboxHelpers(platform)
    const bwrap = chosenBubblewrap(env, bubblewrapUse(policy.network), shipped) ?? '/usr/bin/bwrap'
    // Joined to the bot's own network: bubblewrap makes none, and the bot's one relay gives the public web there.
    const local = folders.local && (policy.network.kind === 'blocked' || policy.network.kind === 'public') ? folders.local : undefined
    if (local) {
      const [program, ...enter] = local.enter
      return { program: program!, args: [...enter, bwrap, ...bubblewrapArgs(command, { ...folders, network: policy.network, shared: true })] }
    }
    return { program: bwrap, args: bubblewrapArgs(command, { ...folders, network: policy.network, ...(policy.network.kind === 'public' ? { publicWeb: publicWebRoute(shipped) } : {}) }) }
  }
  if (platform === 'darwin') {
    // Seatbelt matches real paths (`/private/var`, not `/var`).
    const real = (paths: readonly string[]) => paths.map(realPath)
    // A folder named through a link inside the unreadable home is reached only if the link itself can be read.
    const links = [...new Set([folders.cwd, ...folders.writable, ...folders.readOnly].flatMap(linkHops))]
    // The public web: only Mousse's proxy, on this computer's loopback, which reaches public addresses only.
    const proxyPort = policy.network.kind === 'public' ? publicWebPort() : undefined
    const profile = seatbeltProfile({ writable: real(folders.writable), readable: real(folders.readOnly), home: realPath(homedir()), network: policy.network, links, ...(proxyPort !== undefined ? { proxyPort } : {}) })
    // `sandbox-exec` hands its own environment on: what a held command adds is set by `env`, inside the sandbox.
    const added = [...heldToolEnv(folders.toolHome), ...(proxyPort !== undefined ? publicWebEnv(`http://127.0.0.1:${proxyPort}`) : [])]
    return { program: SANDBOX_EXEC, args: ['-p', profile, ...(added.length ? ['/usr/bin/env', ...added.map(([name, value]) => `${name}=${value}`)] : []), ...innerArgv(command)] }
  }
  throw new Error(`Mousse has no command sandbox on ${botSandboxOsName(platform)}.`)
}

function innerArgv(command: string | readonly string[]): string[] {
  return typeof command === 'string' ? ['/bin/sh', '-c', command] : [...command]
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * The symbolic links met on the way to `path`, each at its real location (its folder's real path and its own name), as
 * Seatbelt sees them while it follows the path. Empty for a path with no link or one that is gone.
 */
export function linkHops(path: string): string[] {
  const hops: string[] = []
  let current = '/'
  try {
    for (const part of path.split('/').filter(Boolean)) {
      let next = posix.join(current, part)
      // A chain of links: every link in it, up to 40 as the system allows.
      for (let step = 0; step < 40 && lstatSync(next).isSymbolicLink(); step++) {
        hops.push(posix.join(realPath(posix.dirname(next)), posix.basename(next)))
        next = posix.resolve(posix.dirname(next), readlinkSync(next))
      }
      current = realPath(next)
    }
  } catch {
    // A missing part: the links met so far.
  }
  return hops
}

/**
 * Whether a held command's start failed in the sandbox itself, before the command ran (not the command's own failure):
 * bubblewrap's and `sandbox-exec`'s own errors begin with their names, and a missing program is the spawn's `ENOENT`.
 * Undefined when the command ran. A command that prints the same words and exits 1 reads as a failed start: the owner
 * sees the card, and the next turn probes again.
 */
export function heldStartFailure(input: { platform: NodeJS.Platform; code: number | null; output: string; provider: string; spawnError?: string }): BotSandboxUnavailable | undefined {
  if (input.spawnError === 'ENOENT') return input.platform === 'linux' ? missingPackages(['bubblewrap'], input.provider) : { reason: 'start_failed', provider: input.provider, repair: 'none', detail: `${SANDBOX_EXEC} could not start (ENOENT)` }
  if (input.spawnError === PUBLIC_WEB_NOT_READY) return { reason: 'start_failed', provider: input.provider, repair: 'none', detail: PROXY_NOT_RUNNING }
  if (input.spawnError) return { reason: 'start_failed', provider: input.provider, repair: 'none', detail: `The sandbox could not start (${input.spawnError})` }
  const output = input.output.trimStart()
  if (input.platform === 'linux' && input.code === 1 && output.startsWith('bwrap: ')) return linuxStartFailure(output, input.provider)
  // Joining the bot's sandbox network failed (its holder gone): nsenter's own words, before bubblewrap started.
  if (input.platform === 'linux' && input.code === 1 && output.startsWith('nsenter: ')) return { reason: 'start_failed', provider: input.provider, repair: 'none', detail: output.trim().split('\n')[0]!.slice(0, 600) }
  // The relay never started the command (its own words, and the exit code of a command that never ran).
  if (input.platform === 'linux' && input.code === RELAY_NOT_STARTED && output.startsWith(`${RELAY_NAME}: `)) return { reason: 'start_failed', provider: input.provider, repair: 'none', detail: output.trim().split('\n')[0]!.slice(0, 600) }
  if (input.platform === 'darwin' && input.code !== 0 && output.startsWith('sandbox-exec: ')) return { reason: 'start_failed', provider: input.provider, repair: 'none', detail: output.trim().slice(-600) }
  return undefined
}

/**
 * bubblewrap's arguments for one command: the system's own folders read-only (a symbolic link such as `/bin` →
 * `usr/bin` stays a link), `/proc`, `/dev` and a private `/tmp`, `writable` bound read-write and `readOnly` read-only
 * (a folder before the folders inside it, so a writable folder inside a read-only one stays writable), run from `cwd`
 * in new process, IPC and host-name namespaces (and network, when blocked), ended with Mousse, in a session of its own
 * (no terminal to type into). Nothing else of this computer is there; with the network open, the name-resolution files
 * `/etc` links to under `/run` stay readable. `command`: a shell command, or a program and its arguments.
 */
export function bubblewrapArgs(
  command: string | readonly string[],
  input: Omit<MousseRunnerFolders, 'local'> & { network: BotSandboxNetwork; publicWeb?: PublicWebRoute; shared?: true },
  fs: { exists(path: string): boolean; link(path: string): string | undefined } = { exists: existsSync, link: symbolicLink }
): string[] {
  // This computer's network only for Direct (or a saved `open`, which is Direct here): anything else gets none of it,
  // the public web only Mousse's proxy, through the relay (`publicWeb`). `shared`: the command already runs in its bot's
  // own network (`LocalNetworkEntry`), so it makes none, and the bot's one relay there gives the public web.
  const host = input.network.kind === 'direct' || input.network.kind === 'open'
  const shared = !host && input.shared === true
  const publicWeb = input.network.kind === 'public' && !shared ? input.publicWeb : undefined
  if (input.network.kind === 'public' && !shared && !publicWeb) throw new Error('A command with the public web needs its route to Mousse\'s proxy.')
  const args = ['--die-with-parent', '--new-session', ...(host || shared ? [] : ['--unshare-net']), '--unshare-pid', '--unshare-ipc', '--unshare-uts']
  const special = new Set(['/proc', '/dev', '/sys', '/tmp'])
  for (const folder of [...LINUX_SYSTEM_FOLDERS.filter((path) => !special.has(path)), ...LINUX_RUN_KEPT_OPEN, ...(host ? LINUX_RESOLVER_FOLDERS : [])]) {
    if (!fs.exists(folder)) continue
    const target = fs.link(folder)
    if (target !== undefined) args.push('--symlink', target, folder)
    else args.push('--ro-bind', folder, folder)
  }
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp')
  if (publicWeb) args.push(...publicWebBinds(publicWeb), ...PUBLIC_WEB_ENV.flatMap(([name, value]) => ['--setenv', name, value]))
  else if (shared && input.network.kind === 'public') args.push(...PUBLIC_WEB_ENV.flatMap(([name, value]) => ['--setenv', name, value]))
  args.push(...heldToolEnv(input.toolHome).flatMap(([name, value]) => ['--setenv', name, value]))
  const writable = new Set(input.writable)
  const binds = [...writable, ...input.readOnly.filter((folder) => !writable.has(folder))]
    .map((folder, order) => ({ folder, order, flag: writable.has(folder) ? '--bind' : '--ro-bind' }))
    .sort((a, b) => depth(a.folder) - depth(b.folder) || a.order - b.order)
  for (const bind of binds) args.push(bind.flag, bind.folder, bind.folder)
  args.push('--chdir', input.cwd, ...(publicWeb ? publicWebCommand() : []), ...innerArgv(command))
  return args
}

/** The shipped relay and the proxy's Unix socket on this computer: how a command with the public web reaches it. */
export interface PublicWebRoute {
  relay: string
  socket: string
}

/** The relay's name, which begins every line it prints. */
const RELAY_NAME = 'mousse-sandbox-relay'
/** The exit code the relay gives a command it never started. */
export const RELAY_NOT_STARTED = 125
/** Where the relay and the proxy's socket are inside the sandbox (its own `/run`, which holds nothing else of this computer's). */
const SANDBOX_RELAY = '/run/mousse-sandbox/relay'
const SANDBOX_PROXY_SOCKET = '/run/mousse-sandbox/proxy.sock'
/** The sandbox's own loopback port the relay listens on: its network namespace has nothing else. */
export const SANDBOX_PROXY_PORT = 3128

/**
 * What a command with the public web is told of its proxy at `proxy`: every spelling programs read (curl, git and pip
 * read the lowercase ones, Go programs such as `gh` the uppercase ones; git takes them as its `http.proxy`), npm's and
 * pip's own settings for it (which win over a project's or the system's settings naming another), the loopback kept off
 * it, and `NODE_USE_ENV_PROXY=1`, without which Node's own `fetch` (Node 24) ignores them and finds no name server.
 */
export function publicWebEnv(proxy: string): Array<readonly [string, string]> {
  const local = 'localhost,127.0.0.1,::1'
  return [
    ['HTTP_PROXY', proxy], ['HTTPS_PROXY', proxy], ['ALL_PROXY', proxy], ['http_proxy', proxy], ['https_proxy', proxy], ['all_proxy', proxy],
    ['NO_PROXY', local], ['no_proxy', local], ['NODE_USE_ENV_PROXY', '1'],
    ['npm_config_proxy', proxy], ['npm_config_https_proxy', proxy], ['PIP_PROXY', proxy]
  ]
}

/** `publicWebEnv` for a command behind the relay, which listens on the sandbox's own loopback (Linux). */
export const PUBLIC_WEB_ENV: readonly (readonly [string, string])[] = publicWebEnv(`http://127.0.0.1:${SANDBOX_PROXY_PORT}`)

/**
 * Where the tools a held command runs keep their settings and caches: in `toolHome`, the command's own folder, as the
 * owner's home is closed to it. `gh` gets a configuration of its own, never the owner's sign-in (a GitHub token reaches
 * it only as a secret the owner gave the bot, `GH_TOKEN` through `secret_run`); git a global configuration of its own
 * (it stops at a configuration file it may not read); npm and pip their caches and no user settings. Empty without one.
 */
export function heldToolEnv(toolHome: string | undefined): Array<readonly [string, string]> {
  if (!toolHome) return []
  const at = (name: string) => posix.join(toolHome, name)
  return [
    ['GH_CONFIG_DIR', posix.join(toolHome, 'gh')], ['GIT_CONFIG_GLOBAL', at('gitconfig')], ['XDG_CONFIG_HOME', at('config')], ['XDG_CACHE_HOME', at('cache')],
    ['npm_config_cache', at('npm')], ['npm_config_userconfig', at('npmrc')], ['PIP_CACHE_DIR', at('pip')], ['PIP_CONFIG_FILE', '/dev/null']
  ]
}

/** The relay and the proxy's socket, read-only, at their places in the sandbox. */
function publicWebBinds(route: PublicWebRoute): string[] {
  return ['--ro-bind', route.relay, SANDBOX_RELAY, '--ro-bind', route.socket, SANDBOX_PROXY_SOCKET]
}

/** The relay, before the command it starts. */
function publicWebCommand(): string[] {
  return [SANDBOX_RELAY, '--listen', String(SANDBOX_PROXY_PORT), '--socket', SANDBOX_PROXY_SOCKET, '--']
}

/** A held start whose public web can't be given now (no relay shipped, or the proxy not running), as a spawn error's code (letters only, as `BotEngine.watcherSandboxFailed` reads one). */
export const PUBLIC_WEB_NOT_READY = 'EMOUSSEPROXY'

/** What the card's details say when Mousse's proxy for the public web isn't running. */
const PROXY_NOT_RUNNING = "Mousse's network proxy for sandboxed commands is not running."

/**
 * The route of a command with the public web now: the shipped relay and the running proxy's socket (the sandbox's
 * probe started it). Throws an error whose code is `PUBLIC_WEB_NOT_READY` when either is missing, which reads as a
 * failed start (`heldStartFailure`).
 */
export function publicWebRoute(helpers: LinuxSandboxHelpers, proxy: BotConnectProxy | undefined = runningBotConnectProxy()): PublicWebRoute {
  if (helpers.relay && proxy?.socket) return { relay: helpers.relay, socket: proxy.socket }
  throw Object.assign(new Error(PROXY_NOT_RUNNING), { code: PUBLIC_WEB_NOT_READY })
}

/** How many folders deep a path is. */
function depth(path: string): number {
  return path.split('/').filter(Boolean).length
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
 * writable, and with the network blocked no connection leaves the process. With the public web the one connection left
 * is to Mousse's proxy on this computer's loopback (`proxyPort`), which looks names up itself and reaches public
 * addresses only. Later rules win in Seatbelt.
 */
export function seatbeltProfile(input: { writable: readonly string[]; readable: readonly string[]; home: string; network: BotSandboxNetwork; links?: readonly string[]; proxyPort?: number }): string {
  if (input.network.kind === 'public' && (input.proxyPort === undefined || !Number.isInteger(input.proxyPort) || input.proxyPort < 1 || input.proxyPort > 65535))
    throw new Error("A command with the public web needs the port of Mousse's proxy.")
  const mine = [...input.writable, ...input.readable]
  const lines = [
    '(version 1)',
    '(allow default)',
    `(deny file-read* (subpath ${sbString(input.home)}))`,
    // Every bot's own temporary folder of Claude Code's (`claudeMacBotTemp`): never another bot's commands'.
    // (Seatbelt's regular expressions have no counted repeats: the ten characters are spelt out.)
    `(deny file-read* (regex #"^/Users/Shared/mb${'[0-9a-f]'.repeat(10)}(/|$)"))`,
    ...(mine.length ? [`(allow file-read* ${mine.map((path) => `(subpath ${sbString(path)})`).join(' ')})`] : []),
    // The links on the way to the bot's folders, each alone: what they point to stays as the rules above say.
    ...(input.links?.length ? [`(allow file-read* ${input.links.map((path) => `(literal ${sbString(path)})`).join(' ')})`] : []),
    '(deny file-write*)',
    `(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/")${input.writable.map((path) => ` (subpath ${sbString(path)})`).join('')})`,
    ...(input.network.kind !== 'direct' && input.network.kind !== 'open' ? ['(deny network-outbound (remote ip))', '(deny network-inbound (local ip))', '(deny network-bind (local ip))', '(deny network-outbound (literal "/private/var/run/mDNSResponder"))'] : []),
    // The public web: no local socket either, so this computer's services are reached only as Direct reaches them.
    ...(input.network.kind === 'public' ? ['(deny network-outbound (remote unix-socket))', `(allow network-outbound (remote ip "localhost:${input.proxyPort}"))`] : [])
  ]
  return lines.join('\n')
}

/**
 * The port of Mousse's proxy now, which a command with the public web reaches on this computer's loopback (macOS).
 * Throws an error whose code is `PUBLIC_WEB_NOT_READY` when it isn't running, which reads as a failed start.
 */
function publicWebPort(proxy: BotConnectProxy | undefined = runningBotConnectProxy()): number {
  if (proxy) return proxy.port
  throw Object.assign(new Error(PROXY_NOT_RUNNING), { code: PUBLIC_WEB_NOT_READY })
}
